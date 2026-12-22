/**
 * AutoVyn ERP AI Assistant — Mem0 Health & Diagnostics Service
 * File: services/memory/mem0/Mem0HealthService.js
 * 
 * Verifies Qdrant connectivity, collection state, points count,
 * and operational latency strictly read-only without mutating collections.
 */

"use strict";

const { MEM0_CONFIG } = require("./Mem0Config");
const { mem0Client } = require("./Mem0Client");

class Mem0HealthService {
  /**
   * Non-mutating health check for Mem0 and its dedicated Qdrant collection.
   */
  async checkHealth() {
    const startedAt = Date.now();

    if (!MEM0_CONFIG.ENABLED) {
      return {
        status: "DISABLED",
        enabled: false,
        message: "Mem0 integration is disabled via configuration"
      };
    }

    try {
      let qdrantClient = mem0Client.memoryInstance?.vectorStore?.client || null;
      if (!qdrantClient && MEM0_CONFIG.QDRANT.URL) {
        const { QdrantClient } = require("@qdrant/js-client-rest");
        qdrantClient = new QdrantClient({
          url: MEM0_CONFIG.QDRANT.URL,
          apiKey: MEM0_CONFIG.QDRANT.API_KEY || undefined,
          checkCompatibility: false,
          timeout: MEM0_CONFIG.QDRANT.TIMEOUT_MS || 10000
        });
      }

      if (!qdrantClient || typeof qdrantClient.getCollections !== "function") {
        return {
          status: "DEGRADED",
          enabled: true,
          message: "Qdrant client unavailable"
        };
      }

      const collectionsRes = await qdrantClient.getCollections();
      const collectionNames = (collectionsRes?.collections || []).map((c) => c.name);
      const collectionExists = collectionNames.includes(MEM0_CONFIG.QDRANT.COLLECTION_NAME);

      let pointsCount = null;
      let vectorSize = null;

      if (collectionExists && typeof qdrantClient.getCollection === "function") {
        const colInfo = await qdrantClient.getCollection(MEM0_CONFIG.QDRANT.COLLECTION_NAME);
        pointsCount = colInfo?.points_count ?? null;
        vectorSize = colInfo?.config?.params?.vectors?.size ?? null;
      }

      return {
        status: collectionExists ? "UP" : "DEGRADED",
        enabled: true,
        initialized: Boolean(mem0Client.memoryInstance),
        collection: MEM0_CONFIG.QDRANT.COLLECTION_NAME,
        collectionExists,
        latencyMs: Date.now() - startedAt,
        pointsCount,
        vectorSize: vectorSize || MEM0_CONFIG.QDRANT.DIMENSION,
        extractionEnabled: MEM0_CONFIG.EXTRACTION_ENABLED,
        retrievalEnabled: MEM0_CONFIG.RETRIEVAL_ENABLED
      };
    } catch (err) {
      return {
        status: "DOWN",
        enabled: true,
        latencyMs: Date.now() - startedAt,
        error: "Mem0 health probe failed"
      };
    }
  }
}

const healthServiceInstance = new Mem0HealthService();

module.exports = {
  Mem0HealthService,
  mem0HealthService: healthServiceInstance
};
