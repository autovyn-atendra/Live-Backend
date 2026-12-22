/**
 * AutoVyn ERP AI Assistant — Mem0 Error & Circuit Breaker Handler
 * File: services/memory/mem0/Mem0ErrorHandler.js
 * 
 * Bounded retries, timeout enforcement, and circuit-breaker protection
 * ensuring Mem0 failures never disrupt core ERP transactions.
 */

"use strict";

const { MEM0_CONFIG } = require("./Mem0Config");

class Mem0ErrorHandler {
  constructor() {
    this.failureCount = 0;
    this.lastFailureTime = 0;
    this.circuitOpen = false;
  }

  /**
   * Checks if the circuit breaker is open (tripped).
   */
  isCircuitOpen() {
    if (!this.circuitOpen) return false;

    // Check if cooldown has elapsed
    const now = Date.now();
    if (now - this.lastFailureTime > MEM0_CONFIG.RESILIENCE.CIRCUIT_BREAKER_RESET_MS) {
      console.log("🛡️ [Mem0-CircuitBreaker] Cooldown elapsed. Half-opening circuit for retry.");
      this.circuitOpen = false;
      this.failureCount = 0;
      return false;
    }
    return true;
  }

  recordSuccess() {
    this.failureCount = 0;
    this.circuitOpen = false;
  }

  recordFailure(err) {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= MEM0_CONFIG.RESILIENCE.CIRCUIT_BREAKER_FAIL_THRESHOLD) {
      this.circuitOpen = true;
      console.warn(`🚨 [Mem0-CircuitBreaker] Tripped! ${this.failureCount} consecutive failures. Mem0 operations will be temporarily suspended.`);
    }
  }

  /**
   * Executes an async operation with timeout and bounded retries.
   */
  async executeWithRetry(operationName, fn, customTimeoutMs = null) {
    if (this.isCircuitOpen()) {
      console.warn(`[Mem0] Circuit open: skipping '${operationName}'`);
      return null;
    }

    const timeoutMs = customTimeoutMs || MEM0_CONFIG.RETRIEVAL.TIMEOUT_MS;
    let lastError = null;

    for (let attempt = 1; attempt <= MEM0_CONFIG.RESILIENCE.MAX_RETRIES; attempt++) {
      try {
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`Mem0 operation '${operationName}' timed out after ${timeoutMs}ms`)), timeoutMs)
        );

        const result = await Promise.race([fn(), timeoutPromise]);
        this.recordSuccess();
        return result;
      } catch (err) {
        lastError = err;
        console.warn(`[Mem0] Attempt ${attempt}/${MEM0_CONFIG.RESILIENCE.MAX_RETRIES} failed for '${operationName}':`, this.sanitizeErrorMessage(err?.message));
        
        if (attempt < MEM0_CONFIG.RESILIENCE.MAX_RETRIES) {
          await new Promise(r => setTimeout(r, MEM0_CONFIG.RESILIENCE.RETRY_DELAY_MS * attempt));
        }
      }
    }

    this.recordFailure(lastError);
    return null; // Fail safe
  }

  /**
   * Strips sensitive patterns and API keys from error messages before logging.
   */
  sanitizeErrorMessage(message = "") {
    if (!message || typeof message !== "string") return "Unknown error";
    return message
      .replace(/sk-[a-zA-Z0-9_-]{20,}/g, "[REDACTED_API_KEY]")
      .replace(/\b\d{10,12}\b/g, "[REDACTED_NUMERIC_ID]")
      .slice(0, 300);
  }
}

const errorHandlerInstance = new Mem0ErrorHandler();

module.exports = {
  Mem0ErrorHandler,
  mem0ErrorHandler: errorHandlerInstance
};

