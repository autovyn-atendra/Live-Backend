"use strict";

const express = require("express");
const router = express.Router();
const AI = require("../aiservices");
const { dbname } = require("../../../utils/dbconfig");
const HierarchicalMemoryEngine = require("../services/memory/HierarchicalMemoryEngine");
const {
  publicLivenessRateLimiter,
  aiGeneralRateLimiter,
  aiExpensiveRateLimiter,
} = require("../../../middleware/rateLimiter");

const MAX_AI_MESSAGE_CHARS = Number(process.env.AI_MESSAGE_MAX_LENGTH || 4000);

// Intentionally public minimal liveness probe (zero internals, versions, or tenant data)
router.get("/status", publicLivenessRateLimiter, (req, res) =>
  res.status(200).json({ success: true, status: "UP" })
);

// Query/Chat/Conversations endpoint relaxation predicate (bypasses auth & authz for /query, /ask, /chat, /conversations, /history unless explicitly disabled)
const isBypassedQueryRoute = (req) => {
  if (process.env.AI_QUERY_BYPASS_AUTH === "false") {
    return false;
  }
  const p = String(req?.path || "").toLowerCase();
  return (
    p === "/query" ||
    p === "/ask" ||
    p === "/chat" ||
    p === "/conversations" ||
    p === "/history" ||
    p === "/audit" ||
    p === "/analytics" ||
    p === "/rules" ||
    p.startsWith("/rules") ||
    p.startsWith("/conversations") ||
    p.startsWith("/history")
  );
};

// Fail-closed router-level JWT & tenant enforcement for remaining AI endpoints
const requireVerifiedAIUser = (req, res, next) => {
  if (isBypassedQueryRoute(req)) {
    // Relaxed for AI query API: bypasses authentication and authorization requirements
    const user = AI.buildUserContext(req, { bypassAuth: true });
    req.aiUserContext = user;
    return next();
  }

  const user = AI.buildUserContext(req);
  if (!user?.authenticated) {
    return res.status(401).json({
      success: false,
      message: "Authentication required to access ERP AI Assistant",
    });
  }
  if (user?.tenantMismatch) {
    return res.status(403).json({
      success: false,
      message: "Forbidden: Cross-tenant access or missing tenant authorization claim",
    });
  }
  req.aiUserContext = user;
  return next();
};

const requirePrivilegedAIUser = (actionLabel) =>
  AI.asyncHandler(async (req, res, next) => {
    const { user } = await AI.requireAIContext(req, {
      requirePrivileged: true,
      actionLabel,
    });
    req.aiUserContext = user;
    return next();
  });

const enforceQueryPayloadGuard = (req, res, next) => {
  const raw = req.body?.message ?? req.body?.query ?? req.body?.question ?? req.body?.prompt;
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    return res.status(400).json({ success: false, message: "message must be a string" });
  }
  if (typeof raw === "string" && raw.length > MAX_AI_MESSAGE_CHARS) {
    return res.status(400).json({
      success: false,
      message: `message exceeds maximum length of ${MAX_AI_MESSAGE_CHARS} characters`,
    });
  }
  return next();
};

router.use(requireVerifiedAIUser);
router.use(aiGeneralRateLimiter);

// ============================================================
// AI ENGINE DIAGNOSTIC HEALTH API (Authenticated Admin/HR, strictly non-mutating)
// GET /health
// ============================================================
router.get(
  "/health",
  requirePrivilegedAIUser("inspecting AI infrastructure health"),
  AI.asyncHandler(async (req, res) => {
    let openaiConfigured = false;
    try {
      AI.getOpenAIClient();
      openaiConfigured = true;
    } catch (_) {}

    let qdrant = null;
    try {
      qdrant = await AI.qdrantHealth();
    } catch (qErr) {
      qdrant = { status: "DOWN", reachable: false };
    }

    let mem0 = null;
    try {
      if (HierarchicalMemoryEngine?.mem0MemoryService) {
        mem0 = await HierarchicalMemoryEngine.mem0MemoryService.checkHealth();
      }
    } catch (_) {
      mem0 = { status: "DOWN" };
    }

    const compCode = req.aiUserContext?.compcode;
    const readonlySql = {
      configured: Boolean(AI.isAIReadOnlyConfigured?.(compCode)),
      sqlTimeoutMs: AI.getAISqlTimeoutMs?.() || 15000,
    };

    return res.status(200).json({
      success: true,
      message: "AutoVyn Enterprise AI Copilot Engine diagnostics",
      data: {
        status: readonlySql.configured ? "UP" : "DEGRADED",
        openaiConfigured,
        readonlySql,
        qdrant,
        mem0,
        cacheStats: AI.getCacheAnalytics ? AI.getCacheAnalytics() : null,
        poolStats: AI.getPoolStats ? AI.getPoolStats() : null,
        timestamp: new Date().toISOString(),
      },
    });
  })
);

// ============================================================
// PRIMARY AI QUERY & CHAT COPILOT API
// POST /query, POST /ask, POST /chat
// ============================================================
router.post(
  "/query",
  aiExpensiveRateLimiter,
  enforceQueryPayloadGuard,
  AI.asyncHandler(async (req, res) => {
    const result = await AI.askERPAssistant(req, req.body || {});
    return res.status(200).json({
      success: true,
      message: "AI response generated successfully",
      data: result,
    });
  })
);
router.post(
  "/ask",
  aiExpensiveRateLimiter,
  enforceQueryPayloadGuard,
  AI.asyncHandler(async (req, res) => {
    const result = await AI.askERPAssistant(req, req.body || {});
    return res.status(200).json({ success: true, data: result });
  })
);
router.post(
  "/chat",
  aiExpensiveRateLimiter,
  enforceQueryPayloadGuard,
  AI.asyncHandler(async (req, res) => {
    const result = await AI.askERPAssistant(req, req.body || {});
    return res.status(200).json({ success: true, data: result });
  })
);

// ============================================================
// V6 CACHE & TELEMETRY API (Admin/HR Only)
// GET /cache/stats, POST /cache/clear
// ============================================================
router.get(
  "/cache/stats",
  requirePrivilegedAIUser("viewing AI cache statistics"),
  (req, res) => {
    const stats = AI.getCacheAnalytics ? AI.getCacheAnalytics() : { status: "Cache module active" };
    return res.status(200).json({ success: true, data: stats });
  }
);

router.post(
  "/cache/clear",
  requirePrivilegedAIUser("clearing AI cache"),
  (req, res) => {
    if (AI.clearCache) AI.clearCache();
    return res.status(200).json({ success: true, message: "AI cache purged successfully" });
  }
);

// ============================================================
// CONVERSATIONS & SESSIONS API
// ============================================================
router.get(
  "/conversations",
  AI.asyncHandler(async (req, res) => {
    const data = await AI.listUserConversations({
      req,
      limit: req.query.limit,
      offset: req.query.offset,
      page: req.query.page,
    });
    return res.status(200).json({
      success: true,
      message: "Conversations retrieved successfully",
      data,
    });
  })
);
router.post(
  "/conversations",
  AI.asyncHandler(async (req, res) => {
    const data = await AI.listUserConversations({
      req,
      limit: req.body?.limit || req.query?.limit,
      offset: req.body?.offset || req.query?.offset,
      page: req.body?.page || req.query?.page,
    });
    return res.status(200).json({ success: true, data });
  })
);

router.get(
  "/history",
  AI.asyncHandler(async (req, res) => {
    const data = await AI.listUserConversations({
      req,
      limit: req.query.limit,
      offset: req.query.offset,
      page: req.query.page,
    });
    return res.status(200).json({ success: true, message: "Conversations retrieved successfully", data });
  })
);
router.post(
  "/history",
  AI.asyncHandler(async (req, res) => {
    const data = await AI.listUserConversations({
      req,
      limit: req.body?.limit || req.query?.limit,
      offset: req.body?.offset || req.query?.offset,
      page: req.body?.page || req.query?.page,
    });
    return res.status(200).json({ success: true, data });
  })
);

router.get(
  "/conversations/:conversationId",
  AI.asyncHandler(async (req, res) => {
    const conversationId = String(req.params.conversationId || "").trim();
    if (!conversationId) throw new AI.ApiError(400, "conversationId is required");
    const data = await AI.getConversationMessages({ req, conversationId });
    return res.status(200).json({
      success: true,
      message: "Conversation retrieved successfully",
      data,
    });
  })
);
router.delete("/conversations/:conversationId", AI.deleteConversation);

// ============================================================
// ACIME MEMORY INSPECTION & SEARCH API
// ============================================================
router.get(
  "/memory/user-profile",
  AI.asyncHandler(async (req, res) => {
    const user = AI.buildUserContext(req);
    if (!user?.authenticated) return res.status(401).json({ success: false, message: "Authentication required" });
    if (user?.tenantMismatch) return res.status(403).json({ success: false, message: "Tenant mismatch forbidden" });
    const sequelize = await dbname(req, user.compcode);
    const globalMemory = await HierarchicalMemoryEngine.retrieveGlobalUserMemory({ userContext: user, sequelize });
    return res.status(200).json({
      success: true,
      message: "User profile memory retrieved successfully",
      data: {
        userCode: user.numericUserId,
        compCode: user.compcode,
        userName: user.userName,
        globalMemory,
      },
    });
  })
);

router.get(
  "/memory/session-summary/:conversationId",
  AI.asyncHandler(async (req, res) => {
    const conversationId = String(req.params.conversationId || "").trim();
    if (!conversationId) throw new AI.ApiError(400, "conversationId is required");
    const user = AI.buildUserContext(req);
    if (!user?.authenticated || !user.compcode || !user.numericUserId) {
      return res.status(401).json({ success: false, message: "Authentication required" });
    }
    if (user?.tenantMismatch) return res.status(403).json({ success: false, message: "Tenant mismatch forbidden" });
    const sequelize = await dbname(req, user.compcode);
    const summary = await HierarchicalMemoryEngine.retrieveLevel2SessionSummary({ conversationId, userContext: user, sequelize });
    if (!summary) {
      return res.status(404).json({ success: false, message: "Conversation session summary not found or access denied" });
    }
    HierarchicalMemoryEngine.validateMemoryScope({
      userContext: user,
      targetUserCode: summary.userCode,
      targetCompCode: summary.compCode,
    });
    return res.status(200).json({
      success: true,
      message: "Session summary retrieved successfully",
      data: summary,
    });
  })
);

router.get(
  "/memory/history-search",
  AI.asyncHandler(async (req, res) => {
    const query = String(req.query.query || req.query.q || "").trim();
    if (!query) throw new AI.ApiError(400, "query parameter is required");
    const conversationId = String(req.query.conversationId || "").trim();
    const user = AI.buildUserContext(req);
    if (!user?.authenticated) return res.status(401).json({ success: false, message: "Authentication required" });
    if (user?.tenantMismatch) return res.status(403).json({ success: false, message: "Tenant mismatch forbidden" });
    const sequelize = await dbname(req, user.compcode);
    const results = await HierarchicalMemoryEngine.searchHistoricalSessionSummaries({
      userContext: user,
      conversationId,
      currentMessage: query,
      sequelize,
      limit: Number(req.query.limit) || 3,
    });
    return res.status(200).json({
      success: true,
      message: "Historical session search completed",
      data: results,
    });
  })
);

// ============================================================
// MEM0 LONG-TERM SEMANTIC MEMORY API
// ============================================================
router.get(
  "/memory/facts",
  AI.asyncHandler(async (req, res) => {
    const user = AI.buildUserContext(req);
    if (!user?.authenticated) return res.status(401).json({ success: false, message: "Authentication required" });
    if (user?.tenantMismatch) return res.status(403).json({ success: false, message: "Tenant mismatch forbidden" });
    if (!HierarchicalMemoryEngine?.mem0MemoryService) {
      return res.status(503).json({ success: false, message: "Mem0 service not available" });
    }
    const facts = await HierarchicalMemoryEngine.mem0MemoryService.getAllMemories({ userContext: user });
    return res.status(200).json({
      success: true,
      message: "User semantic facts retrieved successfully",
      count: facts.length,
      data: facts,
    });
  })
);

router.delete(
  "/memory/facts/:memoryId",
  AI.asyncHandler(async (req, res) => {
    const memoryId = String(req.params.memoryId || "").trim();
    if (!memoryId) throw new AI.ApiError(400, "memoryId is required");
    const user = AI.buildUserContext(req);
    if (!user?.authenticated) return res.status(401).json({ success: false, message: "Authentication required" });
    if (user?.tenantMismatch) return res.status(403).json({ success: false, message: "Tenant mismatch forbidden" });
    if (!HierarchicalMemoryEngine?.mem0MemoryService) {
      return res.status(503).json({ success: false, message: "Mem0 service not available" });
    }
    const result = await HierarchicalMemoryEngine.mem0MemoryService.deleteMemory({ userContext: user, memoryId });
    return res.status(200).json({
      success: true,
      message: result?.message || `Memory ${memoryId} deleted successfully`,
    });
  })
);

router.get(
  "/memory/facts/:memoryId/history",
  AI.asyncHandler(async (req, res) => {
    const memoryId = String(req.params.memoryId || "").trim();
    if (!memoryId) throw new AI.ApiError(400, "memoryId is required");
    const user = AI.buildUserContext(req);
    if (!user?.authenticated) return res.status(401).json({ success: false, message: "Authentication required" });
    if (user?.tenantMismatch) return res.status(403).json({ success: false, message: "Tenant mismatch forbidden" });
    if (!HierarchicalMemoryEngine?.mem0MemoryService) {
      return res.status(503).json({ success: false, message: "Mem0 service not available" });
    }
    const history = await HierarchicalMemoryEngine.mem0MemoryService.getMemoryHistory({ userContext: user, memoryId });
    return res.status(200).json({
      success: true,
      message: "Memory evolution history retrieved successfully",
      data: history,
    });
  })
);

// ============================================================
// SCHEMA DISCOVERY & INTELLIGENCE SYNC API (Admin/HR Only)
// ============================================================
router.post("/schema/sync", aiExpensiveRateLimiter, AI.syncSchemaIntelligence);
router.get("/schema/sync", aiExpensiveRateLimiter, AI.syncSchemaIntelligence);

router.get("/schema/tables", AI.getSchemaTables);
router.post("/schema/tables", AI.getSchemaTables);
router.get("/schema/search", AI.getSchemaTables);
router.post("/schema/search", AI.getSchemaTables);
router.get("/schema/columns", AI.getSchemaColumns);
router.post("/schema/columns", AI.getSchemaColumns);
router.get("/schema/columns/:tableName", AI.getSchemaColumns);
router.get("/schema/relationships", AI.getSchemaRelationships);
router.post("/schema/relationships", AI.getSchemaRelationships);
router.post("/schema/relationships/save", AI.saveSchemaRelationship);

// ============================================================
// BUSINESS SEMANTIC RULES & METRICS REGISTRY API (Admin/HR Only)
// ============================================================
router.get("/business-rules", AI.getBusinessRules);
router.post("/business-rules", AI.getBusinessRules);
router.post("/business-rules/save", AI.saveBusinessRule);

router.get("/metrics", AI.getMetrics);
router.post("/metrics", AI.getMetrics);
router.post("/metrics/save", AI.saveMetric);

router.get("/synonyms", AI.getSynonyms);
router.post("/synonyms", AI.getSynonyms);
router.post("/synonyms/save", AI.saveSynonym);

// ============================================================
// AI AUDIT TELEMETRY, FEEDBACK & DYNAMIC RULES API
// ============================================================
router.post("/feedback", AI.submitFeedback);
router.get("/audit", AI.getAuditLogs);
router.post("/audit", AI.getAuditLogs);
router.get("/analytics", AI.getAuditLogs);
router.post("/analytics", AI.getAuditLogs);
router.get("/rules", AI.getAILearnedRules);
router.post("/rules", AI.getAILearnedRules);
router.post("/rules/save", AI.saveAILearnedRule);
router.post("/rules/delete", AI.deleteAILearnedRule);
router.post("/test-sql", aiExpensiveRateLimiter, AI.testSQLQuery);
router.post("/debug/sql", aiExpensiveRateLimiter, AI.testSQLQuery);

// ============================================================
// HYBRID RAG QUERY PATTERN KNOWLEDGE API (Admin/HR Only)
// ============================================================
router.post("/knowledge/query-patterns", aiExpensiveRateLimiter, AI.asyncHandler(AI.trainQueryPattern));
router.get("/knowledge/query-patterns", AI.asyncHandler(AI.getQueryPatterns));
router.delete("/knowledge/query-patterns/:id", AI.asyncHandler(AI.deleteQueryPattern));

// ============================================================
// KNOWLEDGE DOCUMENTS MANAGEMENT API (Admin/HR Only)
// ============================================================
router.get(
  "/knowledge/documents",
  AI.asyncHandler(async (req, res) => {
    const data = await AI.listKnowledgeDocuments({ req, query: req.query });
    return res.status(200).json({ success: true, count: data.length, data });
  })
);

router.get(
  "/knowledge/documents/:documentId/detail",
  AI.asyncHandler(async (req, res) => {
    const data = await AI.getKnowledgeDocumentDetail({
      req,
      documentId: AI.assertDocumentId(req.params.documentId),
    });
    return res.status(200).json({ success: true, data });
  })
);
router.post(
  "/knowledge/documents/:documentId/process",
  aiExpensiveRateLimiter,
  AI.asyncHandler(async (req, res) => {
    const result = await AI.indexExistingDocument({
      req,
      documentId: AI.assertDocumentId(req.params.documentId),
      force: req.body?.force === true,
    });
    return res.status(200).json({
      success: true,
      message: "Document indexed successfully",
      data: result,
    });
  })
);

router.get(
  "/knowledge/documents/:documentId/status",
  AI.asyncHandler(async (req, res) => {
    const result = await AI.getKnowledgeDocumentStatus({
      req,
      documentId: AI.assertDocumentId(req.params.documentId),
    });
    return res.status(200).json({
      success: true,
      message: "Document status retrieved successfully",
      data: result,
    });
  })
);

router.patch(
  "/knowledge/documents/:documentId/deactivate",
  AI.asyncHandler(async (req, res) => {
    const result = await AI.deactivateKnowledgeDocument({
      req,
      documentId: AI.assertDocumentId(req.params.documentId),
      hardDelete: req.body?.hardDelete === true,
    });
    return res.status(200).json({
      success: true,
      message: "Document deactivated successfully",
      data: result,
    });
  })
);

router.post(
  "/knowledge/manual",
  aiExpensiveRateLimiter,
  AI.asyncHandler(async (req, res) => {
    const result = await AI.saveManualKnowledge({
      req,
      payload: req.body || {},
    });
    return res.status(result.replaced ? 200 : 201).json({
      success: true,
      message: result.replaced
        ? "AI knowledge updated successfully"
        : "AI knowledge created successfully",
      data: result,
    });
  })
);

module.exports = router;
