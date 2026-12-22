/**
 * AUTOVYN AI V6 — Central AI Service Module Entrypoint
 * Location: D:\ERP\backend_live\routes\aiservice\index.js
 * 
 * Provides unified, centralized access to all AI routes and services:
 * - aiservices (Legacy V1-V5 + V6 bridge)
 * - aiservices2 (V6 Enterprise Copilot Engine)
 * - AI_Image_Route (AI Image Analysis & Multimodal processing)
 * - services (Observability, Mem0, RAG, LangSmith)
 */

const aiservices = require("./aiservices");
const aiservices2 = require("./aiservices2");
const AI_Image_Route = require("./AI_Image_Route");

let services = {};
try {
  services = {
    langsmith: require("./services/langsmith/langsmithService"),
    memory: require("./services/memory/HierarchicalMemoryEngine"),
    mem0: require("./services/memory/mem0"),
    observability: require("./services/observability/telemetryManager"),
    rag: require("./services/rag/HybridRAGService")
  };
} catch (e) {
  // Graceful fallback
}

module.exports = {
  aiservices,
  aiservices2,
  AI_Image_Route,
  services,
  // Direct access to core V6 engine exports
  ...aiservices2
};

