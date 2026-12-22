/**
 * AutoVyn ERP AI Assistant — Mem0 Identity Service
 * File: services/memory/mem0/Mem0IdentityService.js
 * 
 * Strict deterministic server-side identity derivation and validation.
 * Memory scopes are never derived from untrusted client payloads.
 */

"use strict";

const crypto = require("crypto");

class Mem0IdentityService {
  /**
   * Derives a deterministic, canonical user identifier for Mem0.
   * Format: {COMPCODE}_USR_{NUMERIC_USER_ID}
   * Example: AUTOVYN_USR_1042
   */
  static getCanonicalUserId(userContext = {}) {
    const rawComp = String(userContext.compcode || userContext.CompCode || "AUTOVYN").trim().toUpperCase();
    const cleanComp = rawComp.replace(/[^A-Z0-9_-]/g, "") || "AUTOVYN";

    const rawUserId = userContext.numericUserId ?? userContext.userId ?? userContext.user_id ?? userContext.userCode;
    if (rawUserId === null || rawUserId === undefined || String(rawUserId).trim() === "") {
      return `${cleanComp}_USR_ANONYMOUS`;
    }
    const rawStr = String(rawUserId).trim();
    const digitsOnly = rawStr.replace(/\D/g, "");
    if (/^\d+$/.test(rawStr) || (/^(?:USR|USER)[-_]?\d+$/i.test(rawStr) && digitsOnly.length > 0)) {
      const numericUserId = parseInt(digitsOnly, 10);
      if (Number.isFinite(numericUserId) && numericUserId > 0) {
        return `${cleanComp}_USR_${numericUserId}`;
      }
    }

    const digest = crypto
      .createHash("sha256")
      .update(`${cleanComp}:${rawStr.toUpperCase()}`)
      .digest("hex")
      .slice(0, 12)
      .toUpperCase();
    return `${cleanComp}_USR_H_${digest}`;
  }

  /**
   * Derives a deterministic agent identifier.
   */
  static getCanonicalAgentId() {
    return "autovyn_copilot_v6";
  }

  /**
   * Derives a deterministic run/session identifier for conversation scoping.
   */
  static getCanonicalRunId(conversationId) {
    if (!conversationId) return null;
    const clean = String(conversationId).trim().replace(/[^a-zA-Z0-9_-]/g, "");
    return clean ? `conv_${clean}` : null;
  }

  /**
   * Parses a canonical user ID into its components.
   */
  static parseCanonicalUserId(canonicalId = "") {
    if (!canonicalId || typeof canonicalId !== "string") {
      return { compCode: null, numericUserId: null, userToken: null, isValid: false };
    }
    const match = canonicalId.match(/^([A-Z0-9_-]+)_USR_([A-Z0-9_]+)$/);
    if (!match) {
      return { compCode: null, numericUserId: null, userToken: null, isValid: false };
    }
    const isNumeric = /^\d+$/.test(match[2]);
    return {
      compCode: match[1],
      numericUserId: isNumeric ? parseInt(match[2], 10) : null,
      userToken: match[2],
      isValid: true
    };
  }

  /**
   * Validates that the authenticated user owns the target memory scope.
   */
  static validateScopeOwnership(userContext, targetCanonicalId) {
    const callerId = this.getCanonicalUserId(userContext);
    if (callerId !== targetCanonicalId) {
      // Super Admin bypass check if roleFlag === 1
      if (Number(userContext?.roleFlag) === 1) {
        // Super Admin still cannot cross tenant boundaries
        const parsedTarget = this.parseCanonicalUserId(targetCanonicalId);
        const callerComp = String(userContext?.compcode || "").trim().toUpperCase();
        if (!parsedTarget.isValid || !callerComp || parsedTarget.compCode !== callerComp) {
          throw new Error("Access Denied: Cross-tenant memory access forbidden for Super Admin");
        }
        return true;
      }
      throw new Error(`Access Denied: User ${callerId} cannot access memory scope ${targetCanonicalId}`);
    }
    return true;
  }

  /**
   * Generates a deterministic RFC 4122 UUID (UUIDv5 equivalent)
   * for deterministic Qdrant point IDs, preventing duplicates and ensuring idempotent updates.
   */
  static getDeterministicPointId(canonicalUserId, preferenceKey, uniqueSeed = "") {
    const rawSeed = `autovyn:${canonicalUserId}:${preferenceKey || "general"}:${uniqueSeed}`.toLowerCase();
    const hex = crypto.createHash("md5").update(rawSeed).digest("hex");
    // Format 32-char hex as RFC 4122 UUID: 8-4-4-4-12
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
}

module.exports = {
  Mem0IdentityService
};

