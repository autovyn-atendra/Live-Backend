/**
 * AutoVyn ERP AI Assistant — Mem0 OSS Client Wrapper
 * File: services/memory/mem0/Mem0Client.js
 * 
 * Provides dynamic ESM import of `mem0ai/oss`, singleton management,
 * and strict configuration for dedicated Qdrant vector storage.
 */

"use strict";

const { MEM0_CONFIG } = require("./Mem0Config");
const { mem0ErrorHandler } = require("./Mem0ErrorHandler");

class Mem0Client {
  constructor() {
    this.memoryInstance = null;
    this.qdrantClient = null;
    this.initPromise = null;
    this.isInitialized = false;
  }

  /**
   * Initializes the Mem0 OSS Memory instance via dynamic import.
   * Purely open-source: uses local Qdrant and direct OpenAI API calls.
   */
  async getInstance() {
    if (!MEM0_CONFIG.ENABLED) return null;
    if (this.memoryInstance) return this.memoryInstance;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        const { Memory } = await import("mem0ai/oss");
        const { QdrantClient } = require("@qdrant/js-client-rest");

        // Qdrant JS Client Compatibility Shim: Polyfill search() using query() for Qdrant SDK v1.11+
        if (typeof QdrantClient.prototype.search !== "function") {
          QdrantClient.prototype.search = async function(collectionName, params = {}) {
            const res = await this.query(collectionName, {
              query: params.vector,
              filter: params.filter,
              limit: params.limit,
              params: params.params,
              with_payload: params.with_payload !== undefined ? params.with_payload : true,
              with_vector: params.with_vector !== undefined ? params.with_vector : false
            });
            return Array.isArray(res) ? res : (res?.points || []);
          };
        }

        // Qdrant JS Client Idempotency Shim: Wrap createCollection to prevent HTTP 409 Conflict spam
        if (!QdrantClient.prototype._createCollectionWrapped) {
          const originalCreateCollection = QdrantClient.prototype.createCollection;
          QdrantClient.prototype.createCollection = async function(collectionName, params = {}) {
            try {
              if (typeof this.collectionExists === "function") {
                const check = await this.collectionExists(collectionName);
                if (check?.exists) return true;
              }
              return await originalCreateCollection.call(this, collectionName, params);
            } catch (err) {
              const msg = String(err?.message || err || "");
              const status = err?.status || err?.response?.status || err?.statusCode;
              if (status === 409 || /already exists/i.test(msg)) {
                return true; // Already exists, safe idempotent no-op
              }
              throw err;
            }
          };
          QdrantClient.prototype._createCollectionWrapped = true;
        }

        const qdrantClient = new QdrantClient({
          url: MEM0_CONFIG.QDRANT.URL,
          apiKey: MEM0_CONFIG.QDRANT.API_KEY || undefined,
          checkCompatibility: false,
          timeout: MEM0_CONFIG.QDRANT.TIMEOUT_MS
        });

        const config = {
          vectorStore: {
            provider: "qdrant",
            config: {
              collectionName: MEM0_CONFIG.QDRANT.COLLECTION_NAME,
              dimension: MEM0_CONFIG.QDRANT.DIMENSION,
              client: qdrantClient
            }
          },
          llm: {
            provider: "openai",
            config: {
              model: MEM0_CONFIG.LLM.MODEL,
              temperature: MEM0_CONFIG.LLM.TEMPERATURE,
              apiKey: MEM0_CONFIG.LLM.API_KEY
            }
          },
          embedder: {
            provider: "openai",
            config: {
              model: MEM0_CONFIG.EMBEDDER.MODEL,
              apiKey: MEM0_CONFIG.EMBEDDER.API_KEY
            }
          },
          disableHistory: true // Uses internal Qdrant metadata; avoids external SQLite files
        };

        const instance = new Memory(config);

        // Stale-Worker & Generational Fencing: Wrap createMemory for deterministic Qdrant point IDs
        if (typeof instance.createMemory === "function") {
          const originalCreateMemory = instance.createMemory.bind(instance);
          instance.createMemory = async function(data, existingEmbeddings, metadata = {}) {
            const deterministicId = metadata?.deterministic_id || metadata?.point_id;
            if (!deterministicId) {
              return await originalCreateMemory(data, existingEmbeddings, metadata);
            }

            // Generational / Stale-worker check: If point exists, verify existing version
            try {
              if (typeof instance.vectorStore?.get === "function") {
                const existing = await instance.vectorStore.get(deterministicId);
                if (existing?.payload) {
                  const existingVer = Number(existing.payload?.version ?? existing.payload?.metadata?.version ?? 0);
                  const newVer = Number(metadata?.version ?? 1);
                  if (existingVer > newVer) {
                    console.warn(`🔒 [Mem0-Generational] Stale write rejected for point ${deterministicId} (existing: v${existingVer}, incoming: v${newVer})`);
                    return deterministicId; // Do not overwrite newer generation
                  }
                }
              }
            } catch (_) {}

            const embedding = Object.prototype.hasOwnProperty.call(existingEmbeddings, data)
              ? existingEmbeddings[data]
              : await instance.embedder.embed(data, "add");

            const memoryMetadata = {
              ...metadata,
              data,
              hash: require("crypto").createHash("md5").update(data).digest("hex"),
              createdAt: new Date().toISOString()
            };

            await instance.vectorStore.insert([embedding], [deterministicId], [memoryMetadata]);
            return deterministicId;
          };
        }

        this.memoryInstance = instance;
        this.qdrantClient = qdrantClient;
        this.isInitialized = true;
        console.log(`🧠 [Mem0-Client] Successfully initialized Mem0 OSS (Collection: ${MEM0_CONFIG.QDRANT.COLLECTION_NAME})`);

        // DEF-09: Idempotently ensure expires_at payload index exists for fast datetime range queries
        this.ensurePayloadIndexes(qdrantClient, MEM0_CONFIG.QDRANT.COLLECTION_NAME).catch(() => {});

        return instance;
      } catch (err) {
        console.error("❌ [Mem0-Client] Initialization error:", mem0ErrorHandler.sanitizeErrorMessage(err?.message));
        this.memoryInstance = null;
        this.qdrantClient = null;
        this.isInitialized = false;
        return null;
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  /**
   * DEF-09: Idempotently configures required payload indexes in Qdrant (expires_at datetime schema).
   */
  async ensurePayloadIndexes(qdrantClient, collectionName) {
    if (!qdrantClient || !collectionName) return;
    try {
      await qdrantClient.createPayloadIndex(collectionName, {
        field_name: "expires_at",
        field_schema: "datetime"
      });
      console.log(`🔍 [Mem0-Client] Verified payload datetime index on 'expires_at' in ${collectionName}`);
    } catch (idxErr) {
      if (idxErr?.status === 409 || /already exists/i.test(idxErr?.message)) {
        // Index already exists, normal healthy state
      } else {
        console.debug(`[Mem0-Client] Notice creating payload index on 'expires_at':`, idxErr?.message);
      }
    }
  }

  /**
   * Returns the underlying QdrantClient instance for vector management (e.g. physical TTL purge).
   */
  async getQdrantClient() {
    if (!this.qdrantClient) {
      await this.getInstance();
    }
    return this.qdrantClient;
  }

  /**
   * Checks if Mem0 is enabled and ready to accept calls.
   */
  isReady() {
    return MEM0_CONFIG.ENABLED && !mem0ErrorHandler.isCircuitOpen();
  }
}

const mem0ClientInstance = new Mem0Client();

module.exports = {
  Mem0Client,
  mem0Client: mem0ClientInstance
};
