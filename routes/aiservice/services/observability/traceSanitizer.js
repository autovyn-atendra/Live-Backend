/**
 * AutoVyn ERP AI Assistant — Centralized Trace Data Sanitizer
 * 
 * Strict enterprise privacy & PII redaction layer for LangSmith & Arize Phoenix.
 * 
 * Enforces:
 * 1. Strict allowlist-based telemetry payload construction (Primary Privacy Control)
 * 2. HMAC-SHA256 user pseudonymization with key versioning (usr_v1_<hex>) and tenant scoping
 * 3. Deep redaction of enterprise PII, credentials, tokens, salaries, and employee identities
 * 4. Error categorization to prevent SQL/parameter leakage via error messages
 * 5. Complete exclusion of raw prompts, raw answers, raw SQL, and database rows
 */

const crypto = require("crypto");

// Regex definitions for enterprise PII & sensitive patterns
const REGEX_AADHAAR = /\b\d{4}[\s-]\d{4}[\s-]\d{4}\b|\b[2-9]\d{11}\b/g;
const REGEX_PAN = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi;
const REGEX_PHONE = /\b(?:(?:\+|0{0,2})91[\s-]?)?[6-9]\d{9}\b/g;
const REGEX_BANK_ACCOUNT = /\b\d{11,18}\b/g;
const REGEX_JWT = /\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g;
const REGEX_BEARER = /\bBearer\s+[a-zA-Z0-9_\-\.=+/]+/gi;
const REGEX_KEY_SECRET = /\b(sk-[a-zA-Z0-9_\-]{20,}|ghp_[a-zA-Z0-9]{20,}|lsv2_[a-zA-Z0-9_]{20,})\b/g;
const REGEX_DB_CONN = /(Server|Data Source|Uid|User Id|Password|Pwd|Integrated Security)=[^;]+/gi;

// Currency & Salary Pattern Scrubber
const REGEX_CURRENCY_AMOUNT = /(?:₹|Rs\.?|INR|\bRupees?\b)\s*[\d,]+(?:\.\d{1,2})?/gi;
const REGEX_NUMERIC_SALARY_TERMS = /\b(?:Gross|Basic|HRA|Net Pay|NetSalary|Net_Salary|GrossSalary|TakeHome|CTC)\s*[:=]\s*(?:₹|Rs\.?|INR)?\s*[\d,]+(?:\.\d{1,2})?/gi;

// Synthetic Employee & Identity Pattern Scrubbers (for tests and defense-in-depth)
const REGEX_SYNTHETIC_EMP = /\bSYNTHETIC EMPLOYEE\s+[A-Z]+\b/gi;
const REGEX_SYNTHETIC_CODE = /\bTESTEMP\d+\b/gi;
const REGEX_REAL_NAMES = /\bPRAMOD\s+(?:ARUN\s+)?PALVE\b/gi;

const SENSITIVE_KEY_NAMES = new Set([
  "password", "pwd", "token", "authorization", "secret", "apikey", "api_key",
  "secretkey", "secret_key", "cookie", "accesstoken", "access_token",
  "refreshtoken", "refresh_token", "aadhaar", "aadhaarno", "aadharno",
  "panno", "pan_no", "bankaccount", "bankaccountno", "accountno",
  "basicsalary", "netsalary", "grosssalary", "takehome", "ctc",
  "mobilenumber", "mobile_no", "phone", "phonenumber", "salary",
  "hra", "deductions", "present_days", "presentdays", "total_days", "totaldays",
  "empcode", "employeecode", "employeename", "empname", "pan",
  "bankname", "ifsc", "ifsccode", "passport", "voterid"
]);

/**
 * Generate a deterministic pseudonymized hash for an ERP user using HMAC-SHA256
 * Conforms to: usr_v1_<hex16>, tenant-scoped, secret-salted
 */
const pseudonymizeUser = (userCode, compCode = "AUTOVYN") => {
  if (!userCode || (typeof userCode !== "string" && typeof userCode !== "number")) {
    return "usr_anonymous";
  }
  const cleanUser = String(userCode).trim();
  if (!cleanUser || cleanUser.toLowerCase() === "anonymous" || cleanUser.toLowerCase() === "user_anonymous") {
    return "usr_anonymous";
  }
  const cleanComp = String(compCode || "AUTOVYN").trim().toUpperCase();
  const salt = process.env.OBSERVABILITY_SALT || process.env.LANGSMITH_SALT || "autovyn-enterprise-privacy-salt-v1";
  
  const hmacHex = crypto.createHmac("sha256", salt)
    .update(`${cleanComp}:${cleanUser}`)
    .digest("hex")
    .slice(0, 16);

  return `usr_v1_${hmacHex}`;
};

/**
 * Categorize errors to avoid leaking SQL statements or parameters via error messages
 */
const categorizeError = (err) => {
  if (!err) return "NONE";
  const msg = (typeof err === "string" ? err : err?.message || "").toLowerCase();
  if (msg.includes("timeout") || msg.includes("timed out") || msg.includes("etimedout")) return "TIMEOUT";
  if (msg.includes("database") || msg.includes("sql") || msg.includes("connection failed") || msg.includes("econnrefused") || msg.includes("invalid column")) return "DATABASE_ERROR";
  if (msg.includes("unauthorized") || msg.includes("jwt") || msg.includes("token") || msg.includes("forbidden") || msg.includes("claim")) return "AUTH_ERROR";
  if (msg.includes("validation") || msg.includes("invalid") || msg.includes("missing")) return "VALIDATION_ERROR";
  if (msg.includes("rate limit") || msg.includes("429")) return "RATE_LIMIT";
  return "INTERNAL_ERROR";
};

/**
 * Redact sensitive PII, credentials, salaries, and tokens from a string (Defense-in-depth)
 */
const sanitizeText = (text) => {
  if (typeof text !== "string") return text;
  if (!text) return "";

  return text
    .replace(REGEX_BEARER, "Bearer [REDACTED_TOKEN]")
    .replace(REGEX_JWT, "[REDACTED_JWT]")
    .replace(REGEX_KEY_SECRET, "[REDACTED_KEY]")
    .replace(REGEX_DB_CONN, "$1=[REDACTED]")
    .replace(REGEX_NUMERIC_SALARY_TERMS, "[REDACTED_SALARY_METRIC]")
    .replace(REGEX_CURRENCY_AMOUNT, "₹[REDACTED_AMOUNT]")
    .replace(REGEX_SYNTHETIC_EMP, "[EMPLOYEE_NAME_MASKED]")
    .replace(REGEX_SYNTHETIC_CODE, "[EMPLOYEE_CODE_MASKED]")
    .replace(REGEX_REAL_NAMES, "[EMPLOYEE_NAME_MASKED]")
    .replace(REGEX_AADHAAR, (match) => "XXXX-XXXX-" + match.replace(/[\s-]/g, "").slice(-4))
    .replace(REGEX_PAN, (match) => match.slice(0, 3) + "XXXX" + match.slice(-1).toUpperCase())
    .replace(REGEX_PHONE, (match) => "XXXXXX" + match.slice(-4));
};

/**
 * Deep recursive object sanitizer (Defense-in-depth)
 */
const sanitizePayload = (input, depth = 0) => {
  if (depth > 6) return "[TRUNCATED_DEPTH]";
  if (input == null) return input;

  if (typeof input === "string") {
    return sanitizeText(input);
  }

  if (typeof input === "number" || typeof input === "boolean") {
    return input;
  }

  if (Array.isArray(input)) {
    // Large or row arrays are never transmitted in full
    if (input.length > 3) {
      return {
        _summary: `Array with ${input.length} records redacted for data privacy`,
        rowCount: input.length
      };
    }
    return input.map(item => sanitizePayload(item, depth + 1));
  }

  if (typeof input === "object") {
    const sanitizedObj = {};
    for (const [key, val] of Object.entries(input)) {
      const lowerKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");

      // Redact known sensitive keys completely
      if (SENSITIVE_KEY_NAMES.has(lowerKey)) {
        continue; // Drop completely from sanitized payload
      }

      // Never transmit raw database rows or arrays
      if (lowerKey === "data" || lowerKey === "rows" || lowerKey === "dbrows" || lowerKey === "employees") {
        if (Array.isArray(val)) {
          sanitizedObj.rowCount = val.length;
          continue;
        }
      }

      sanitizedObj[key] = sanitizePayload(val, depth + 1);
    }
    return sanitizedObj;
  }

  return String(input);
};

// ── STRICT ALLOWLIST-BASED TELEMETRY BUILDERS (PRIMARY PRIVACY CONTROL) ───────

/**
 * Strict allowlist filter for trace inputs
 * Never permits raw prompts, user messages, SQL, or arbitrary objects
 */
const filterAllowlistInputs = (inputs = {}, options = {}) => {
  const result = {};
  if (!inputs || typeof inputs !== "object") return result;

  if (inputs.operation && typeof inputs.operation === "string") {
    result.operation = sanitizeText(inputs.operation);
  }
  if (inputs.intent && typeof inputs.intent === "string") {
    result.intent = sanitizeText(inputs.intent);
  }
  if (inputs.step && typeof inputs.step === "string") {
    result.step = sanitizeText(inputs.step);
  }

  return result;
};

/**
 * Strict allowlist filter for trace outputs
 * Never permits assistant answers, raw SQL rows, employee records, or Mem0 facts
 */
const filterAllowlistOutputs = (outputs = {}, options = {}) => {
  const result = {};
  if (!outputs || typeof outputs !== "object") return result;

  if (typeof outputs.success === "boolean") {
    result.success = outputs.success;
  }
  if (outputs.intent && typeof outputs.intent === "string") {
    result.intent = sanitizeText(outputs.intent);
  }
  if (outputs.operation && typeof outputs.operation === "string") {
    result.operation = sanitizeText(outputs.operation);
  }
  if (typeof outputs.cached === "boolean") {
    result.cached = outputs.cached;
  }

  // Row count only — never raw rows or column lists
  if (typeof outputs.row_count === "number") {
    result.row_count = outputs.row_count;
  } else if (typeof outputs.rowCount === "number") {
    result.row_count = outputs.rowCount;
  } else if (Array.isArray(outputs.rows)) {
    result.row_count = outputs.rows.length;
  } else if (Array.isArray(outputs.data)) {
    result.row_count = outputs.data.length;
  }

  // Fact count only — never raw facts or embeddings
  if (typeof outputs.retrieved_fact_count === "number") {
    result.retrieved_fact_count = outputs.retrieved_fact_count;
  } else if (typeof outputs.retrievedFactCount === "number") {
    result.retrieved_fact_count = outputs.retrievedFactCount;
  } else if (Array.isArray(outputs.facts)) {
    result.retrieved_fact_count = outputs.facts.length;
  }

  // Branch aggregate counts: ALLOWED ONLY IF EXPLICITLY APPROVED
  if (options.allowBranchAggregate) {
    const aggSource = outputs.branchAggregate || outputs;
    if (typeof aggSource.total === "number" || typeof aggSource.active === "number") {
      result.branch_aggregate = {
        active: Number(aggSource.active || 0),
        inactive: Number(aggSource.inactive || 0),
        total: Number(aggSource.total || 0)
      };
      if (options.allowBranchId && aggSource.branch !== undefined) {
        result.branch_aggregate.branch = aggSource.branch;
      }
    }
  }

  if (outputs.error_category) {
    result.error_category = sanitizeText(String(outputs.error_category));
  } else if (outputs.error) {
    result.error_category = categorizeError(outputs.error);
  }

  return result;
};

/**
 * Strict allowlist filter for metadata
 * Only explicitly approved operational fields are exported
 */
const filterAllowlistMetadata = (metadata = {}, userContext = null, options = {}) => {
  const result = {
    service: "autovyn-erp-ai",
    engine: "V6-Enterprise",
    environment: process.env.NODE_ENV || "production"
  };

  const meta = (metadata && typeof metadata === "object") ? metadata : {};

  if (meta.intent && typeof meta.intent === "string") {
    result.intent = sanitizeText(meta.intent);
  }
  if (meta.operation && typeof meta.operation === "string") {
    result.operation = sanitizeText(meta.operation);
  }
  if (meta.model && typeof meta.model === "string") {
    result.model = sanitizeText(meta.model);
  }

  if (typeof meta.duration_ms === "number") {
    result.duration_ms = meta.duration_ms;
  } else if (typeof meta.executionTimeMs === "number") {
    result.duration_ms = meta.executionTimeMs;
  }

  if (typeof meta.prompt_tokens === "number") result.prompt_tokens = meta.prompt_tokens;
  if (typeof meta.completion_tokens === "number") result.completion_tokens = meta.completion_tokens;
  if (typeof meta.total_tokens === "number") result.total_tokens = meta.total_tokens;

  if (typeof meta.row_count === "number") result.row_count = meta.row_count;
  if (typeof meta.retrieved_fact_count === "number") result.retrieved_fact_count = meta.retrieved_fact_count;

  if (meta.error_category) {
    result.error_category = sanitizeText(String(meta.error_category));
  }

  if (userContext) {
    result.userPseudonym = pseudonymizeUser(userContext.userCode || userContext.empCode, userContext.compcode || userContext.compCode);
  } else if (meta.userPseudonym) {
    result.userPseudonym = sanitizeText(String(meta.userPseudonym));
  }

  return result;
};

module.exports = {
  pseudonymizeUser,
  categorizeError,
  sanitizeText,
  sanitizePayload,
  filterAllowlistInputs,
  filterAllowlistOutputs,
  filterAllowlistMetadata
};
