/**
 * AUTOVYN AI V6 — High-Performance BM25 & Sparse Vector Engine
 * Handles exact keyword matching, policy IDs, clause numbers, and Hinglish/English terms.
 * Generates Qdrant-compatible sparse vectors and maintains an in-memory inverted index.
 */
"use strict";

const crypto = require("crypto");

const DEFAULT_K1 = 1.5;
const DEFAULT_B = 0.75;

// Stopwords in English and Roman Hindi (Hinglish) that carry near-zero semantic weight in policy search
const STOPWORDS = new Set([
  "a", "an", "the", "in", "on", "at", "by", "for", "with", "about", "against", "between",
  "into", "through", "during", "before", "after", "above", "below", "to", "from", "up",
  "down", "of", "off", "over", "under", "again", "further", "then", "once", "here", "there",
  "when", "where", "why", "how", "all", "any", "both", "each", "few", "more", "most", "other",
  "some", "such", "no", "nor", "not", "only", "own", "same", "so", "than", "too", "very",
  "s", "t", "can", "will", "just", "don", "should", "now", "is", "am", "are", "was", "were",
  "be", "been", "being", "have", "has", "had", "having", "do", "does", "did", "doing",
  // Common Hinglish filler particles
  "hai", "hain", "kya", "kab", "kaha", "kaise", "kis", "kisko", "ka", "ki", "ke", "ko",
  "me", "mein", "se", "par", "bhi", "aur", "ya", "yeh", "woh", "unka", "inka", "apna",
  "apne", "batao", "dikhaye", "karo", "do", "kare"
]);

/**
 * Tokenizes text into normalized stems/tokens, preserving policy codes, hyphens, and clause numbers.
 */
function tokenize(text) {
  if (!text || typeof text !== "string") return [];
  const normalized = text.toLowerCase();
  
  // Match alphanumeric words, hyphenated identifiers (e.g. POL-01, HR-2024), and dot-separated clauses (4.2.1)
  const tokens = [];
  const re = /[a-z0-9]+(?:[-_.][a-z0-9]+)*/g;
  let match;
  while ((match = re.exec(normalized)) !== null) {
    const token = match[0];
    if (token.length >= 2 && !STOPWORDS.has(token)) {
      tokens.push(token);
    }
  }
  return tokens;
}

/**
 * Deterministically hashes a token into a positive 32-bit unsigned integer index for Qdrant sparse vectors.
 */
function hashTokenToId(token) {
  const hash = crypto.createHash("md5").update(token).digest();
  return hash.readUInt32BE(0);
}

class BM25Engine {
  constructor(options = {}) {
    this.k1 = options.k1 || DEFAULT_K1;
    this.b = options.b || DEFAULT_B;
    this.documents = new Map(); // docId -> { tokens, length, metadata }
    this.invertedIndex = new Map(); // token -> Map(docId -> termFrequency)
    this.docLengths = new Map(); // docId -> length
    this.avgDocLength = 0;
    this.totalDocs = 0;
  }

  /**
   * Adds or updates a document in the in-memory inverted index.
   */
  addDocument(docId, text, metadata = {}) {
    const tokens = tokenize(text);
    const docLength = tokens.length;
    if (docLength === 0) return;

    // If doc already exists, remove its old token postings first
    if (this.documents.has(docId)) {
      this.removeDocument(docId);
    }

    const tfMap = new Map();
    for (const token of tokens) {
      tfMap.set(token, (tfMap.get(token) || 0) + 1);
    }

    // Update inverted index
    for (const [token, count] of tfMap.entries()) {
      if (!this.invertedIndex.has(token)) {
        this.invertedIndex.set(token, new Map());
      }
      this.invertedIndex.get(token).set(docId, count);
    }

    this.documents.set(docId, { tokens, length: docLength, metadata, tfMap, text });
    this.docLengths.set(docId, docLength);

    this.totalDocs = this.documents.size;
    let totalLen = 0;
    for (const len of this.docLengths.values()) {
      totalLen += len;
    }
    this.avgDocLength = this.totalDocs > 0 ? totalLen / this.totalDocs : 0;
  }

  /**
   * Removes a document from the inverted index.
   */
  removeDocument(docId) {
    if (!this.documents.has(docId)) return;
    const doc = this.documents.get(docId);
    for (const token of doc.tokens) {
      const posting = this.invertedIndex.get(token);
      if (posting) {
        posting.delete(docId);
        if (posting.size === 0) {
          this.invertedIndex.delete(token);
        }
      }
    }
    this.documents.delete(docId);
    this.docLengths.delete(docId);
    this.totalDocs = this.documents.size;
  }

  /**
   * Clears the index.
   */
  clear() {
    this.documents.clear();
    this.invertedIndex.clear();
    this.docLengths.clear();
    this.avgDocLength = 0;
    this.totalDocs = 0;
  }

  /**
   * Generates a Qdrant-compatible sparse vector representation for a text chunk:
   * { indices: number[], values: number[] }
   */
  toQdrantSparseVector(text) {
    const tokens = tokenize(text);
    if (!tokens.length) return { indices: [], values: [] };

    const tfMap = new Map();
    for (const t of tokens) {
      tfMap.set(t, (tfMap.get(t) || 0) + 1);
    }

    const indices = [];
    const values = [];

    for (const [token, tf] of tfMap.entries()) {
      const idx = hashTokenToId(token);
      // Normalized BM25 / Sub-linear TF weight: 1 + ln(tf)
      const weight = Math.round((1 + Math.log(tf)) * 1000) / 1000;
      indices.push(idx);
      values.push(weight);
    }

    return { indices, values };
  }

  /**
   * Searches the in-memory inverted index using BM25 scoring.
   */
  search(query, options = {}) {
    const topK = options.topK || 10;
    const filter = options.filter || {};
    const queryTokens = tokenize(query);

    if (!queryTokens.length || this.totalDocs === 0) {
      return [];
    }

    const scores = new Map(); // docId -> bm25 score
    const N = this.totalDocs;
    const avgdl = this.avgDocLength || 1;

    for (const token of queryTokens) {
      const posting = this.invertedIndex.get(token);
      if (!posting) continue;

      const df = posting.size;
      // Standard Okapi BM25 IDF with smoothing
      const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);

      for (const [docId, tf] of posting.entries()) {
        const doc = this.documents.get(docId);
        if (!doc) continue;

        // Apply metadata filters (e.g. compCode, isActive)
        if (filter.compCode && doc.metadata.compCode && String(doc.metadata.compCode).toLowerCase() !== String(filter.compCode).toLowerCase()) {
          continue;
        }
        if (filter.isActive !== undefined && doc.metadata.isActive !== undefined && doc.metadata.isActive !== filter.isActive) {
          continue;
        }

        const docLen = doc.length;
        const numerator = tf * (this.k1 + 1);
        const denominator = tf + this.k1 * (1 - this.b + this.b * (docLen / avgdl));
        const termScore = idf * (numerator / denominator);

        scores.set(docId, (scores.get(docId) || 0) + termScore);
      }
    }

    // Sort descending by BM25 score
    const results = [];
    for (const [docId, score] of scores.entries()) {
      if (score > 0) {
        const doc = this.documents.get(docId);
        results.push({
          id: docId,
          score: Math.round(score * 10000) / 10000,
          text: doc.text,
          metadata: doc.metadata
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, topK);
  }
}

module.exports = {
  BM25Engine,
  tokenize,
  hashTokenToId
};

