/**
 * AutoVyn ERP AI Assistant — Mem0 Fact Extraction & Ingestion Service
 * File: services/memory/mem0/Mem0ExtractionService.js
 * 
 * Extracts verified user preferences, workflow choices, and context
 * into Mem0 Qdrant storage with strict category and PII checks.
 */

"use strict";

const { MEM0_CONFIG } = require("./Mem0Config");
const { mem0Client } = require("./Mem0Client");
const { Mem0IdentityService } = require("./Mem0IdentityService");
const { Mem0SecurityService } = require("./Mem0SecurityService");
const { mem0ErrorHandler } = require("./Mem0ErrorHandler");

/**
 * In-process promise queue mutex per key to prevent intra-process race conditions.
 */
class AsyncKeyLock {
  constructor() {
    this.queues = new Map();
  }

  async acquire(key, fn) {
    const current = this.queues.get(key) || Promise.resolve();
    let release;
    const next = new Promise(resolve => { release = resolve; });
    this.queues.set(key, current.then(() => next));
    await current;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(key) === next) {
        this.queues.delete(key);
      }
    }
  }
}

class Mem0ExtractionService {
  constructor() {
    this.asyncKeyLock = new AsyncKeyLock();
  }
  /**
   * Determines if a conversation turn is eligible for semantic memory extraction.
   * Collective counts, generic greetings, and raw SQL queries are excluded.
   */
  isTurnEligibleForExtraction({ userMessage = "", assistantMessage = "", intent = "" }) {
    if (!MEM0_CONFIG.ENABLED || !MEM0_CONFIG.EXTRACTION_ENABLED) return false;

    if (!userMessage || typeof userMessage !== "string") return false;
    const normUser = userMessage.trim().toLowerCase();

    // 1. Exclude trivial greetings or short commands
    if (normUser.length < 5 || /^(hi|hello|hey|namaste|ok|okay|bye|thanks|thank you)$/i.test(normUser)) {
      return false;
    }

    // 2. Exclude collective, lookup, salary, attendance, and operational ERP queries
    const excludedIntents = [
      "EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT",
      "EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "EMPLOYEE_AUDIT_HISTORY_DIFF",
      "PRESENT_COUNT", "ABSENT_COUNT",
      "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
      "ATTENDANCE_REPORT", "SALARY_REPORT", "SALARY_MONTH_COMPARISON",
      "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE", "HIGHEST_SALARY_RANKING",
      "WORK_ANNIVERSARY", "BIRTHDAY_LOOKUP", "MARRIAGE_ANNIVERSARY",
      "PF_COUNT", "COMPANY_SUMMARY", "HOLIDAY_LIST",
      "FAILED_QUERY"
    ];
    if (excludedIntents.includes(intent)) {
      return false;
    }

    // 2b. Never extract turns containing sensitive PII, salary, or prompt injections
    if (!Mem0SecurityService.screenSensitiveContent(userMessage).isSafe || Mem0SecurityService.detectPromptInjection(userMessage)) {
      return false;
    }

    // 3. Detect explicit preference or domain instruction keywords
    const preferenceIndicators = [
      /\b(?:i\s*prefer|i\s*like|mujhe\s*chahiye|mujhe\s*pasand\s*hai)\b/i,
      /\b(?:always\s*(?:show|give|format|send|use)|hamesha)\b/i,
      /\b(?:from\s*now\s*on|ab\s*se|aage\s*se)\b/i,
      /\b(?:my\s*branch\s*is|mera\s*branch\b|my\s*department\s*is)\b/i,
      /\b(?:default\s*branch|default\s*format|excel\s*me|csv\s*me|pdf\s*me)\b/i,
      /\b(?:date\s*format|number\s*format|dd[-/]mm[-/]yyyy|yyyy[-/]mm[-/]dd|mm[-/]dd[-/]yyyy)\b/i,
      /\b(?:remember(?:\s*that|\s*to)?|dhyan\s*rakhna|yaad\s*rakhna)\b/i,
      /\b(?:correction|galti\s*hai|wrong\s*record|correct\s*it)\b/i,
      /\b(?:in\s*lakhs|in\s*crores|round\s*off)\b/i,
      /\b(?:reports?\s+in\s+(?:hindi|english|hinglish)|(?:hindi|english|hinglish)\s+mein)\b/i
    ];

    const hasPreferenceSignal = preferenceIndicators.some(regex => regex.test(userMessage));
    return hasPreferenceSignal;
  }

  /**
   * Infers the appropriate allowlisted category for an extracted memory.
   */
  inferCategory(userMessage = "") {
    const text = String(userMessage || "").toLowerCase();
    if (/\b(?:hindi|english|hinglish|bilingual|format|excel|csv|pdf|table|bullet|short|brief|detailed|lakhs|crores)\b/i.test(text)) {
      return "RESPONSE_PREFERENCE";
    }
    if (/\b(?:correction|galti|wrong|mistake|update\s*to)\b/i.test(text)) {
      return "VERIFIED_USER_CORRECTION";
    }
    if (/\b(?:workflow|approval|process|step|first|then)\b/i.test(text)) {
      return "APPROVED_WORKFLOW_PREFERENCE";
    }
    if (/\b(?:my\s*branch\s*is|mera\s*branch|my\s*role\s*is|my\s*location\s*is|dealership)\b/i.test(text)) {
      return "USER_PROVIDED_CONTEXT";
    }
    return "USER_PREFERENCE";
  }

  /**
   * Infers a stable preference key for deterministic contradiction resolution (DEF-10).
   * Keying preferences prevents relying solely on cosine distance > 0.85 for overwrites.
   */
  inferPreferenceKey(userMessage = "") {
    const text = String(userMessage || "").toLowerCase();

    // 1. Detail Level (short / brief vs detailed / comprehensive)
    if (/\b(?:short|brief|concise|1\s*line|one\s*line|chhota|sanchep|kam\s*shabdon)\b/i.test(text) ||
        /\b(?:detailed|elaborate|vistrit|pura|puri|complete\s*detail|all\s*detail|in\s*detail)\b/i.test(text)) {
      return "DETAIL_LEVEL";
    }

    // 2. Presentation Format (table vs paragraph / bullet points)
    if (/\b(?:table|tabular|grid|columns?|excel|csv)\b/i.test(text) ||
        /\b(?:paragraph|bullet|points?|para|plain\s*text)\b/i.test(text)) {
      return "PRESENTATION_FORMAT";
    }

    // 3. Date Format
    if (/\b(?:dd[-/]mm[-/]yyyy|yyyy[-/]mm[-/]dd|mm[-/]dd[-/]yyyy|date\s*format)\b/i.test(text)) {
      return "DATE_FORMAT";
    }

    // 4. Currency / Number Format
    if (/\b(?:in\s*lakhs?|in\s*crores?|in\s*millions?|number\s*format|rupee\s*format)\b/i.test(text)) {
      return "NUMBER_FORMAT";
    }

    // 5. Default Branch / Dealership (require explicit assignment phrasing, not branch count questions)
    if (/\b(?:my\s*branch\s*is|default\s*branch|mera\s*branch)\b/i.test(text) &&
        !/\b(?:kitne|how\s*many|count|active|inactive)\b/i.test(text)) {
      return "DEFAULT_BRANCH";
    }

    // 6. Language Preference
    if (/\b(?:hindi|english|hinglish|bilingual|urdu|gujarati|punjabi)\b/i.test(text) &&
        /\b(?:reports?|respond|answer|language|bhasha|mein|chahiye|prefer|like|use)\b/i.test(text)) {
      return "LANGUAGE_PREFERENCE";
    }

    return null;
  }

  /**
   * Ingests a verified conversation turn into Mem0.
   * Deterministically supersedes conflicting preferences sharing the same key and scope (DEF-10).
   * Employs dual-layer distributed locking: in-process AsyncKeyLock + MSSQL sp_getapplock.
   */
  async extractAndStore({ userContext, conversationId, userMessage, assistantMessage = "", intent = "", sequelize = null }) {
    if (!this.isTurnEligibleForExtraction({ userMessage, assistantMessage, intent })) {
      return { success: false, reason: "Turn not eligible for extraction" };
    }

    const canonicalUserId = Mem0IdentityService.getCanonicalUserId(userContext);
    const category = this.inferCategory(userMessage);
    const preferenceKey = this.inferPreferenceKey(userMessage);

    // Screen content
    const validation = Mem0SecurityService.validateCandidateMemory({
      text: userMessage,
      category
    });

    if (!validation.isValid) {
      return { success: false, reason: validation.reason };
    }

    return await mem0ErrorHandler.executeWithRetry(
      "extractAndStore",
      async () => {
      const client = await mem0Client.getInstance();
      if (!client) return { success: false, reason: "Client unavailable" };

      const messages = [
        { role: "user", content: validation.sanitizedText }
      ];
      // Only include assistant acknowledgment if concise and free of raw data tables
      if (assistantMessage && assistantMessage.length < 250 && !assistantMessage.includes("|") && !/\b(?:SELECT|FROM|WHERE)\b/i.test(assistantMessage)) {
        messages.push({ role: "assistant", content: Mem0SecurityService.sanitizeText(assistantMessage) });
      }

      const canonicalComp = String(userContext.compcode || "AUTOVYN").trim().toUpperCase();
      const runId = Mem0IdentityService.getCanonicalRunId(conversationId);
      const ttlMs = MEM0_CONFIG.TTL_MS[category] || MEM0_CONFIG.TTL_MS.DEFAULT;
      const now = Date.now();

      const executeCriticalSection = async () => {
        let lockAcquired = false;
        let pinnedConn = null;
        let acquiredSpid = null;
        const resource = `autovyn_pref_${canonicalUserId}_${preferenceKey || "none"}`.slice(0, 255);

        // PM2 Multi-Worker Distributed Lock via MSSQL sp_getapplock with Connection Pinning
        if (preferenceKey && sequelize) {
          try {
            // Check out a dedicated physical connection to guarantee acquire and release run on the exact same SPID
            if (typeof sequelize.connectionManager?.getConnection === "function") {
              pinnedConn = await sequelize.connectionManager.getConnection();
            }

            const queryOpts = {
              replacements: { resource },
              type: sequelize.QueryTypes?.SELECT || "SELECT"
            };
            if (pinnedConn) {
              queryOpts.connection = pinnedConn;
            }

            const rows = await sequelize.query(
              `DECLARE @res INT; EXEC @res = sp_getapplock @Resource = :resource, @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = 10000; SELECT @res AS lockStatus, @@SPID AS spid;`,
              queryOpts
            );

            const st = Array.isArray(rows) && rows.length > 0 ? rows[0].lockStatus : rows?.lockStatus;
            acquiredSpid = Array.isArray(rows) && rows.length > 0 ? rows[0].spid : rows?.spid;

            if (st >= 0) {
              lockAcquired = true;
            } else {
              console.warn(`🔒 [Mem0-Lock] Applock contention/timeout for ${resource} (status: ${st}, SPID: ${acquiredSpid})`);
              // Negative return codes (-1 timeout, -2 canceled, -3 deadlock victim, -999 parameter error) MUST abort the write!
              if (pinnedConn && typeof sequelize.connectionManager?.releaseConnection === "function") {
                await sequelize.connectionManager.releaseConnection(pinnedConn).catch(() => {});
                pinnedConn = null;
              }
              return {
                success: false,
                reason: `Distributed lock acquisition failed (status: ${st})`
              };
            }
          } catch (lockErr) {
            console.warn(`[Mem0-Lock] Notice acquiring applock for ${resource}:`, lockErr?.message);
            if (pinnedConn && typeof sequelize.connectionManager?.releaseConnection === "function") {
              await sequelize.connectionManager.releaseConnection(pinnedConn).catch(() => {});
              pinnedConn = null;
            }
            return {
              success: false,
              reason: `Distributed lock acquisition error: ${lockErr?.message}`
            };
          }
        }

        try {
          // DEF-10: Identify existing active preferences sharing the same preferenceKey under the same user scope
          let conflicting = [];
          let version = 1;

          if (preferenceKey) {
            try {
              const existing = await client.getAll({ filters: { user_id: canonicalUserId } });
              const existingList = Array.isArray(existing) ? existing : (Array.isArray(existing?.results) ? existing.results : []);
              if (existingList.length > 0) {
                conflicting = existingList.filter(m => {
                  if (!m) return false;
                  const meta = m.metadata || {};
                  const matchKey = meta.preference_key === preferenceKey;
                  const matchComp = !meta.comp_code || String(meta.comp_code).toUpperCase() === canonicalComp;
                  return matchKey && matchComp;
                });
                const maxVer = conflicting.reduce((max, m) => Math.max(max, Number(m?.metadata?.version || 1)), 0);
                version = maxVer + 1;
              }
            } catch (findErr) {
              console.warn("[Mem0-ConflictResolution] Notice querying existing preferences:", findErr?.message);
            }
          }

          // Mem0 OSS 3.3.1 add signature: add(messages, { userId, runId, metadata })
          const deterministicId = preferenceKey ? Mem0IdentityService.getDeterministicPointId(canonicalUserId, preferenceKey) : null;
          const addOptions = {
            userId: canonicalUserId,
            runId: runId || undefined,
            metadata: {
              category,
              preference_key: preferenceKey || undefined,
              deterministic_id: deterministicId || undefined,
              version: preferenceKey ? version : 1,
              comp_code: canonicalComp,
              conversation_id: conversationId,
              extracted_at: new Date(now).toISOString(),
              expires_at: new Date(now + ttlMs).toISOString()
            }
          };

          // Step 1: Persist new preference first (fail-safe: previous preference preserved if write fails)
          const result = await client.add(messages, addOptions);

          // Step 2: ONLY upon successful persistence, supersede old conflicting memories
          if (conflicting.length > 0) {
            for (const oldMem of conflicting) {
              if (oldMem && oldMem.id && oldMem.id !== deterministicId) {
                try {
                  await client.delete(oldMem.id);
                  console.log(`🔄 [Mem0-ConflictResolution] Superseded old memory ${oldMem.id} for key ${preferenceKey} (v${version})`);
                } catch (delErr) {
                  console.warn(`[Mem0-ConflictResolution] Notice deleting superseded memory ${oldMem.id}:`, delErr?.message);
                }
              }
            }
          }

          return {
            success: true,
            result,
            preferenceKey: preferenceKey || null,
            version,
            supersededCount: conflicting.length
          };
        } finally {
          if (lockAcquired && sequelize) {
            let releaseFailed = false;
            try {
              const relOpts = {
                replacements: { resource },
                type: sequelize.QueryTypes?.SELECT || "SELECT"
              };
              if (pinnedConn) {
                relOpts.connection = pinnedConn;
              }

              const relRows = await sequelize.query(
                `DECLARE @rel INT; EXEC @rel = sp_releaseapplock @Resource = :resource, @LockOwner = 'Session'; SELECT @rel AS relStatus, @@SPID AS spid;`,
                relOpts
              );
              const relStatus = Array.isArray(relRows) && relRows.length > 0 ? relRows[0].relStatus : relRows?.relStatus;
              if (relStatus < 0) {
                console.error(`🚨 [Mem0-Lock] sp_releaseapplock returned error code ${relStatus} for ${resource} on SPID ${acquiredSpid}`);
                releaseFailed = true;
              }
            } catch (relErr) {
              console.error(`🚨 [Mem0-Lock] Exception releasing applock for ${resource} on SPID ${acquiredSpid}:`, relErr?.message);
              releaseFailed = true;
            }

            // CRITICAL: If release failed or threw, destroy the physical connection so that
            // an orphaned lock can NEVER leak back into the Sequelize connection pool!
            if (pinnedConn) {
              try {
                if (releaseFailed && typeof sequelize.connectionManager?.destroyConnection === "function") {
                  console.warn(`🔒 [Mem0-Lock] Destroying connection SPID ${acquiredSpid} to guarantee lock release.`);
                  await sequelize.connectionManager.destroyConnection(pinnedConn);
                } else if (typeof sequelize.connectionManager?.releaseConnection === "function") {
                  await sequelize.connectionManager.releaseConnection(pinnedConn);
                }
              } catch (_) {}
              pinnedConn = null;
            }
          } else if (pinnedConn && typeof sequelize.connectionManager?.releaseConnection === "function") {
            await sequelize.connectionManager.releaseConnection(pinnedConn).catch(() => {});
            pinnedConn = null;
          }
        }
      };

      // Wrap in-process mutex by user and preference key
      if (preferenceKey) {
        const localKey = `${canonicalUserId}_${preferenceKey}`;
        return await this.asyncKeyLock.acquire(localKey, executeCriticalSection);
      }

      return await executeCriticalSection();
    }, MEM0_CONFIG.EXTRACTION_TIMEOUT_MS);
  }
}

const extractionServiceInstance = new Mem0ExtractionService();

module.exports = {
  Mem0ExtractionService,
  mem0ExtractionService: extractionServiceInstance
};

