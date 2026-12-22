/**
 * AutoVyn ERP AI Assistant — Mem0 OSS Configuration
 * File: services/memory/mem0/Mem0Config.js
 * 
 * Strict enterprise configuration, feature flags, category allowlist,
 * and security rules for Mem0 Open Source integration.
 */

"use strict";

const MEM0_CONFIG = {
  // Feature Flags
  ENABLED: process.env.MEM0_ENABLED !== "false", // Default true, master kill-switch
  EXTRACTION_ENABLED: process.env.MEM0_EXTRACTION_ENABLED !== "false",
  RETRIEVAL_ENABLED: process.env.MEM0_RETRIEVAL_ENABLED !== "false",

  // Vector Store (Qdrant) Configuration
  QDRANT: {
    COLLECTION_NAME: (process.env.MEM0_QDRANT_COLLECTION || "autovyn_mem0_v1").trim(),
    URL: (process.env.QDRANT_URL || "http://localhost:6333").trim(),
    API_KEY: (process.env.QDRANT_API_KEY || "").trim(),
    TIMEOUT_MS: Math.max(1000, Number(process.env.MEM0_QDRANT_TIMEOUT_MS || process.env.QDRANT_TIMEOUT_MS || 30000)),
    DIMENSION: Math.max(256, Number(process.env.OPENAI_EMBEDDING_DIMENSIONS || 1536))
  },

  // LLM & Embedder Configuration
  LLM: {
    PROVIDER: "openai",
    MODEL: (process.env.OPENAI_CHAT_MODEL || "gpt-4o-mini").trim(),
    TEMPERATURE: Math.min(1.0, Math.max(0.0, Number(process.env.MEM0_EXTRACTION_TEMPERATURE || 0.1))),
    API_KEY: (process.env.OPENAI_API_KEY || "").trim()
  },
  EMBEDDER: {
    PROVIDER: "openai",
    MODEL: (process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small").trim(),
    DIMENSION: Math.max(256, Number(process.env.OPENAI_EMBEDDING_DIMENSIONS || 1536)),
    API_KEY: (process.env.OPENAI_API_KEY || "").trim()
  },

  // Retrieval & Prompt Injection Controls
  RETRIEVAL: {
    TOP_K: Math.min(10, Math.max(1, Number(process.env.MEM0_RETRIEVAL_TOP_K || 3))),
    MIN_SCORE: Number(process.env.MEM0_MIN_SCORE || 0.65),
    TIMEOUT_MS: Math.min(10000, Math.max(500, Number(process.env.MEM0_TIMEOUT_MS || 6000))),
    MAX_FACTS_PER_USER: Math.min(200, Math.max(10, Number(process.env.MEM0_MAX_FACTS_PER_USER || 50)))
  },

  // Extraction Timeout Controls (Background Worker)
  EXTRACTION_TIMEOUT_MS: Math.min(30000, Math.max(2000, Number(process.env.MEM0_EXTRACTION_TIMEOUT_MS || 15000))),

  // Bounded Retries & Circuit Breaker
  RESILIENCE: {
    MAX_RETRIES: 2,
    RETRY_DELAY_MS: 300,
    CIRCUIT_BREAKER_FAIL_THRESHOLD: 5,
    CIRCUIT_BREAKER_RESET_MS: 60000
  },

  // Strict Category Allowlist
  ALLOWED_CATEGORIES: Object.freeze([
    "USER_PREFERENCE",
    "RESPONSE_PREFERENCE",
    "APPROVED_WORKFLOW_PREFERENCE",
    "USER_PROVIDED_CONTEXT",
    "VERIFIED_USER_CORRECTION",
    "CONVERSATION_SUMMARY"
  ]),

  // Category Lifecycle TTL Policy (in milliseconds)
  TTL_MS: Object.freeze({
    RESPONSE_PREFERENCE: 365 * 24 * 60 * 60 * 1000,         // 365 days
    USER_PREFERENCE: 365 * 24 * 60 * 60 * 1000,             // 365 days
    APPROVED_WORKFLOW_PREFERENCE: 365 * 24 * 60 * 60 * 1000, // 365 days
    USER_PROVIDED_CONTEXT: 180 * 24 * 60 * 60 * 1000,        // 180 days
    VERIFIED_USER_CORRECTION: 730 * 24 * 60 * 60 * 1000,     // 2 years (golden baseline)
    CONVERSATION_SUMMARY: 90 * 24 * 60 * 60 * 1000,          // 90 days
    DEFAULT: 365 * 24 * 60 * 60 * 1000                       // 365 days default
  }),

  // Sensitive Entity Disallowlist (Strict Exclusion)
  FORBIDDEN_ENTITY_PATTERNS: Object.freeze([
    /\b(?:salary|payroll|ctc|basic\s*pay|net\s*pay|gross\s*pay|allowance|incentive|stipend|pagar|tankha|tankhwa|vetan|in[\s-]*hand|deduction|katauti|final_payment|gross_earn)\b/i,
    /\b(?:aadhaar|adhar|aadhar|pan\s*card|pan\s*number|pan\s*no|pancard|panno)\b/i,
    /\b(?:bank\s*acc|account\s*num|account\s*no|ifsc|micr|upi\s*id|\bpf\s*no|\buan\s*no|\besi\s*no)\b/i,
    /\b(?:password|passwd|secret|token|bearer|credential|auth\s*key)\b/i,
    /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/, // Aadhaar 12-digit pattern
    /\b[A-Z]{5}[0-9]{4}[A-Z]\b/i,      // Indian PAN pattern
    /\b(?:\+91[-\s]?)?[6-9]\d{9}\b/,    // Indian mobile number pattern
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/, // Email address pattern
    /\bSELECT\b[\s\S]{1,120}\bFROM\b/i  // Raw SQL queries
  ])
};

module.exports = {
  MEM0_CONFIG
};

