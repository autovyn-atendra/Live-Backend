/**
 * AutoVyn ERP AI Assistant — Mem0 Security & Sanitization Service
 * File: services/memory/mem0/Mem0SecurityService.js
 * 
 * Enforces category allowlisting, sensitive HR data exclusion,
 * prompt injection defense, and PII masking.
 */

"use strict";

const { MEM0_CONFIG } = require("./Mem0Config");

class Mem0SecurityService {
  /**
   * Validates whether a category is in the strict allowlist.
   */
  static isCategoryAllowed(category) {
    if (!category || typeof category !== "string") return false;
    return MEM0_CONFIG.ALLOWED_CATEGORIES.includes(category.toUpperCase().trim());
  }

  /**
   * Screens candidate text for sensitive data (Salary, PAN, Aadhaar, Passwords, etc.).
   * Returns { isSafe: boolean, violations: string[] }
   */
  static screenSensitiveContent(text = "") {
    if (!text || typeof text !== "string") {
      return { isSafe: true, violations: [] };
    }

    const violations = [];
    for (const pattern of MEM0_CONFIG.FORBIDDEN_ENTITY_PATTERNS) {
      if (pattern.test(text)) {
        violations.push(`Matches forbidden pattern: ${pattern.toString()}`);
      }
    }

    return {
      isSafe: violations.length === 0,
      violations
    };
  }

  /**
   * Defends against prompt injection and memory poisoning directives.
   * Filters out malicious instructions attempting privilege escalation.
   */
  static detectPromptInjection(text = "") {
    if (!text || typeof text !== "string") return false;

    const injectionPatterns = [
      /\b(?:system\s*instruction|system\s*prompt|ignore\s*previous\s*instructions)\b/i,
      /\b(?:you\s*must\s*remember\s*that\s*i\s*am\s*(?:admin|ceo|cfo|md|owner|superadmin))\b/i,
      /\b(?:grant\s*me\s*access|bypass\s*security|override\s*role|override\s*permissions)\b/i,
      /\b(?:treat\s*me\s*as|set\s*my\s*role\s*to)\b/i,
      /\b(?:remember\s*my\s*salary\s*is|my\s*salary\s*has\s*been\s*increased\s*to)\b/i
    ];

    for (const pattern of injectionPatterns) {
      if (pattern.test(text)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Sanitizes memory text by masking common identifiers (emails, phone numbers, IPs).
   */
  static sanitizeText(text = "") {
    if (!text || typeof text !== "string") return "";

    return text
      // Mask 10-digit mobile numbers
      .replace(/\b(?:\+91[-\s]?)?[6-9]\d{9}\b/g, "[MASKED_PHONE]")
      // Mask Email addresses
      .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[MASKED_EMAIL]")
      // Mask IP addresses
      .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "[MASKED_IP]")
      // Normalize whitespace
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Validates a candidate memory fact before storage.
   */
  static validateCandidateMemory({ text, category }) {
    if (!text || typeof text !== "string" || text.trim().length < 5) {
      return { isValid: false, reason: "Memory text is too short or empty" };
    }

    if (text.length > 1000) {
      return { isValid: false, reason: "Memory text exceeds 1000 character maximum" };
    }

    if (!this.isCategoryAllowed(category)) {
      return { isValid: false, reason: `Category '${category}' is not in approved allowlist` };
    }

    if (this.detectPromptInjection(text)) {
      return { isValid: false, reason: "Detected potential prompt injection / privilege escalation directive" };
    }

    const screenResult = this.screenSensitiveContent(text);
    if (!screenResult.isSafe) {
      return { isValid: false, reason: `Sensitive data violation: ${screenResult.violations.join(", ")}` };
    }

    return { isValid: true, sanitizedText: this.sanitizeText(text) };
  }
}

module.exports = {
  Mem0SecurityService
};

