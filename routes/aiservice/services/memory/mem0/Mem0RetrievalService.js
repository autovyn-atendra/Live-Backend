/**
 * AutoVyn ERP AI Assistant — Mem0 Semantic Fact Retrieval Service
 * File: services/memory/mem0/Mem0RetrievalService.js
 * 
 * Performs high-precision semantic fact retrieval from Qdrant,
 * applying tenant boundaries, category filtering, and PII masking.
 */

"use strict";

const { MEM0_CONFIG } = require("./Mem0Config");
const { mem0Client } = require("./Mem0Client");
const { Mem0IdentityService } = require("./Mem0IdentityService");
const { Mem0SecurityService } = require("./Mem0SecurityService");
const { mem0ErrorHandler } = require("./Mem0ErrorHandler");

class Mem0RetrievalService {
  /**
   * Retrieves relevant long-term semantic facts for the authenticated user.
   */
  async retrieveFacts({ userContext, query, conversationId = null, limit = null }) {
    if (!MEM0_CONFIG.ENABLED || !MEM0_CONFIG.RETRIEVAL_ENABLED) {
      return [];
    }

    if (!userContext || !query || typeof query !== "string" || query.trim().length < 3) {
      return [];
    }

    const canonicalUserId = Mem0IdentityService.getCanonicalUserId(userContext);
    const topK = Math.min(10, Math.max(1, limit || MEM0_CONFIG.RETRIEVAL.TOP_K));

    const facts = await mem0ErrorHandler.executeWithRetry("retrieveFacts", async () => {
      const client = await mem0Client.getInstance();
      if (!client) return [];

      // Mem0 OSS 3.3.1 requires filters: { user_id }
      const searchOptions = {
        filters: {
          user_id: canonicalUserId
        },
        topK
      };

      const rawResults = await client.search(query, searchOptions);
      const resultsArray = Array.isArray(rawResults) ? rawResults : (Array.isArray(rawResults?.results) ? rawResults.results : []);
      if (resultsArray.length === 0) return [];

      const approvedFacts = [];
      const callerComp = String(userContext.compcode || userContext.CompCode || "").trim().toUpperCase();
      const canonicalUpper = String(canonicalUserId || "").trim().toUpperCase();

      for (const item of resultsArray) {
        const text = item.memory || item.data || item.text || "";
        if (!text || typeof text !== "string") continue;

        // 1. Security screening
        const screen = Mem0SecurityService.screenSensitiveContent(text);
        if (!screen.isSafe) continue;

        if (Mem0SecurityService.detectPromptInjection(text)) continue;

        // 2. Fail-closed tenant & user isolation checks from metadata/payload
        const metadata = item.metadata || {};
        const itemComp = String(metadata.comp_code || item.comp_code || "").trim().toUpperCase();
        if (!callerComp || !itemComp || itemComp !== callerComp) {
          continue; // Cross-tenant boundary violation guard (fail-closed)
        }
        const itemUserId = String(item.user_id || metadata.user_id || "").trim().toUpperCase();
        if (itemUserId && itemUserId !== canonicalUpper) {
          continue; // Cross-user boundary violation guard
        }

        // 3. Expiration / TTL check
        if (metadata.expires_at) {
          const expiryTime = new Date(metadata.expires_at).getTime();
          if (!isNaN(expiryTime) && expiryTime < Date.now()) {
            continue; // Exclude expired memory fact
          }
        }

        const category = metadata.category || "USER_PREFERENCE";
        if (!Mem0SecurityService.isCategoryAllowed(category)) {
          // If category is not in allowlist, skip
          continue;
        }

        approvedFacts.push({
          id: item.id || `mem_${Date.now()}`,
          content: Mem0SecurityService.sanitizeText(text),
          category,
          preferenceKey: metadata.preference_key || null,
          version: Number(metadata.version || 1),
          score: item.score || 1.0,
          updatedAt: item.updated_at || item.created_at || new Date().toISOString(),
          expiresAt: metadata.expires_at || null
        });
      }

      // DEF-10: Deterministic Conflict Resolution at Retrieval Time
      // If multiple memories share a preferenceKey, return only the newest version/update.
      const keyMap = new Map();
      const nonKeyed = [];

      for (const fact of approvedFacts) {
        if (!fact.preferenceKey) {
          nonKeyed.push(fact);
        } else {
          if (!keyMap.has(fact.preferenceKey)) {
            keyMap.set(fact.preferenceKey, fact);
          } else {
            const current = keyMap.get(fact.preferenceKey);
            if ((fact.version || 1) > (current.version || 1) || 
               ((fact.version || 1) === (current.version || 1) && new Date(fact.updatedAt).getTime() > new Date(current.updatedAt).getTime())) {
              keyMap.set(fact.preferenceKey, fact);
            }
          }
        }
      }

      return [...Array.from(keyMap.values()), ...nonKeyed];
    });

    return Array.isArray(facts) ? facts : [];
  }

  /**
   * Formats approved semantic facts into a prompt-ready markdown block.
   */
  formatFactsForPrompt(facts = []) {
    if (!Array.isArray(facts) || facts.length === 0) return "";

    const lines = facts.map((f, i) => {
      const catLabel = f.category ? `[${f.category}] ` : "";
      return `- ${catLabel}${f.content}`;
    });

    return `### Long-Term User Facts & Preferences (Mem0):\n${lines.join("\n")}`;
  }
}

const retrievalServiceInstance = new Mem0RetrievalService();

module.exports = {
  Mem0RetrievalService,
  mem0RetrievalService: retrievalServiceInstance
};
