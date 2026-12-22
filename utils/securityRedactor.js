"use strict";

const REGEX_BEARER = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;
const REGEX_JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const REGEX_API_KEY = /\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}|pk_[A-Za-z0-9_-]{16,}|qdr_[A-Za-z0-9_-]{12,}|lsv2_[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g;
const REGEX_DB_CONN = /((?:Server|Data Source|Uid|User Id|User|Username|Password|Pwd|ApiKey|Api[-_]?Key|Secret)\s*=\s*)([^;\r\n]+)/gi;
const REGEX_AADHAAR = /\b\d{4}[\s-]\d{4}[\s-]\d{4}\b|\b[2-9]\d{11}\b/g;
const REGEX_PAN = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi;
const REGEX_BANK_DIGITS = /\b\d{11,18}\b/g;
const REGEX_PHONE = /\b(?:\+?91[-\s]?)?[6-9]\d{9}\b/g;
const REGEX_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const REGEX_URL_CRED = /(https?:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi;

const SENSITIVE_KEYS = new Set([
  "password", "pwd", "passcode", "userpwd", "userpass", "lastpwd",
  "secret", "secretkey", "apikey", "token", "accesstoken", "refreshtoken",
  "idtoken", "oauthtoken", "authorization", "xaccesstoken", "cookie",
  "setcookie", "privatekey", "clientsecret",
  "aadhaar", "aadhar", "adhar", "aadhaarno", "aadharno", "adharno", "uidno",
  "pan", "panno", "pancard",
  "bankaccount", "bankaccountno", "accountno", "acctno", "currentbankacc", "previousbankacc", "ifsc",
  "mobileno", "mobile", "phone", "phoneno", "phonenumber", "contactno", "emergencyno",
  "fathermob", "mothermob", "spousemob", "fathercontactno", "mothercontactno", "spousecontactno",
  "email", "corporatemailid", "alternetmail", "personalmail",
  "basicsalary", "netsalary", "grosssalary", "finalpayment", "monthlyctc", "annualctc", "salary",
]);

const ROW_CONTAINER_KEYS = new Set(["rows", "dbrows", "records", "resultrows", "results"]);

/**
 * Redact PII, tokens, secrets, and database credentials from arbitrary strings.
 */
function sanitizeText(input) {
  if (input === null || input === undefined) return "";
  let s = String(input);
  if (!s) return "";

  s = s
    .replace(REGEX_URL_CRED, "$1[REDACTED]$3")
    .replace(REGEX_BEARER, "Bearer [REDACTED_TOKEN]")
    .replace(REGEX_JWT, "[REDACTED_JWT]")
    .replace(REGEX_API_KEY, "[REDACTED_API_KEY]")
    .replace(REGEX_DB_CONN, "$1[REDACTED]")
    .replace(REGEX_AADHAAR, (m) => "XXXX-XXXX-" + m.replace(/\D/g, "").slice(-4))
    .replace(REGEX_PAN, "XXXXXX" + "XXXX")
    .replace(REGEX_PHONE, "[MASKED_PHONE]")
    .replace(REGEX_EMAIL, "[MASKED_EMAIL]")
    .replace(REGEX_BANK_DIGITS, (m) => "XXXXXX" + m.slice(-4));

  return s;
}

/**
 * Redact SQL literals and sensitive predicates before writing SQL to logs.
 */
function redactSqlForLog(sql, maxLen = 400) {
  if (!sql) return "";
  let s = String(sql).replace(/\s+/g, " ").trim();
  // Strip Sequelize "Executing (...): " prefix if present, keep label
  s = s.replace(/^Executing\s+\(([^)]+)\):\s*/i, "[$1] ");
  // Mask SQL single-quoted string literals and N'...' literals
  s = s.replace(/N?'(?:[^']|'')*'/g, "'[REDACTED]'");
  // Mask inline long numeric identifiers (9+ digits)
  s = s.replace(/\b\d{9,18}\b/g, (m) => `XXXX${m.slice(-4)}`);
  s = sanitizeText(s);
  if (s.length > maxLen) {
    return s.slice(0, maxLen) + "... [TRUNCATED]";
  }
  return s;
}

/**
 * Recursively sanitize request bodies, headers, and nested objects before logging.
 */
function sanitizeObject(value, depth = 0) {
  if (depth > 6) return "[TRUNCATED_DEPTH]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();

  if (Array.isArray(value)) {
    if (value.length > 5) {
      return {
        _redactedArray: true,
        count: value.length,
      };
    }
    return value.map((item) => sanitizeObject(item, depth + 1));
  }

  if (typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      const normalizedKey = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
      if (SENSITIVE_KEYS.has(normalizedKey)) {
        out[key] = "[REDACTED]";
        continue;
      }
      if (normalizedKey === "sql" || normalizedKey === "correctsql" || normalizedKey === "generatedsql") {
        out[key] = val ? redactSqlForLog(String(val)) : val;
        continue;
      }
      if (ROW_CONTAINER_KEYS.has(normalizedKey) && Array.isArray(val)) {
        out[key] = { _redactedRows: true, count: val.length };
        continue;
      }
      out[key] = sanitizeObject(val, depth + 1);
    }
    return out;
  }

  return sanitizeText(String(value));
}

/**
 * Sanitize tenant folder identifier to eliminate directory/path traversal risks.
 */
function sanitizeCompCodePath(compCode) {
  const cleaned = String(compCode || "defaultDB")
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "defaultDB";
  }
  return cleaned.slice(0, 50);
}

/**
 * Escape HTML special characters for alert emails.
 */
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Produce a safe HTTP error message for API clients without leaking internals.
 */
function sanitizeClientErrorMessage(err, statusCode = 500) {
  const code = Number(statusCode || err?.statusCode || err?.status || 500);
  if (code >= 500 && code !== 503) {
    return "Internal Server Error";
  }
  const msg = sanitizeText(err?.message || (code >= 500 ? "Service unavailable" : "Request failed"));
  // Never leak raw MSSQL/Sequelize schema internals on non-2xx errors
  if (/Sequelize|TDS|SELECT\s+.*FROM|INSERT\s+INTO|UPDATE\s+|DELETE\s+FROM|Invalid column name|Invalid object name/i.test(msg)) {
    return code === 503 ? "Service temporarily unavailable" : "Bad Request";
  }
  return msg || "Request failed";
}

module.exports = {
  sanitizeText,
  redactSqlForLog,
  sanitizeObject,
  sanitizeCompCodePath,
  escapeHtml,
  sanitizeClientErrorMessage,
};
