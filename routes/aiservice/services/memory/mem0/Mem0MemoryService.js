/**
 * AutoVyn ERP AI Assistant — Mem0 Master Memory Facade & Durable Outbox
 * File: services/memory/mem0/Mem0MemoryService.js
 * 
 * Unifies retrieval, extraction, durable outbox processing,
 * and memory lifecycle APIs for AutoVyn AI Copilot.
 */

"use strict";

const { QueryTypes } = require("sequelize");
const { randomUUID } = require("crypto");
const { MEM0_CONFIG } = require("./Mem0Config");
const { mem0Client } = require("./Mem0Client");
const { Mem0IdentityService } = require("./Mem0IdentityService");
const { Mem0SecurityService } = require("./Mem0SecurityService");
const { mem0RetrievalService } = require("./Mem0RetrievalService");
const { mem0ExtractionService } = require("./Mem0ExtractionService");
const { mem0HealthService } = require("./Mem0HealthService");
const { mem0ErrorHandler } = require("./Mem0ErrorHandler");

class Mem0MemoryService {
  constructor() {
    this.schemaValidated = false;
  }

  /**
   * Fast, read-only validation that required Outbox and Lock tables exist.
   * Completely eliminates DDL execution from routine API and worker paths.
   */
  async validateSchema(sequelize) {
    if (!sequelize?.query || this.schemaValidated) return true;
    try {
      const rows = await sequelize.query(`
        SELECT 
          (SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME IN ('AI_Mem0_Outbox_Tbl', 'AI_Mem0_Locks')) AS tblCount,
          (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'AI_Mem0_Outbox_Tbl' AND COLUMN_NAME IN ('Claim_Token', 'Claim_Version')) AS colCount;
      `, { type: QueryTypes.SELECT });
      const stats = Array.isArray(rows) && rows.length > 0 ? rows[0] : rows;
      if (Number(stats?.tblCount) >= 2 && Number(stats?.colCount) >= 2) {
        this.schemaValidated = true;
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  /**
   * Backward-compatible alias for legacy callers; delegates to non-blocking schema check.
   */
  async ensureOutboxTable(sequelize) {
    return await this.validateSchema(sequelize);
  }

  /**
   * High-speed semantic fact retrieval for ACIME context assembly.
   */
  async retrieveMemories({ userContext, query, conversationId = null, limit = null }) {
    return await mem0RetrievalService.retrieveFacts({
      userContext,
      query,
      conversationId,
      limit
    });
  }

  /**
   * Queues a conversation turn for durable background memory extraction.
   * Never blocks client responses; persists to MSSQL outbox for crash recovery.
   */
  async queueMemoryExtraction({ userContext, conversationId, userMessage, assistantMessage = "", intent = "", sequelize = null }) {
    if (!MEM0_CONFIG.ENABLED || !MEM0_CONFIG.EXTRACTION_ENABLED) return;

    if (!mem0ExtractionService.isTurnEligibleForExtraction({ userMessage, assistantMessage, intent })) {
      return;
    }

    const jobId = `job_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const userCode = String(userContext.numericUserId || userContext.userCode || "anonymous").slice(0, 50);
    const compCode = String(userContext.compcode || "AUTOVYN").toUpperCase();
    const claimToken = randomUUID();
    const claimVersion = 1;

    const payload = {
      userContext: {
        numericUserId: userContext.numericUserId ?? null,
        userCode: userContext.userCode ?? null,
        compcode: compCode,
        role: userContext.role || "EMPLOYEE",
        roleFlag: Number(userContext.roleFlag || 0)
      },
      conversationId,
      userMessage,
      assistantMessage,
      intent
    };

    // If sequelize is available, write to durable outbox with initial claim token & version
    if (sequelize?.query) {
      try {
        await this.validateSchema(sequelize);
        await sequelize.query(`
          INSERT INTO [dbo].[AI_Mem0_Outbox_Tbl]
            ([Job_Id], [Conversation_Id], [User_Code], [Comp_Code], [Payload_JSON], [Status], [Claim_Token], [Claim_Version], [Claimed_At], [Claimed_By], [Created_At])
          VALUES
            (:jobId, :conversationId, :userCode, :compCode, :payloadJson, 'PROCESSING', :claimToken, :claimVersion, SYSDATETIME(), 'inline_worker', SYSDATETIME())
        `, {
          replacements: {
            jobId,
            conversationId,
            userCode,
            compCode,
            payloadJson: JSON.stringify(payload),
            claimToken,
            claimVersion
          },
          type: QueryTypes.RAW
        });
      } catch (dbErr) {
        console.warn("[Mem0-Outbox] Could not queue job to MSSQL, running memory fallback:", dbErr?.message);
      }
    }

    // Trigger immediate background execution
    setImmediate(async () => {
      try {
        await this.processJob(jobId, payload, sequelize, { claimToken, claimVersion });
      } catch (procErr) {
        console.warn(`[Mem0-Worker] Non-fatal background processing notice for ${jobId}:`, procErr?.message);
      }
    });
  }

  /**
   * Executes a single outbox job and updates its status in MSSQL with strict fencing verification.
   */
  async processJob(jobId, payload, sequelize = null, { claimToken = null, claimVersion = null } = {}) {
    const { userContext, conversationId, userMessage, assistantMessage, intent } = payload;

    // P0 Strict Ownership Check: Reject invocations lacking non-null claimToken or claimVersion
    if (!claimToken || claimVersion === null || claimVersion === undefined) {
      console.warn(`🔒 [Mem0-Outbox-Fencing] Rejected job ${jobId}: strict fencing requires non-null claimToken and claimVersion.`);
      return {
        success: false,
        reason: "Fencing violation: claimToken and claimVersion are strictly required",
        stale: true
      };
    }

    // P0 Pre-Flight Lease Validation: Verify our lease is still active in MSSQL before mutating Qdrant
    if (sequelize?.query) {
      try {
        const leaseRows = await sequelize.query(`
          SELECT TOP 1 [Job_Id], [Status]
          FROM [dbo].[AI_Mem0_Outbox_Tbl]
          WHERE [Job_Id] = :jobId
            AND [Claim_Token] = :claimToken
            AND [Claim_Version] = :claimVersion;
        `, {
          replacements: { jobId, claimToken, claimVersion },
          type: QueryTypes.SELECT
        });

        if (!Array.isArray(leaseRows) || leaseRows.length === 0) {
          console.warn(`🔒 [Mem0-Outbox-Fencing] Pre-flight lease check failed for job ${jobId}. Lease revoked or expired. Aborting Qdrant side-effects.`);
          return {
            success: false,
            reason: "Pre-flight lease validation failed: job claimed by another worker",
            stale: true
          };
        }

        const currentStatus = leaseRows[0]?.Status;
        if (currentStatus === "COMPLETED") {
          return {
            success: true,
            reason: "Job already completed",
            alreadyCompleted: true
          };
        }

        if (currentStatus !== "PROCESSING") {
          return {
            success: false,
            reason: `Job not in PROCESSING state (status: ${currentStatus})`,
            stale: true
          };
        }
      } catch (leaseErr) {
        console.warn(`[Mem0-Outbox] Notice during pre-flight lease check for ${jobId}:`, leaseErr?.message);
      }
    }

    const result = await mem0ExtractionService.extractAndStore({
      userContext,
      conversationId,
      userMessage,
      assistantMessage,
      intent,
      sequelize
    });

    if (sequelize?.query) {
      try {
        const nextStatus = result?.success ? 'COMPLETED' : 'SKIPPED';
        const reason = result?.reason || "Skipped";

        // Multi-worker fencing guard: STRICT equality on claimToken, claimVersion, and Status
        const updatedRows = await sequelize.query(`
          UPDATE [dbo].[AI_Mem0_Outbox_Tbl]
          SET [Status] = :nextStatus,
              [Error_Message] = :errMsg,
              [Updated_At] = SYSDATETIME()
          OUTPUT inserted.[Job_Id] AS jobId
          WHERE [Job_Id] = :jobId
            AND [Claim_Token] = :claimToken
            AND [Claim_Version] = :claimVersion
            AND [Status] = 'PROCESSING';
        `, {
          replacements: {
            jobId,
            nextStatus,
            errMsg: result?.success ? null : reason,
            claimToken,
            claimVersion
          },
          type: QueryTypes.SELECT
        });

        if (Array.isArray(updatedRows) && updatedRows.length === 0) {
          console.warn(`🔒 [Mem0-Outbox-Fencing] Stale worker write rejected for job ${jobId}. Another worker reclaimed ownership.`);
          return {
            success: false,
            reason: "Fencing violation: job reclaimed by another worker",
            stale: true
          };
        }
      } catch (dbErr) {
        console.warn(`[Mem0-Outbox] Status update notice for job ${jobId}:`, dbErr?.message);
      }
    }

    return result;
  }

  /**
   * Sweeps and retries orphaned pending jobs (e.g. after Node process crash/restart).
   * Uses atomic PM2 multi-worker locking (UPDLOCK, READPAST, ROWLOCK) and generational fencing.
   */
  async processPendingOutboxJobs(sequelize, limit = 10) {
    if (!sequelize?.query) return 0;
    const workerId = `worker_${process.pid}_${randomUUID().slice(0, 6)}`;
    let processed = 0;

    try {
      await this.validateSchema(sequelize);

      for (let i = 0; i < limit; i++) {
        const claimToken = `claim_${randomUUID()}`;
        let claimed = null;
        try {
          const rows = await sequelize.query(`
            WITH NextJob AS (
              SELECT TOP (1) *
              FROM [dbo].[AI_Mem0_Outbox_Tbl] WITH (ROWLOCK, UPDLOCK, READPAST)
              WHERE ([Status] = 'PENDING' OR ([Status] = 'PROCESSING' AND [Claimed_At] < DATEADD(minute, -5, SYSDATETIME())))
                AND [Retry_Count] < 3
              ORDER BY [UTD] ASC
            )
            UPDATE NextJob
            SET 
              [Status] = 'PROCESSING',
              [Claimed_At] = SYSDATETIME(),
              [Claimed_By] = :workerId,
              [Claim_Token] = :claimToken,
              [Claim_Version] = ISNULL([Claim_Version], 0) + 1,
              [Updated_At] = SYSDATETIME()
            OUTPUT 
              inserted.[Job_Id] AS jobId,
              inserted.[Payload_JSON] AS payloadJson,
              inserted.[Retry_Count] AS retryCount,
              inserted.[Claim_Token] AS claimToken,
              inserted.[Claim_Version] AS claimVersion;
          `, {
            replacements: { workerId, claimToken },
            type: QueryTypes.SELECT
          });
          claimed = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
        } catch (lockErr) {
          // Fallback if CTE UPDATE OUTPUT is restricted in older SQL Server compat levels
          break;
        }

        if (!claimed || !claimed.jobId) {
          break; // Queue is empty or remaining items locked by other workers
        }

        try {
          const payload = JSON.parse(claimed.payloadJson);
          await this.processJob(claimed.jobId, payload, sequelize, {
            claimToken: claimed.claimToken,
            claimVersion: claimed.claimVersion
          });
          processed++;
        } catch (itemErr) {
          const nextRetry = (Number(claimed.retryCount) || 0) + 1;
          const nextStatus = nextRetry >= 3 ? 'FAILED' : 'PENDING';
          await sequelize.query(`
            UPDATE [dbo].[AI_Mem0_Outbox_Tbl]
            SET [Status] = :nextStatus,
                [Retry_Count] = [Retry_Count] + 1,
                [Error_Message] = :errMsg,
                [Updated_At] = SYSDATETIME()
            WHERE [Job_Id] = :jobId
              AND [Claim_Token] = :claimToken
              AND [Claim_Version] = :claimVersion
              AND [Status] = 'PROCESSING';
          `, {
            replacements: {
              jobId: claimed.jobId,
              nextStatus,
              errMsg: itemErr.message,
              claimToken: claimed.claimToken,
              claimVersion: claimed.claimVersion
            },
            type: QueryTypes.RAW
          });
        }
      }
      return processed;
    } catch (_) {
      return 0;
    }
  }

  /**
   * DEF-09: Physical Vector Purge Service.
   * Scans dedicated Mem0 Qdrant collection for expired memory points (expires_at < now)
   * and physically purges them in bounded batches with distributed PM2 locking and offset pagination.
   */
  async purgeExpiredVectors({ batchSize = 100, sequelize = null } = {}) {
    if (!MEM0_CONFIG.ENABLED) return { purged: 0, failed: 0, reason: "Mem0 disabled", success: false };

    const startTime = Date.now();
    const nowIso = new Date().toISOString();
    const workerId = `purge_${process.pid}_${randomUUID().slice(0, 6)}`;
    let lockAcquired = false;
    let purgeLockToken = null;

    // PM2 Distributed Lock Guard via dedicated AI_Mem0_Locks table with lease expiration
    if (sequelize?.query) {
      try {
        await this.validateSchema(sequelize);
        purgeLockToken = randomUUID();
        const lockName = "ttl_purge_lock";
        const leaseSeconds = 600; // 10 minutes lease

        const lockRows = await sequelize.query(`
          MERGE [dbo].[AI_Mem0_Locks] WITH (HOLDLOCK) AS target
          USING (SELECT :lockName AS [Lock_Name]) AS source
          ON target.[Lock_Name] = source.[Lock_Name]
          WHEN MATCHED AND target.[Expires_At] < SYSDATETIME() THEN
            UPDATE SET 
              [Owner_Id] = :workerId,
              [Lock_Token] = :purgeLockToken,
              [Expires_At] = DATEADD(second, :leaseSeconds, SYSDATETIME()),
              [Updated_At] = SYSDATETIME()
          WHEN NOT MATCHED THEN
            INSERT ([Lock_Name], [Owner_Id], [Lock_Token], [Expires_At], [Created_At], [Updated_At])
            VALUES (:lockName, :workerId, :purgeLockToken, DATEADD(second, :leaseSeconds, SYSDATETIME()), SYSDATETIME(), SYSDATETIME())
          OUTPUT inserted.[Lock_Name], inserted.[Lock_Token], inserted.[Owner_Id];
        `, {
          replacements: { lockName, workerId, purgeLockToken, leaseSeconds },
          type: QueryTypes.SELECT
        });

        if (Array.isArray(lockRows) && lockRows.length > 0 && lockRows[0].Lock_Token === purgeLockToken) {
          lockAcquired = true;
        } else {
          console.log("🔒 [Mem0-TTL-Purge] Skipping: Purge task is actively locked by another PM2 worker.");
          return { purged: 0, failed: 0, reason: "Locked by another worker", success: true };
        }
      } catch (lockErr) {
        console.warn("[Mem0-TTL-Purge] Lock acquisition notice:", lockErr?.message);
        return { purged: 0, failed: 0, reason: "Lock acquisition failed", success: false };
      }
    }

    try {
      const qdrant = await mem0Client.getQdrantClient();
      if (!qdrant) {
        return { purged: 0, failed: 0, reason: "Qdrant client unavailable", success: false };
      }

      const collectionName = MEM0_CONFIG.QDRANT.COLLECTION_NAME;

      // DEF-09: Idempotently ensure payload datetime index exists on expires_at
      await mem0Client.ensurePayloadIndexes(qdrant, collectionName).catch(() => {});

      let totalPurged = 0;
      let totalFailed = 0;
      let currentOffset = null;
      let hasMore = true;
      let iterations = 0;
      const maxIterations = 20; // Bounded processing loop
      const failedPointIds = new Set();

      while (hasMore && iterations < maxIterations) {
        iterations++;
        const scrollParams = {
          filter: {
            must: [
              {
                key: "expires_at",
                range: {
                  lt: nowIso
                }
              }
            ]
          },
          limit: batchSize,
          with_payload: true,
          with_vector: false
        };
        if (currentOffset) {
          scrollParams.offset = currentOffset;
        }

        const scrollRes = await qdrant.scroll(collectionName, scrollParams).catch(err => {
          console.warn("[Mem0-TTL-Purge] Scroll notice:", err?.message);
          return null;
        });

        if (!scrollRes) {
          hasMore = false;
          return {
            purged: totalPurged,
            failed: totalFailed + 1,
            reason: "Qdrant connection notice during scroll",
            durationMs: Date.now() - startTime,
            success: false
          };
        }

        const points = scrollRes?.points || [];
        const nextOffset = scrollRes?.next_page_offset || null;

        if (!points || points.length === 0) {
          hasMore = false;
          break;
        }

        // Filter strictly to ensure point actually has an expired timestamp and not in failed set
        const expiredPointIds = points
          .filter(p => p.payload && p.payload.expires_at && new Date(p.payload.expires_at).getTime() < Date.now() && !failedPointIds.has(p.id))
          .map(p => p.id);

        if (expiredPointIds.length === 0) {
          if (nextOffset) {
            currentOffset = nextOffset;
            continue;
          }
          hasMore = false;
          break;
        }

        // Physical deletion via Qdrant delete API
        let deleteOk = true;
        try {
          await qdrant.delete(collectionName, {
            wait: true,
            points: expiredPointIds
          });
          totalPurged += expiredPointIds.length;
          console.log(`🧹 [Mem0-TTL-Purge] Batch ${iterations}: Physically deleted ${expiredPointIds.length} expired vectors from ${collectionName}`);
        } catch (delErr) {
          deleteOk = false;
          totalFailed += expiredPointIds.length;
          for (const id of expiredPointIds) failedPointIds.add(id);
          console.warn(`[Mem0-TTL-Purge] Batch ${iterations} deletion error:`, delErr?.message);
        }

        // If deletion failed or some points were retained, advance offset to avoid infinite loop
        if (!deleteOk || points.length < batchSize || !nextOffset) {
          if (nextOffset && !deleteOk) {
            currentOffset = nextOffset;
          } else {
            hasMore = false;
          }
        } else {
          // Advance offset for the next page
          currentOffset = nextOffset;
        }
      }

      const durationMs = Date.now() - startTime;
      console.log(`✅ [Mem0-TTL-Purge] Completed: Physically purged ${totalPurged} expired vector points (failed: ${totalFailed}) in ${durationMs}ms`);

      return {
        purged: totalPurged,
        failed: totalFailed,
        durationMs,
        collection: collectionName,
        lastPurgeTime: new Date().toISOString(),
        success: totalFailed === 0
      };
    } catch (purgeErr) {
      console.warn("[Mem0-TTL-Purge] Error during vector purge execution:", purgeErr?.message);
      return { purged: 0, failed: 1, error: purgeErr.message, success: false };
    } finally {
      if (lockAcquired && purgeLockToken && sequelize?.query) {
        try {
          await sequelize.query(`
            DELETE FROM [dbo].[AI_Mem0_Locks]
            WHERE [Lock_Name] = 'ttl_purge_lock' AND [Lock_Token] = :purgeLockToken;
          `, { replacements: { purgeLockToken }, type: QueryTypes.RAW });
        } catch (_) {}
      }
    }
  }

  /**
   * Retrieves all stored long-term memories for the authenticated user.
   */
  async getAllMemories({ userContext }) {
    if (!MEM0_CONFIG.ENABLED) return [];
    const canonicalUserId = Mem0IdentityService.getCanonicalUserId(userContext);

    return await mem0ErrorHandler.executeWithRetry("getAllMemories", async () => {
      const client = await mem0Client.getInstance();
      if (!client) return [];

      const raw = await client.getAll({
        filters: { user_id: canonicalUserId }
      });
      const rawList = Array.isArray(raw) ? raw : (Array.isArray(raw?.results) ? raw.results : []);
      if (rawList.length === 0) return [];

      return rawList.map(m => ({
        id: m.id,
        content: Mem0SecurityService.sanitizeText(m.memory || m.data || m.text || ""),
        category: m.metadata?.category || "USER_PREFERENCE",
        preferenceKey: m.metadata?.preference_key || null,
        version: Number(m.metadata?.version || 1),
        metadata: m.metadata || {},
        createdAt: m.created_at || null,
        updatedAt: m.updated_at || null,
        expiresAt: m.metadata?.expires_at || null
      }));
    });
  }

  /**
   * Deletes a specific memory with ownership validation.
   */
  async deleteMemory({ userContext, memoryId }) {
    if (!MEM0_CONFIG.ENABLED || !memoryId) return { success: false, reason: "Memory ID required" };

    return await mem0ErrorHandler.executeWithRetry("deleteMemory", async () => {
      const client = await mem0Client.getInstance();
      if (!client) return { success: false, reason: "Client unavailable" };

      // Verify ownership by fetching first (Fail-Closed)
      let existing = null;
      try {
        existing = await client.get(memoryId);
      } catch (getErr) {
        return { success: false, reason: "Memory not found or access denied" };
      }

      if (!existing) {
        return { success: false, reason: "Memory not found" };
      }

      const ownerId = existing.user_id || existing.metadata?.user_id || null;
      const ownerComp = String(existing.metadata?.comp_code || "").trim().toUpperCase();
      const callerComp = String(userContext?.compcode || "").trim().toUpperCase();
      if (!ownerId) {
        throw new Error("Access Denied: Memory item lacks verifiable ownership metadata");
      }
      if (ownerComp && callerComp && ownerComp !== callerComp) {
        throw new Error("Access Denied: Cross-tenant memory delete forbidden");
      }
      Mem0IdentityService.validateScopeOwnership(userContext, ownerId);

      await client.delete(memoryId);
      return { success: true, message: `Memory ${memoryId} deleted successfully` };
    });
  }

  /**
   * Retrieves evolution history for a specific memory.
   */
  async getMemoryHistory({ userContext, memoryId }) {
    if (!MEM0_CONFIG.ENABLED || !memoryId) return [];

    return await mem0ErrorHandler.executeWithRetry("getMemoryHistory", async () => {
      const client = await mem0Client.getInstance();
      if (!client) return [];

      const existing = await client.get(memoryId).catch(() => null);
      if (!existing) return [];
      const ownerId = existing.user_id || existing.metadata?.user_id || null;
      if (!ownerId) {
        throw new Error("Access Denied: Memory item lacks verifiable ownership metadata");
      }
      Mem0IdentityService.validateScopeOwnership(userContext, ownerId);

      const history = await client.history(memoryId);
      return Array.isArray(history) ? history : [];
    });
  }

  /**
   * Reconciles Qdrant points with generational version checks.
   * Detects stale and orphaned points, deduplicating older versions sharing the same preference key.
   */
  async reconcileStalePoints({ limit = 100 } = {}) {
    if (!MEM0_CONFIG.ENABLED) return { reconciled: 0, removed: 0, success: false, reason: "Mem0 disabled" };
    const qdrant = await mem0Client.getQdrantClient();
    if (!qdrant) return { reconciled: 0, removed: 0, success: false, reason: "Qdrant unavailable" };

    const collectionName = MEM0_CONFIG.QDRANT.COLLECTION_NAME;
    let offset = null;
    let reconciled = 0;
    let removed = 0;
    const seenPreferences = new Map(); // key -> { id, version }

    try {
      while (true) {
        const page = await qdrant.scroll(collectionName, {
          limit,
          offset,
          with_payload: true,
          with_vector: false
        });

        const points = page?.points || [];
        if (points.length === 0) break;

        for (const pt of points) {
          const meta = pt.payload?.metadata || pt.payload || {};
          const userId = pt.payload?.user_id || meta.user_id;
          const prefKey = meta.preference_key;
          const version = Number(meta.version || 1);

          if (userId && prefKey) {
            const groupKey = `${userId}::${prefKey}`;
            if (seenPreferences.has(groupKey)) {
              const existing = seenPreferences.get(groupKey);
              if (existing.version < version) {
                // Existing point is older generation: delete it
                await qdrant.delete(collectionName, { points: [existing.id] }).catch(() => {});
                seenPreferences.set(groupKey, { id: pt.id, version });
                removed++;
              } else {
                // Current point is older or duplicate generation: delete current
                await qdrant.delete(collectionName, { points: [pt.id] }).catch(() => {});
                removed++;
              }
            } else {
              seenPreferences.set(groupKey, { id: pt.id, version });
            }
          }
          reconciled++;
        }

        offset = page?.next_page_offset;
        if (!offset) break;
      }
      return { reconciled, removed, success: true };
    } catch (err) {
      console.warn("[Mem0-Reconciliation] Notice during reconciliation:", err.message);
      return { reconciled, removed, success: false, error: err.message };
    }
  }

  /**
   * Diagnostics and health check.
   */
  async checkHealth() {
    return await mem0HealthService.checkHealth();
  }
}

const memoryServiceInstance = new Mem0MemoryService();

module.exports = {
  Mem0MemoryService,
  mem0MemoryService: memoryServiceInstance
};

