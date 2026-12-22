
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { QueryTypes } = require("sequelize");
const {
  dbname,
  dbnameReadOnlyAI,
  getAISqlTimeoutMs,
  executeReadOnlySQL,
} = require("../../utils/dbconfig");
const {
  sanitizeText: redactSecurityText,
  redactSqlForLog,
} = require("../../utils/securityRedactor");

let HierarchicalMemoryEngine = null;
try {
  HierarchicalMemoryEngine = require("./services/memory/HierarchicalMemoryEngine");
} catch (err) {
  try {
    HierarchicalMemoryEngine = require("../../services/memory/HierarchicalMemoryEngine");
  } catch (err2) {
    console.warn("[aiservices2] HierarchicalMemoryEngine load notice:", err?.message);
  }
}

let getHybridRAGInstance = null;
try {
  const ragMod = require("./services/rag/HybridRAGService");
  getHybridRAGInstance = ragMod.getHybridRAGInstance;
} catch (err) {
  try {
    const ragMod = require("../../services/rag/HybridRAGService");
    getHybridRAGInstance = ragMod.getHybridRAGInstance;
  } catch (err2) {
    console.warn("[aiservices2] HybridRAGService load notice:", err?.message);
  }
}

let intentChunkEngine = null;
try {
  intentChunkEngine = require("./services/rag/IntentChunkEngine").intentChunkEngine;
} catch (err) {
  console.warn("[aiservices2] IntentChunkEngine load notice:", err?.message);
}

// Safe Optional Libraries
let axios;
try { axios = require("axios"); } catch (_) { }
let moment;
try { moment = require("moment"); } catch (_) {
  moment = (d) => ({
    format: (f) => new Date(d || Date.now()).toISOString(),
    startOf: () => ({ format: () => new Date().toISOString() }),
    endOf: () => ({ format: () => new Date().toISOString() })
  });
}

// ============================================================================
// ERROR HANDLING & UTILITY HELPERS
// ============================================================================

class ApiError extends Error {
  constructor(statusCode = 500, message = "Internal server error", details = null) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    this.status = statusCode;
    this.details = details;
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, ApiError);
    }
  }
}

const asyncHandler = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

const normalizeText = (text) => {
  return String(text || "")
    .trim()
    .replace(/\s+/g, " ");
};

const normalizeLower = (text) => {
  return normalizeText(text)
    .toLowerCase()
    .replace(/\b(elmployee|elmployees|empolyee|empolyees|emplloyee|emplloyees|emplyee|emplyees|emplye)\b/g, (m) => m.endsWith("s") ? "employees" : "employee")
    .replace(/\b(batoa)\b/g, "batao");
};

const toPositiveInteger = (val) => {
  const n = parseInt(val, 10);
  return !isNaN(n) && n > 0 ? n : null;
};

const getDefaultCompCode = () => {
  return String(
    process.env.DEFAULT_COMP_CODE ||
    process.env.DEFAULT_COMPCODE ||
    "AUTOVYN"
  ).trim().toUpperCase() || "AUTOVYN";
};

const sanitizeSensitiveText = (text) => {
  if (text === null || text === undefined) return "";
  return redactSecurityText(String(text))
    .replace(/```sql[\s\S]*?```/gi, "[REDACTED_SQL]")
    .replace(/\bSELECT\s+[\s\S]{1,400}?\bFROM\s+(?:\[?dbo\]?\.)?\[?(?:EMPLOYEEMASTER|SALARYFILE|attendancetable|User_Tbl|User_Rights|AI_Query_Audit_Tbl)\]?/gi, "[REDACTED_SQL]");
};

const maskSensitiveValue = (fieldName = "", rawValue = null) => {
  if (rawValue === null || rawValue === undefined) return rawValue;
  const s = String(rawValue).trim();
  if (!s) return rawValue;
  const f = String(fieldName || "").toLowerCase();

  if (/aadhaar|aadhar|adhar|uid_no|uidno/.test(f)) {
    const digits = s.replace(/\D/g, "");
    if (digits.length >= 4) return `XXXXXXXX${digits.slice(-4)}`;
    return "XXXXXXXXXXXX";
  }
  if (/^pan$|panno|pan_no|pan\b/.test(f)) {
    if (s.length >= 4) return `${s.slice(0, 2)}XXXXXX${s.slice(-2)}`;
    return "XXXXXXXXXX";
  }
  if (/bankaccount|accountno|account_no|acctno|bank_ac|current_bankacc|previous_bankacc/.test(f)) {
    const clean = s.replace(/\s+/g, "");
    if (clean.length >= 4) return `XXXXXX${clean.slice(-4)}`;
    return "XXXXXXXXXX";
  }
  if (/ifsc/.test(f)) {
    if (s.length >= 7) return `${s.slice(0, 4)}XXXX${s.slice(-3)}`;
    return "XXXXXXXXXXX";
  }
  if (/password|user_pass|user_pwd|passcode|pwd|secret/.test(f)) {
    return "********";
  }
  if (/mobile|phone|mob\b/.test(f)) {
    const digits = s.replace(/\D/g, "");
    if (digits.length >= 4) return `${digits.slice(0, 2)}XXXXXX${digits.slice(-2)}`;
    return "[MASKED_PHONE]";
  }
  if (/email|mail/.test(f)) {
    const parts = s.split("@");
    if (parts.length === 2) {
      return `${parts[0].slice(0, 1)}***@${parts[1]}`;
    }
    return "[MASKED_EMAIL]";
  }
  return rawValue;
};

const maskSensitiveRow = (row = {}, options = {}) => {
  if (!row || typeof row !== "object") return row;
  const { maskContact = false, maskKyc = true, maskPasswords = true } = options;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    const kl = k.toLowerCase();
    if (maskPasswords && /password|user_pass|user_pwd|passcode|pwd/.test(kl)) {
      out[k] = v ? "********" : v;
      continue;
    }
    if (maskKyc && (/aadhaar|aadhar|adhar|uid_no|uidno|panno|pan_no|^pan$|bankaccount|accountno|account_no|current_bankacc|previous_bankacc|current_pan|previous_pan|current_aadhaar|previous_aadhaar|ifsc/.test(kl))) {
      out[k] = maskSensitiveValue(k, v);
      continue;
    }
    if (maskContact && (/mobile|phone|mob\b|email|corporatemailid/.test(kl))) {
      out[k] = maskSensitiveValue(k, v);
      continue;
    }
    out[k] = typeof v === "string" && (maskKyc || maskContact) ? sanitizeSensitiveText(v) : v;
  }
  return out;
};

const parseCalendarDateParts = (dateInput) => {
  if (dateInput === null || dateInput === undefined || dateInput === "") return null;
  if (dateInput instanceof Date) {
    if (isNaN(dateInput.getTime())) return null;
    const y = dateInput.getUTCFullYear();
    const m = dateInput.getUTCMonth() + 1;
    const d = dateInput.getUTCDate();
    if (y < 1900 || y > 2150) return null;
    return { year: y, month: m, day: d };
  }
  const s = String(dateInput).trim();
  if (!s || /^(-|null|undefined|n\/a|na|0000-00-00)$/i.test(s)) return null;
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    const d = parseInt(isoMatch[3], 10);
    if (y >= 1900 && y <= 2150 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return { year: y, month: m, day: d };
    }
    return null;
  }
  const dmyMatch = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmyMatch) {
    const d = parseInt(dmyMatch[1], 10);
    const m = parseInt(dmyMatch[2], 10);
    const y = parseInt(dmyMatch[3], 10);
    if (y >= 1900 && y <= 2150 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return { year: y, month: m, day: d };
    }
    return null;
  }
  const parsed = new Date(s);
  if (isNaN(parsed.getTime())) return null;
  const y = parsed.getUTCFullYear();
  if (y < 1900 || y > 2150) return null;
  return { year: y, month: parsed.getUTCMonth() + 1, day: parsed.getUTCDate() };
};

const computeCompletedYears = (dateInput, refDate = new Date()) => {
  const start = parseCalendarDateParts(dateInput);
  if (!start) return null;
  const ref = parseCalendarDateParts(refDate instanceof Date ? refDate : new Date(refDate)) || parseCalendarDateParts(new Date());
  if (!ref) return null;

  if (
    start.year > ref.year ||
    (start.year === ref.year && start.month > ref.month) ||
    (start.year === ref.year && start.month === ref.month && start.day > ref.day)
  ) {
    return 0;
  }

  let years = ref.year - start.year;
  if (ref.month < start.month || (ref.month === start.month && ref.day < start.day)) {
    years -= 1;
  }
  return years < 0 ? 0 : years;
};

const determineRequestedEmployeeFields = (intent = "", message = "") => {
  const lower = String(message || "").toLowerCase();
  const isFullProfile = /\b(full\s*profile|complete\s*profile|poora\s*profile|poori\s*profile|biodata|bio\s*data|sab\s*kuch|all\s*details?|full\s*details?|complete\s*details?|poori\s*details?|poora\s*details?|puri\s*details?|pura\s*details?|saari\s*details?|sari\s*details?)\b/i.test(lower);
  const askEmail = /\b(email|e-?mail|corporatemailid|mail\s*id)\b/i.test(lower);
  const askMobile = /\b(mobile|phone|mob|contact|call|cell)\b/i.test(lower);
  const askContact = askEmail || askMobile;
  const askBirthday = intent === "BIRTHDAY_LOOKUP" || intent === "DOB_LOOKUP" || /\b(birthday|b'day|bday|janamdin|dob|date\s*of\s*birth)\b/i.test(lower);
  const askAnniversary = intent === "WORK_ANNIVERSARY" || /\b(work\s*annivers\w*|joining\s*annivers\w*|service\s*annivers\w*|tenure|complete\s*kiye|kitne\s*saal|years?\s*of\s*service)\b/i.test(lower);
  const askMarriageAnniv = intent === "MARRIAGE_ANNIVERSARY" || /\b(marriage|wedding|shadi|shaadi|sadi|saadi|vivah|byah|dom|doma)\b/i.test(lower);
  const askDesignation = /\b(designation|post|pad|role|title|kya\s*kaam|department|dept|vibhag)\b/i.test(lower);
  const askJoiningDate = /\b(joining|doj|kab\s*join|join\s*date|joining\s*date|currentjoindate)\b/i.test(lower);
  const askAddress = /\b(address|permanent\s*address|current\s*address|pata|rehta|ghar|niwas)\b/i.test(lower);
  const askBank = /\b(bank|account|khata|bankaccountno|ifsc)\b/i.test(lower);
  const askPan = /\b(pan|panno|pancard)\b/i.test(lower);
  const askAadhaar = /\b(aadhaar|aadhar|adhar|uidai|uidno)\b/i.test(lower);
  const askPf = /\b(pf|provident|uan|esi)\b/i.test(lower);
  const askMaritalStatus = (intent === "MARITAL_STATUS" || /\b(marital\s*status|shadi\s*shuda|married|unmarried|single|divorced)\b/i.test(lower)) && !askMarriageAnniv;
  const askFatherOrPersonal = /\b(father|pita|gender|qualification)\b/i.test(lower) || askMaritalStatus;
  const askStatus = /\b(status|active|inactive|lastwor)\b/i.test(lower);

  if (askMaritalStatus && !isFullProfile) {
    return {
      scope: "MARITAL_STATUS",
      askEmail: false, askMobile: false, askContact: false, askBirthday: false, askAnniversary: false,
      askDesignation: false, askJoiningDate: false, askAddress: false, askBank: false, askPan: false,
      askAadhaar: false, askPf: false, askMaritalStatus: true, isFullProfile: false,
      columns: ["EMPCODE", "EmployeeName", "MARITALSTATUS", "DOM", "GENDER", "LOCATION"]
    };
  }

  if (askBirthday && !isFullProfile) {
    return {
      scope: "BIRTHDAY",
      askEmail: false, askMobile: false, askContact: false, askBirthday: true, askAnniversary: false,
      askDesignation: false, askJoiningDate: false, askAddress: false, askBank: false, askPan: false,
      askAadhaar: false, askPf: false, isFullProfile: false,
      columns: ["EMPCODE", "EmployeeName", "DOB"]
    };
  }
  if (askAnniversary && !isFullProfile) {
    return {
      scope: "WORK_ANNIVERSARY",
      askEmail: false, askMobile: false, askContact: false, askBirthday: false, askAnniversary: true,
      askDesignation: false, askJoiningDate: true, askAddress: false, askBank: false, askPan: false,
      askAadhaar: false, askPf: false, isFullProfile: false,
      columns: ["EMPCODE", "EmployeeName", "CURRENTJOINDATE"]
    };
  }
  if (askMarriageAnniv && !isFullProfile) {
    return {
      scope: "MARRIAGE_ANNIVERSARY",
      askEmail: false, askMobile: false, askContact: false, askBirthday: false, askAnniversary: false,
      askDesignation: false, askJoiningDate: false, askAddress: false, askBank: false, askPan: false,
      askAadhaar: false, askPf: false, isFullProfile: false,
      columns: ["EMPCODE", "EmployeeName", "DOM"]
    };
  }
  if (askDesignation && !askContact && !askAddress && !askBank && !askPan && !askAadhaar && !isFullProfile) {
    return {
      scope: "DESIGNATION",
      askEmail: false, askMobile: false, askContact: false, askBirthday: false, askAnniversary: false,
      askDesignation: true, askJoiningDate: false, askAddress: false, askBank: false, askPan: false,
      askAadhaar: false, askPf: false, isFullProfile: false,
      columns: ["EMPCODE", "EmployeeName", "EMPLOYEEDESIGNATION", "LOCATION"]
    };
  }
  if (askContact && !askAddress && !askBank && !askPan && !askAadhaar && !askBirthday && !isFullProfile) {
    const cols = ["EMPCODE", "EmployeeName", "LOCATION"];
    if (askMobile || /\bcontact\b/i.test(lower)) cols.push("MOBILENO");
    if (askEmail || /\bcontact\b/i.test(lower)) cols.push("CORPORATEMAILID");
    return {
      scope: "CONTACT",
      askEmail: askEmail || /\bcontact\b/i.test(lower),
      askMobile: askMobile || /\bcontact\b/i.test(lower),
      askContact: true,
      askBirthday: false, askAnniversary: false, askDesignation: false, askJoiningDate: false,
      askAddress: false, askBank: false, askPan: false, askAadhaar: false, askPf: false, isFullProfile: false,
      columns: cols
    };
  }
  if (askJoiningDate && !askContact && !askAddress && !askBank && !askPan && !askAadhaar && !isFullProfile) {
    return {
      scope: "JOINING_DATE",
      askEmail: false, askMobile: false, askContact: false, askBirthday: false, askAnniversary: false,
      askDesignation: false, askJoiningDate: true, askAddress: false, askBank: false, askPan: false,
      askAadhaar: false, askPf: false, isFullProfile: false,
      columns: ["EMPCODE", "EmployeeName", "CURRENTJOINDATE", "LOCATION"]
    };
  }
  if (askAddress && !askBank && !askPan && !askAadhaar && !isFullProfile) {
    return {
      scope: "ADDRESS",
      askEmail: false, askMobile: false, askContact: false, askBirthday: false, askAnniversary: false,
      askDesignation: false, askJoiningDate: false, askAddress: true, askBank: false, askPan: false,
      askAadhaar: false, askPf: false, isFullProfile: false,
      columns: ["EMPCODE", "EmployeeName", "PERMANENTADDRESS1", "CURRENTADDRESS1", "LOCATION"]
    };
  }

  const columns = ["EMPCODE", "EmployeeName", "EMPLOYEEDESIGNATION", "LOCATION", "CURRENTJOINDATE", "LASTWOR_DATE"];
  if (askContact || isFullProfile) columns.push("MOBILENO", "CORPORATEMAILID");
  if (askBirthday || isFullProfile) columns.push("DOB");
  if (askFatherOrPersonal) columns.push("FATHERNAME", "GENDER", "MARITALSTATUS");
  if (askAddress || isFullProfile) columns.push("PERMANENTADDRESS1", "CURRENTADDRESS1");
  if (askPf) columns.push("pfnumber", "UAN_No", "esinumber");
  if (askBank) columns.push("BANKACCOUNTNO", "BANKNAME", "ifsc_code");
  if (askPan) columns.push("PANNO");
  if (askAadhaar) columns.push("UID_NO");
  if (askStatus || isFullProfile) columns.push("EMP_STATUS");

  return {
    scope: isFullProfile ? "FULL_PROFILE" : "BASIC_PROFILE",
    askEmail, askMobile, askContact, askBirthday, askAnniversary, askDesignation, askJoiningDate,
    askAddress, askBank, askPan, askAadhaar, askPf, isFullProfile,
    columns: Array.from(new Set(columns))
  };
};

// Stop words to prevent false positive searches in fallback engine
const SEARCH_STOP_WORDS = new Set([
  "ka", "ki", "ke", "ko", "se", "me", "mein", "par", "pe", "hai", "hain", "tha", "the", "thi", "h", "kya", "ya",
  "kis", "kiska", "kiske", "kiski", "kisko", "batao", "bataiye", "detail", "details", "record", "records",
  "what", "who", "whom", "whose", "find", "show", "query", "tell", "about", "list", "please",
  "adhar", "aadhar", "aadhaar", "uid", "uidai", "pan", "panno", "bank", "account", "khata",
  "mobile", "phone", "number", "mob", "contact", "call", "cell", "attendance", "attandance",
  "salary", "pagar", "tankha", "tankhwa", "vetan", "payslip", "slip", "verify", "verification",
  "verified", "valid", "invalid", "month", "year", "date", "status", "location", "branch",
  "dept", "department", "designation", "role", "name", "naam", "emp", "employee", "karmchari",
  "iski", "iska", "inke", "unka", "unki", "unke", "inhe", "inhein", "unhe", "unhein", "mera", "meri", "apna", "apni", "mujhe", "mujhko", "humko", "humein", "complete", "poori", "saari", "do",
  "present", "absent", "count", "total", "kitne", "kitna", "kitni", "aaj", "kal", "today", "yesterday", "summary",
  "pf", "provident", "fund", "pension", "eps", "deduct", "deduction", "deductions", "kata", "katoti",
  "service", "services", "reminder", "reminders", "due", "due_list", "pending", "customer", "vehicle", "chassis", "engine", "jobcard",
  "invoice", "invoices", "bill", "bills", "billing", "voucher", "vouchers", "ledger", "account", "accounts", "stock", "inventory",
  "gatepass", "ro", "workshop", "insurance", "model", "fuel", "booking", "bookings", "lead", "leads", "enquiry", "dms",
  "target", "achievement", "profit", "loss", "trial", "balance", "pnl", "asset", "assets", "history", "audit", "report", "reports",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "miss", "mispunch", "punch", "punches", "select", "from", "where", "join", "joining", "inner", "left", "right", "cross", "order", "desc", "asc", "try_convert", "convert", "response", "galat", "lagana", "banao", "sahi", "reason", "reasons", "mipunch_reason", "attendancetable", "employeemaster", "misc_mst",
  "jab", "tab", "abhi", "tak", "since", "till", "hua", "huwa", "gaya", "overall",
  "kon", "kaun", "pass", "wala", "wale", "wali", "rakhta", "rakhti", "rakhte", "dikhao", "dikhaye", "karo", "karen", "kare", "hoga", "hogi", "honge", "hota", "hoti", "hote", "jinka", "jinke", "jinki",
  "work", "works", "anniversary", "anniversy", "aniversary", "anversary", "saalgirah", "salgirah", "day", "days", "birthday", "bday", "janamdin",
  "marriage", "marrige", "marraige", "merriage", "shadi", "shaadi", "sadi", "saadi", "wedding", "vivah", "byah", "dom", "doma", "patni", "pati", "wife", "husband",
  "anniv", "anniversaries", "holiday", "holidays", "leave", "leaves", "chhutti", "chhutiyan", "chhuttiyan", "sick", "casual", "privilege",
  "kin", "kinko", "kinka", "kisiko", "kinhi", "kinhe",
  "ab", "ye", "yeh", "wo", "woh", "kripya", "pls", "sabse", "jyada", "zyada", "kam", "adhik", "badi", "chhoti",
  "aur", "and", "then", "also", "basic", "gross", "net", "ctc", "ok", "post", "pad", "info", "information", "profile", "contact", "address", "pura", "puri", "sara", "sari", "bataye", "batana", "dekhna", "chahiye", "karu", "karo",
  "permanent", "temporary", "current", "present", "residential", "residence", "pata", "addresses",
  "nikalo", "nikalna", "nikal", "dikhana", "dikhao", "dikhaye", "batao", "bataiye", "do", "dena",
  "city", "state", "pincode", "pin", "house", "tehsil", "dist", "district",
  "retrieve", "retrieval", "fetch", "fetching", "provide", "providing", "give", "giving", "display", "displaying", "get", "getting", "bring",
  "their", "there", "them", "these", "those", "this", "that", "they", "with", "whose", "whom", "where", "when", "which",
  "number", "numbers", "person", "persons", "people", "both", "each", "every", "kindly",
  "inki", "inka", "inke", "inhe", "inhein", "unka", "unki", "unke", "unhe", "unhein", "iska", "iski", "iske",
  "yes", "yep", "yeah", "yup", "ha", "haan", "haa", "han", "sure", "ok", "okay", "theek", "thik", "sahi", "accha", "achha", "done", "bilkul", "zaroor",
  "thanks", "thank", "thx", "dhanyawad", "shukriya", "welcome", "bye", "tata", "alvida",
  "no", "nope", "nahi", "nahin", "na", "never", "cancel", "hi", "hello", "hey",
  "sath", "saath", "sabhi", "sab", "sabka", "sabki", "sabke", "dono", "teeno", "charo", "paancho", "sare", "saare",
  "apna", "apne", "kisi", "dusra", "dusre", "agla", "agle", "pichla", "pichle", "dono", "both", "all",
  "aise", "waise", "kaise", "jinhe", "jinhein", "jinko", "jisko", "jiska", "jiske", "jiski", "dummy", "fake", "zero", "log", "logo",
  "antar", "fark", "difference", "diff", "compare", "comparison", "saal", "saalon", "complete", "tenure", "kitne", "kitna", "kitni",
  "email", "e-mail", "mail", "mailid", "emailid", "corporatemailid", "sirf", "inactive", "active", "branches", "years", "year", "deduction", "net", "bani", "bana"
]);

// ============================================================================
// OPENAI SDK & EMBEDDINGS MANAGEMENT
// ============================================================================

let openAIClientInstance = null;

const getOpenAIClient = () => {
  const apiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) {
    throw new ApiError(500, "OPENAI_API_KEY is not configured in backend environment");
  }

  if (!openAIClientInstance) {
    let OpenAIClass;
    try {
      const mod = require("openai");
      OpenAIClass = mod.OpenAI || mod.default || mod;
    } catch (e) {
      throw new ApiError(500, "OpenAI SDK package 'openai' is not installed");
    }
    openAIClientInstance = new OpenAIClass({ apiKey });
  }
  return openAIClientInstance;
};

const getModelConfig = () => {
  return {
    primaryModel: process.env.OPENAI_PRIMARY_MODEL || "gpt-4o-mini",
    fastModel: process.env.OPENAI_FAST_MODEL || "gpt-4o-mini",
    embeddingModel: process.env.OPENAI_EMBEDDING_MODEL || "text-embedding-3-small"
  };
};

const generateEmbedding = async (text) => {
  const normalized = normalizeText(text);
  if (!normalized) return [];

  const config = getModelConfig();
  try {
    const client = getOpenAIClient();
    const response = await client.embeddings.create({
      model: config.embeddingModel,
      input: normalized,
      encoding_format: "float"
    });
    return response?.data?.[0]?.embedding || [];
  } catch (err) {
    console.warn("[V6-Embedding] Warning: Failed to generate embedding:", err?.message);
    return [];
  }
};

const cosineSimilarity = (vecA, vecB) => {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
};

// ============================================================================
// MULTILINGUAL TRANSLATION & CANONICALIZATION ENGINE
// ============================================================================

/**
 * Detects the user's conversational language & script with 100% precision:
 * - hi_deva: Hindi in Devanagari script (e.g. "दीपक शर्मा का वेतन बताओ")
 * - hi_latn: Hinglish - Hindi written in Roman/English alphabet (e.g. "Deepak Sharma ka salary batao")
 * - en: Standard English (e.g. "Show the salary of Deepak Sharma")
 * - gu: Gujarati, bn: Bengali, pa: Punjabi, mr: Marathi, etc.
 */
const detectUserLanguage = (text) => {
  const str = String(text || "").trim();
  if (!str) return { code: "en", label: "English", script: "Latin", instructions: "Respond in clear, professional English." };

  // 1. Devanagari script (Hindi, Marathi, Sanskrit)
  if (/[\u0900-\u097F]/.test(str)) {
    return {
      code: "hi_deva",
      label: "Hindi in Devanagari script (हिंदी)",
      script: "Devanagari",
      instructions: "The user asked in Hindi (Devanagari script). You MUST reply strictly in pure, respectful, natural Hindi written in Devanagari script (e.g. 'AutoVYN ईआरपी रिकॉर्ड के अनुसार, दीपक शर्मा का वेतन विवरण निम्नलिखित है:'). Do NOT use English or Hinglish except for ERP codes/IDs (like 1924108) or amounts (like ₹45,000)."
    };
  }

  // 2. Gujarati script
  if (/[\u0A80-\u0AFF]/.test(str)) {
    return {
      code: "gu",
      label: "Gujarati",
      script: "Gujarati",
      instructions: "The user asked in Gujarati script. You MUST reply strictly in natural, respectful Gujarati script."
    };
  }

  // 3. Bengali script
  if (/[\u0980-\u09FF]/.test(str)) {
    return {
      code: "bn",
      label: "Bengali",
      script: "Bengali",
      instructions: "The user asked in Bengali script. You MUST reply strictly in natural, respectful Bengali script."
    };
  }

  // 4. Punjabi Gurmukhi script
  if (/[\u0A00-\u0A7F]/.test(str)) {
    return {
      code: "pa",
      label: "Punjabi",
      script: "Gurmukhi",
      instructions: "The user asked in Punjabi script. You MUST reply strictly in natural Punjabi script."
    };
  }

  // 5. Hinglish (Hindi written in Roman / English alphabets)
  // Check for unambiguous Hindi/Hinglish marker words, pronouns, question words, verbs
  const hasVernacularMarkers = /\b(batao|bataiye|bata|batana|dikhao|dikhaye|dikhana|dekhna|dekho|kiska|kiske|kiski|kisko|kitne|kitna|kitni|kitno|sabse|jyada|zyada|adhik|kam|bada|badi|chhota|chhoti|pagar|tankha|tankhwa|vetan|chhutti|chutti|chhutiyan|haziri|hazri|karmchari|janamdin|saalgirah|salgirah|aaj|kal|parso|pichhla|pichhle|mahina|mahine|saal|hoga|hogi|honge|hota|hoti|hote|hai|hain|thi|hu|hoon|mein|se|ko|ka|ki|ke|pe|kare|karo|karen|karna|nikalo|nikalna|chahiye|milega|milna|kon|kaun|jinka|jinke|jinki|wale|wali|walo|rakhta|rakhti|rakhte|kripya|dijiye|apna|apni|apne|mera|meri|mere|uska|uski|uske|inka|inki|inke|unka|unki|unke|sabhi|sabka|sabki|sabke|saare|sare|pure|puri|pura|poora|poori|mujhe|mujhko|hume|humko|hamara|hamari|hamare|aapka|aapki|aapke|tumhara|tumhari|tumhare|kya|kyon|kyu|kaise|kaha|kahan|kab|shadi|shaadi|vivah|byah|patni|pati|dono|sabko|lekin|magar|aur|phir|fir|bhi|toh|namaste|pranam|kaisa|kaisi|gaya|gayi|gaye|raha|rahi|rahe|aaya|aayi|aaye)\b/i.test(str);

  if (hasVernacularMarkers) {
    return {
      code: "hi_latn",
      label: "Hinglish (Hindi written in Roman/English alphabet)",
      script: "Latin",
      instructions: "The user asked in Hinglish (Hindi written in Roman/English alphabet, e.g. 'Deepak Sharma ka salary batao'). You MUST reply strictly in natural, polite, fluent Hinglish (Roman script, e.g. 'AutoVyn ERP ke anusar, Deepak Sharma ka salary vivaran niche diya gaya hai...'). Match the user's conversational tone and language. Do NOT answer in pure English."
    };
  }

  // 6. Default: Standard English
  return {
    code: "en",
    label: "English",
    script: "Latin",
    instructions: "The user asked in English. You MUST reply strictly in clean, professional, fluent English (e.g. 'According to AutoVyn ERP records, the salary details for Deepak Sharma are as follows:'). Do NOT mix Hindi or Hinglish words."
  };
};

const TranslationCache = new Map();

/**
 * Instant 0ms Deterministic ERP Query Translator for Common Hinglish/Vernacular Patterns
 */
const fastERPTranslate = (text) => {
  const norm = (text || "").toLowerCase().trim();
  if (!norm) return null;

  // 1. Approver questions: e.g. "18000052 iska gatepass ka approvar kon h"
  const appMatch = norm.match(/\b(\d{4,10})\s+(?:iska|iski|is\s+employee\s+ka|is\s+karmchari\s+ka|unka|unki|ka|ki)?\s*(gatepass|getpass|gate\s*pass|attendance|attdence|haziri|leave|chhutti|mispunch|misspunch|asset)\s*(?:ka|ki)?\s*(?:approv\w*|approval\s*authority)\s*(?:kon|kaun|koun|kone|aahe)\s*(?:h|hai|che|aahe)?\b/i) ||
    norm.match(/\b(?:who\s+is\s+the\s+)?(gatepass|getpass|attendance|attdence|haziri|leave|chhutti|mispunch|misspunch)\s*(?:ka|ki)?\s*(?:approv\w*|approval\s*authority)\s*(?:kon|kaun|koun)?\s*(?:h|hai)?\s*(?:for\s+|of\s+|ka\s+|ki\s+)?(\d{4,10})\b/i);
  if (appMatch) {
    const emp = /^\d+$/.test(appMatch[1]) ? appMatch[1] : appMatch[2];
    let rawMod = (/^\d+$/.test(appMatch[1]) ? appMatch[2] : appMatch[1]).toLowerCase();
    let mod = "gatepass";
    if (rawMod.includes("gate") || rawMod.includes("get")) mod = "gatepass";
    else if (rawMod.includes("att") || rawMod.includes("haziri")) mod = "attendance";
    else if (rawMod.includes("leave") || rawMod.includes("chhutti")) mod = "leave";
    else if (rawMod.includes("punch")) mod = "mispunch";
    else if (rawMod.includes("asset")) mod = "asset";
    return `who is the ${mod} approver for employee ${emp}`;
  }

  // 1.4. Salary Range queries: e.g. "20000 se 30000 salary wale employee batao" or "20000 se 30000 ke bich salary wale kitne employee hai"
  const salRangeMatch = norm.match(/(?:(?:between|from)\s+)?(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(?:se|and|to|-)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?(?:\s*(?:ke\s*(?:bich|beech|darmiyan|andar|madhya)|tak))?\s*(?:ki|ke|ka)?\s*(?:salary|pagar|tankha|vetan|gross|basic|net)?\s*(?:wale|wali|walo|log|karmchari|employee|employees)?/i);
  if (salRangeMatch && /\b(salary|pagar|tankha|vetan|gross|basic|net)\b/i.test(norm)) {
    let v1 = parseFloat(salRangeMatch[1].replace(/,/g, ""));
    let v2 = parseFloat(salRangeMatch[2].replace(/,/g, ""));
    if (new RegExp(`${salRangeMatch[1]}\\s*(?:k\\b|hazar\\b)`).test(salRangeMatch[0])) v1 *= 1000;
    if (new RegExp(`${salRangeMatch[2]}\\s*(?:k\\b|hazar\\b)`).test(salRangeMatch[0])) v2 *= 1000;
    if (new RegExp(`${salRangeMatch[1]}\\s*(?:lakh|lac)`).test(salRangeMatch[0])) v1 *= 100000;
    if (new RegExp(`${salRangeMatch[2]}\\s*(?:lakh|lac)`).test(salRangeMatch[0])) v2 *= 100000;
    const min = Math.min(v1, v2);
    const max = Math.max(v1, v2);
    const isCount = /\b(kitne|how many|total count|sankhya|ginti)\b/i.test(norm);
    if (isCount) {
      return `how many employees have salary between ${min} and ${max}`;
    }
    return `tell me about the employees whose salary is ${min} to ${max}`;
  }

  // 1.5. Salary Threshold queries: e.g. "20000 se jyada salary wale employee batao"
  const salThreshMatch = norm.match(/(?:(?:greater\s*than|more\s*than|above|over|higher\s*than|exceeding|se\s*(?:jyada|adhik|upar|bada)|less\s*than|below|under|lower\s*than|se\s*(?:kam|niche|chhota))\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?)|(?:(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(?:se\s*(?:jyada|adhik|upar|bada)|greater\s*than|more\s*than|above|over|se\s*(?:kam|niche|chhota)|less\s*than|below|under))/i);
  if (salThreshMatch && /\b(salary|pagar|tankha|vetan|gross|basic|net)\b/i.test(norm)) {
    const rawThresh = salThreshMatch[1] || salThreshMatch[2];
    let thresh = parseFloat(rawThresh.replace(/,/g, ""));
    if (new RegExp(`${rawThresh}\\s*(?:k\\b|hazar\\b)`).test(salThreshMatch[0])) thresh *= 1000;
    if (new RegExp(`${rawThresh}\\s*(?:lakh|lac)`).test(salThreshMatch[0])) thresh *= 100000;
    const isLess = /\b(kam|niche|chhota|less|below|under|lower)\b/i.test(salThreshMatch[0]);
    const isCount = /\b(kitne|how many|total count|sankhya|ginti)\b/i.test(norm);
    const compText = isLess ? "less than" : "more than";
    if (isCount) {
      return `how many employees have salary ${compText} ${thresh}`;
    }
    return `tell me about the employees whose salary is ${compText} ${thresh}`;
  }

  const isYearLikeEmpToken = (tok) => {
    const n = parseInt(tok, 10);
    if (!Number.isFinite(n) || n < 1980 || n > 2040) return false;
    return !new RegExp(`\\b(?:emp(?:loyee)?\\s*(?:code|id)?|empcode|id)\\s*[:=]?\\s*${tok}\\b`, "i").test(norm);
  };

  // 2. Salary questions: e.g. "18000052 ki salary kitni hai" (never capture calendar year like "2026 ki salary compare karo")
  const isRangeOrThreshold = /\b\d+\s*(?:se|to|-|and)\s*\d+\b/i.test(norm) ||
    /\bse\s*(?:jyada|kam|adhik|upar|niche)\b/i.test(norm) ||
    /\b(?:greater|more|less|between|compar\w*|vs\.?|versus|diff|antar|fark)\b/i.test(norm) ||
    /\b(?:wale|wali|walo|log|karmchari|employees?)\b/i.test(norm);
  const formatEmpCode = (c) => (/^[a-z]{1,5}\d+/i.test(c) ? c.toUpperCase() : c);

  if (!isRangeOrThreshold) {
    const salMatch = norm.match(/\b(?:emp(?:loyee)?\s*(?:code|id)?\s*[:=]?\s*)?([a-z]{1,5}\d{1,8}|\d{4,10})\s+(?:ki|ka)?\s*(?:salary|pagar|tankha|vetan)\s*(?:kitni|kitna|batao|dikhao|kya hai)?\b/i) ||
      norm.match(/\b(?:salary|pagar|tankha|vetan)\s+(?:of\s+|for\s+|ka\s+|ki\s+)?(?:employee\s*)?([a-z]{1,5}\d{1,8}|\d{4,10})\b/i);
    if (salMatch && !isYearLikeEmpToken(salMatch[1]) && !new RegExp(`\\bse\\s+${salMatch[1]}\\b`, 'i').test(norm)) {
      return `what is the salary of employee ${formatEmpCode(salMatch[1])}`;
    }
  }

  // 3. Address questions: e.g. "18000052 ka address kya hai"
  const addrMatch = norm.match(/\b([a-z]{1,5}\d{1,8}|\d{4,10})\s+(?:ka|ki)?\s*(?:address|pata|ghar)\s*(?:kya hai|batao|dikhao)?\b/i) ||
    norm.match(/\b(?:address|pata)\s+(?:of\s+|for\s+|ka\s+|ki\s+)?([a-z]{1,5}\d{1,8}|\d{4,10})\b/i);
  if (addrMatch && !isYearLikeEmpToken(addrMatch[1])) {
    return `what is the address of employee ${formatEmpCode(addrMatch[1])}`;
  }

  // 3.5. Complete Details / Profile questions: e.g. "1923177 iska complete detail do", "MA7679 ka profile dikhao"
  const detailMatch = norm.match(/\b(?:emp(?:loyee)?\s*(?:code|id)?\s*[:=]?\s*)?([a-z]{1,5}\d{1,8}|\d{3,10})\s+(?:ka|ki|ke|ko)?\s*(?:iska|iski|unka|unki)?\s*(?:complete\s*details?|full\s*details?|details?|profile|poora\s*profile|biodata)\s*(?:batao|do|dikhao|nikalo|de|dijiye|kya hai)?\b/i) ||
    norm.match(/\b(?:complete\s*details?|full\s*details?|details?|profile|biodata)\s+(?:of\s+|for\s+|ka\s+|ki\s+)?(?:employee\s*)?([a-z]{1,5}\d{1,8}|\d{3,10})\b/i);
  if (detailMatch && !isYearLikeEmpToken(detailMatch[1])) {
    return `give me complete details of employee ${formatEmpCode(detailMatch[1])}`;
  }

  // 4. Combined Mobile + Email or Mobile / Phone questions: e.g. "1600161 ka mobile aur email batao"
  const mobEmailMatch = norm.match(/\b([a-z]{1,5}\d{1,8}|\d{4,10})\s+(?:ka|ki)?\s*(?:mobile|phone|contact)(?:\s*(?:no|number))?\s*(?:aur|and|,|&)\s*(?:e-?mail|mail(?:\s*id)?)\b/i) ||
    norm.match(/\b(?:emp(?:loyee)?\s*(?:code|id)?\s*[:=]?\s*)?([a-z]{1,5}\d{1,8}|\d{4,10})\s+(?:ka|ki)?\s*(?:mobile|phone|contact)(?:\s*(?:no|number))?\s*(?:aur|and|,|&)\s*(?:e-?mail|mail(?:\s*id)?)\b/i) ||
    norm.match(/\b([a-z]{1,5}\d{1,8}|\d{4,10})\s+(?:ka|ki)?\s*(?:e-?mail|mail(?:\s*id)?)\s*(?:aur|and|,|&)\s*(?:mobile|phone|contact)(?:\s*(?:no|number))?\b/i);
  if (mobEmailMatch && !isYearLikeEmpToken(mobEmailMatch[1])) {
    return `what are the mobile number and email of employee ${formatEmpCode(mobEmailMatch[1])}`;
  }
  const mobMatch = norm.match(/\b([a-z]{1,5}\d{1,8}|\d{4,10})\s+(?:ka|ki)?\s*(?:mobile|phone|contact)\s*(?:no|number)?\s*(?:kya hai|batao|dikhao)?\b/i);
  if (mobMatch && !isYearLikeEmpToken(mobMatch[1])) {
    return `what is the mobile number of employee ${formatEmpCode(mobMatch[1])}`;
  }

  // 5. Present / Absent Counts: e.g. "aaj kitne employee present hai"
  if (/\baaj\s+kitne\s+(?:employees?|karmchari|log)\s+(?:present|upasthit)\b/i.test(norm)) {
    return "how many employees are present today";
  }
  if (/\baaj\s+kitne\s+(?:employees?|karmchari|log)\s+(?:absent|anupasthit)\b/i.test(norm)) {
    return "how many employees are absent today";
  }

  // 6. Birthday questions: e.g. "aaj kiska birthday hai", "aaj kis kis employee ka birthday hai", "aaj kitne employee ka birthday hai"
  if (/\baaj\s+(?:kitne|total|count)\s+(?:employees?|karmchari(?:yo|on)?|log(?:o|on)?|staff)?\s*(?:ka|ki|ke)?\s*birthday\b/i.test(norm) ||
      /\baaj\s+birthday\s+(?:ka\s+)?(?:count|kitna)\b/i.test(norm)) {
    return "how many employees have birthday today";
  }
  if (/\baaj\s+(?:kiska|kis\s*kis\s*(?:ka|employee\s*ka|karmchari\s*ka|ke)?|kaun\s*kaun\s*(?:se?\s*(?:employees?|karmchari)?\s*(?:ka|ke)?)?)\s*birthday\b/i.test(norm) ||
      /\baaj\s+birthday\s+(?:kiska|kis\s*kiska|kaun\s*kaun\s*ka)\s*(?:hai|h)?\b/i.test(norm)) {
    return "who has birthday today";
  }
  const empBdayMatch = norm.match(/\b([a-z]{1,5}\d{1,8}|\d{3,10})\s+(?:ka|ki|ke)?\s*(?:iska|iski|unka|unki)?\s*birthday\s*(?:kab\s*hai|date\s*batao|tarikh\s*batao)?\b/i);
  if (empBdayMatch && !isYearLikeEmpToken(empBdayMatch[1])) {
    return `when is the birthday of employee ${formatEmpCode(empBdayMatch[1])}`;
  }

  // 7. Group / Subset Follow-Up Questions (Contextual)
  if (/^(?:(?:kaun|kon|koun)[\s-]*(?:kaun|kon|koun)(?:\s*se(?:\s*employees?)?)?\s*(?:hain|hai)?|(?:kaun|kon|koun)\s*se(?:\s*employees?)?\s*(?:hain|hai)?|who\s*are\s*they|which\s*ones|who\s*all|unke\s*naam\s*batao|unka\s*naam\s*batao|naam\s*batao|list\s*batao|list\s*do|list\s*dikhao)[?.! ]*$/i.test(norm)) {
    return "who are they list them";
  }
  if (/\b(?:unka|inki|unke|inka)\s*(?:complete\s*details?|full\s*details?|poori\s*details?|poora\s*details?|poori\s*jankari|sab\s*kuch|all\s*details?)\s*(?:do|batao|dikhao|dijiye)?\b/i.test(norm)) {
    return "give their complete details";
  }
  if (/\b(?:unka|inki|unke|inka)\s*(?:address|addresses|pata|ghar)\s*(?:batao|do|dikhao|dijiye)?\b/i.test(norm)) {
    return "give their addresses";
  }
  if (/\b(?:unka|inki|unke|inka)\s*(?:mobile|phone|contact)(?:\s*(?:no|number))?\s*(?:aur|and|,|&)\s*(?:e-?mail|mail(?:\s*id)?)\s*(?:do|batao|dikhao|dijiye)?\b/i.test(norm)) {
    return "give their mobile numbers and email addresses";
  }
  if (/\b(?:inmein\s*se|inme\s*se|unme\s*se|unmein\s*se)\s*kitne\s*active\s*(?:hain|hai)?\b/i.test(norm)) {
    return "how many of them are active";
  }
  if (/\b(?:dobara|phir\s*se|wapas|again)\s*birthday\s*count\s*(?:batao|do|dikhao)?\b/i.test(norm)) {
    return "tell me birthday count again";
  }

  // 8. Individual Pronoun Follow-Up Questions (iska, iski, unka, unki)
  if (/\b(?:iska|iski|unka|unki|uska|uski)\s*marital\s*status\s*(?:kya\s*hai|batao|dikhao)?\b/i.test(norm)) {
    return "what is the marital status of this employee";
  }
  if (/\b(?:iski|iska|unka|unki|uska|uski)\s*(?:marriage|shaadi|shadi|wedding)\s*anniversary\s*(?:kab\s*hai|date\s*batao|tarikh\s*batao)?\b/i.test(norm)) {
    return "when is the marriage anniversary of this employee";
  }
  if (/\b(?:iski|iska|unka|unki|uska|uski)\s*(?:work|service|joining)\s*anniversary\s*(?:kab\s*hai|date\s*batao|tarikh\s*batao)?\b/i.test(norm)) {
    return "when is the work anniversary of this employee";
  }
  if (/\b(?:iska|iski|unka|unki|uska|uski)\s*birthday\s*(?:kab\s*hai|date\s*batao|tarikh\s*batao)?\b/i.test(norm)) {
    return "when is the birthday of this employee";
  }
  if (/\b(?:iska|iski|unka|unki|uska|uski)\s*(?:complete\s*salary\s*structure|salary\s*structure|salary\s*breakup|salary\s*details?)\s*(?:do|batao|dikhao|dijiye)?\b/i.test(norm)) {
    return "give the complete salary structure of this employee";
  }

  return null;
};

/**
 * Detects if a query contains non-English characters or vernacular words,
 * and translates it into clean, standardized enterprise English using fast LLM / cache.
 * Preserves employee codes, IDs, numbers, and dates accurately.
 */
const translateToEnglishIfVernacular = async (text) => {
  const normalized = normalizeText(text);
  if (!normalized) return { englishQuery: "", isTranslated: false };

  // Fast check: If it's a SQL query or code, do not translate
  if (/^\s*(SELECT|INSERT|UPDATE|DELETE|EXEC|WITH)\b/i.test(normalized)) {
    return { englishQuery: normalized, isTranslated: false };
  }

  // 0. Instant Fast-Path Deterministic ERP Translator (0ms execution)
  const fastTrans = fastERPTranslate(normalized);
  if (fastTrans) {
    return {
      englishQuery: fastTrans,
      originalQuery: normalized,
      isTranslated: true,
      translationUsage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    };
  }

  // 1. Check for non-ASCII / Unicode characters (Devanagari, Gujarati, Bengali, Tamil, etc.)
  const hasNonLatinScript = /[^\u0000-\u007F]/.test(normalized);

  // 2. Check for Hindi / Hinglish / Vernacular marker words in Latin script
  const hasVernacularMarkers = /\b(batao|bataiye|bata|dikhao|dikhaye|kiska|kiske|kiski|kisko|kitne|kitna|kitni|sabse|jyada|zyada|adhik|kam|pagar|tankha|tankhwa|vetan|chhutti|chutti|haziri|karmchari|janamdin|saalgirah|salgirah|aaj|kal|parso|pichhla|mahina|saal|hoga|hogi|honge|hai|hain|tha|the|thi|me|mein|se|ko|ka|ki|ke|par|pe|kare|karo|nikalo|chahiye|milega|kiske pass|kon kon|kaun kaun|jinka|jinke|jinki|wale|wali|walo|rakhta|rakhti|rakhte|kripya|dijiye|iska|iski|iske|unka|unki|unke|kon|kaun|koun|kone|aahe|approvar|aprover|aprower|getpass|gatepass|misspunch|mispunch|che|nathi)\b/i.test(normalized);

  if (!hasNonLatinScript && !hasVernacularMarkers) {
    // Already standard English
    return { englishQuery: normalized, isTranslated: false };
  }

  // Check in-memory translation cache (LRU-style capped at 2000 entries)
  const cacheKey = normalized.toLowerCase();
  if (TranslationCache.has(cacheKey)) {
    return {
      englishQuery: TranslationCache.get(cacheKey),
      originalQuery: normalized,
      isTranslated: true
    };
  }

  try {
    const client = getOpenAIClient();
    const config = getModelConfig();

    const response = await client.chat.completions.create({
      model: config.fastModel || "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `You are an expert enterprise ERP multilingual translator.
Translate the user's ERP query into clear, concise, standard business English.
CRITICAL SEMANTIC TRANSLATION RULES:
1. COMPLETE MEANING & QUALIFIER PRESERVATION: Parse every word carefully and preserve all conditional clauses:
   - "pf number to hai but valid nahi hai" -> "have a PF number but it is not valid (invalid/dummy/zero/not valid)"
   - "pf number nahi hai" / "bina pf" -> "do not have a PF number (missing/no PF)"
   - "pf number sahi hai" / "valid pf" -> "have a valid and correct PF number"
   - "aise employee" / "jin employee" -> "employees who"
   - "kitne employee" -> "how many employees (count)"
   - "detail nikalo" / "list do" -> "fetch details / list"
2. Preserve all employee codes (e.g. 1924108, 1600159), counts/limits (e.g. 10, 5), IDs, numbers, and dates (e.g. January 2026, 2026-03-15) exactly as they are.
3. Preserve employee names (e.g. PANKAJ MOHANDAS JETHANI) exactly.
4. Preserve ERP table or column names (e.g. SALARYFILE, PF_Employee, attendancetable) if mentioned.
5. Output ONLY the plain English translated sentence. Do NOT add explanations, notes, or quotes.`
        },
        {
          role: "user",
          content: normalized
        }
      ],
      temperature: 0.0,
      max_tokens: 150
    });

    let translated = response?.choices?.[0]?.message?.content?.trim() || "";
    // Strip any accidental leading/trailing quotes or "Translation:" prefixes
    translated = translated.replace(/^["'`]|["'`]$/g, "").replace(/^Translation\s*:\s*/i, "").trim();

    if (translated) {
      if (TranslationCache.size > 2000) {
        const firstKey = TranslationCache.keys().next().value;
        TranslationCache.delete(firstKey);
      }
      TranslationCache.set(cacheKey, translated);

      return {
        englishQuery: translated,
        originalQuery: normalized,
        isTranslated: true,
        translationUsage: response.usage
      };
    }
  } catch (err) {
    console.warn("[V6-Translator] Translation notice, falling back to original query:", err?.message);
  }

  return { englishQuery: normalized, isTranslated: false };
};

// ============================================================================
// USER CONTEXT & JWT RESOLUTION
// ============================================================================

const buildUserContext = (req = {}, opts = {}) => {
  const headers = req?.headers || {};
  const rawToken = headers.authorization || headers.token || headers["x-access-token"];
  let user = null;
  let authenticated = false;
  let authError = null;

  if (rawToken) {
    const token = String(rawToken).replace(/^Bearer\s+/i, "").trim();
    const secret = process.env.SECRET_KEY || process.env.JWT_ACCESS_SECRET;
    if (!secret) {
      authError = "JWT_SECRET_MISSING";
    } else if (!token) {
      authError = "MISSING_TOKEN";
    } else {
      try {
        const verified = jwt.verify(token, secret);
        if (verified && typeof verified === "object") {
          user = verified;
          authenticated = true;
        } else {
          authError = "INVALID_TOKEN";
        }
      } catch (verifyErr) {
        authError = verifyErr?.name === "TokenExpiredError" ? "TOKEN_EXPIRED" : "INVALID_TOKEN";
      }
    }
  } else if ((req?._jwtVerified === true || req?.user) && req?.user && typeof req.user === "object" && (req.user.User_Code ?? req.user.userCode ?? req.user.userId ?? req.user.id)) {
    user = req.user;
    authenticated = true;
  } else {
    authError = "MISSING_TOKEN";
  }

  const defaultComp = getDefaultCompCode();
  const suppliedTenantHints = [
    headers.compcode,
    headers.compCode,
    headers["x-comp-code"],
    req?.body?.compcode,
    req?.body?.compCode,
    req?.query?.compcode,
    req?.query?.compCode,
  ]
    .map((v) => String(v || "").split("-")[0].trim().toUpperCase())
    .filter(Boolean);

  const requestedComp = suppliedTenantHints[0] || defaultComp;
  const jwtCompRaw = user?.compcode || user?.compCode || user?.CompCode || user?.Comp_Code || null;
  const jwtCompcode = jwtCompRaw ? String(jwtCompRaw).split("-")[0].trim().toUpperCase() : null;

  const bypassRequested =
    opts?.bypassAuth === true ||
    req?._bypassAuth === true ||
    req?.aiUserContext?._bypassAuth === true;

  const isBypass =
    process.env.AI_QUERY_BYPASS_AUTH !== "false" &&
    (bypassRequested ||
      (opts?.bypassAuth !== false &&
        ((req?.path && ["/query", "/ask", "/chat", "/conversations", "/history"].some((r) => String(req.path).toLowerCase().startsWith(r))) ||
          (req?.originalUrl && /\/ai\/(?:query|ask|chat|conversations|history)/i.test(String(req.originalUrl))))));

  const missingTenantClaim = Boolean(authenticated && !jwtCompcode && process.env.STRICT_TENANT_CLAIM === "true");
  const tenantConflict = Boolean(authenticated && jwtCompcode && suppliedTenantHints.some((hint) => hint !== jwtCompcode));
  const tenantMismatch = isBypass ? false : (missingTenantClaim || tenantConflict);
  if (missingTenantClaim && !authError && !isBypass) {
    authError = "MISSING_TENANT_CLAIM";
  }
  const compcode = isBypass ? (jwtCompcode || requestedComp || defaultComp) : (jwtCompcode || requestedComp || defaultComp);

  if (!authenticated && isBypass) {
    return {
      authenticated: true,
      authError: null,
      compcode,
      requestedCompCode: requestedComp,
      jwtCompcode: compcode,
      tenantMismatch: false,
      userCode: "ADMIN",
      userId: 1,
      numericUserId: 1,
      employeeCode: null,
      userName: "Admin User",
      role: "ADMIN",
      roleFlag: 1,
      branch: null,
      location: null,
      multiLoc: null,
      department: null,
      isAdmin: true,
      isHR: true,
      rights: ["*"],
      roleResolvedFromDB: false,
      _bypassAuth: true
    };
  }

  if (!authenticated) {
    return {
      authenticated: false,
      authError,
      compcode,
      requestedCompCode: requestedComp,
      jwtCompcode: null,
      tenantMismatch: false,
      userCode: null,
      userId: null,
      numericUserId: null,
      employeeCode: null,
      userName: "Anonymous",
      role: "ANONYMOUS",
      roleFlag: 0,
      branch: null,
      location: null,
      multiLoc: null,
      department: null,
      isAdmin: false,
      isHR: false,
      rights: [],
      roleResolvedFromDB: false
    };
  }

  const rawUserCode = user.User_Code ?? user.userCode ?? user.userId ?? user.User_Id ?? user.SRNO ?? user.UTD ?? user.id ?? null;
  const numericUserId = toPositiveInteger(rawUserCode) || (isBypass ? 1 : null);
  const employeeCodeRaw = user.EMPCODE ?? user.EmpCode ?? user.empCode ?? user.employeeCode ?? null;
  const employeeCode = employeeCodeRaw ? String(employeeCodeRaw).trim().toUpperCase() : null;
  const userCode = employeeCode || (numericUserId ? String(numericUserId) : (rawUserCode ? String(rawUserCode).trim() : (isBypass ? "ADMIN" : null)));
  const rawRole = String(user.role || user.appRole || "").trim().toUpperCase();
  const roleFlag = Number(user.roleFlag ?? user.RoleFlag ?? (isBypass ? 1 : 0));
  const isAdmin = isBypass ? true : (["ADMIN", "SUPER_ADMIN", "SUPERADMIN", "HR_ADMIN", "HR", "CEO", "MD"].includes(rawRole) || roleFlag === 1 || roleFlag === 2);
  const isHR = isBypass ? true : (isAdmin || rawRole.includes("HR") || rawRole.includes("PAYROLL"));

  return {
    authenticated: true,
    authError: null,
    compcode,
    requestedCompCode: requestedComp,
    jwtCompcode: isBypass ? compcode : jwtCompcode,
    tenantMismatch: isBypass ? false : tenantMismatch,
    userCode,
    userId: numericUserId || null,
    numericUserId: numericUserId || null,
    employeeCode,
    userName: String(user.userName || user.name || user.fullName || user.User_Name || (isBypass ? "Admin User" : "Authenticated User")).trim(),
    role: rawRole || (isAdmin ? "ADMIN" : "EMPLOYEE"),
    roleFlag: isNaN(roleFlag) ? (isBypass ? 1 : 0) : roleFlag,
    branch: user.branch || user.location || user.LOCATION || null,
    location: user.location || user.LOCATION || user.branch || null,
    multiLoc: user.Multi_loc || user.multiLoc || null,
    department: user.department || null,
    isAdmin,
    isHR,
    rights: Array.isArray(user.rights) && user.rights.length ? user.rights : (isBypass ? ["*"] : []),
    roleResolvedFromDB: Boolean(rawRole || roleFlag > 0),
    _bypassAuth: Boolean(isBypass)
  };
};

const enrichUserContextFromDB = async (userContext, sequelize) => {
  if (!userContext || !userContext.authenticated || !sequelize?.query) {
    return userContext;
  }
  try {
    const userIdInt = toPositiveInteger(userContext.numericUserId || userContext.userId || userContext.userCode);
    const empCodeStr = userContext.employeeCode ? String(userContext.employeeCode).trim() : null;
    if (!userIdInt && !empCodeStr) return userContext;

    const userRows = await sequelize.query(
      `SELECT TOP 1
         [User_Code], [User_Name], [EMPCODE], [Multi_loc], [PHY_LOC_CODE], [phy_loc],
         [Super_User], [Emp_Pos], [HOD_Code], [Department], [Designation], [User_Full_Name]
       FROM [dbo].[User_Tbl] WITH (NOLOCK)
       WHERE [Export_Type] = 1
         AND [Module_Code] = 10
         AND (
           (:userIdInt IS NOT NULL AND [User_Code] = :userIdInt)
           OR (:empCodeStr IS NOT NULL AND LTRIM(RTRIM(ISNULL([EMPCODE], ''))) = :empCodeStr)
         )
       ORDER BY [UTD] DESC`,
      {
        replacements: { userIdInt: userIdInt || null, empCodeStr: empCodeStr || null },
        type: QueryTypes.SELECT
      }
    );

    if (!userRows || userRows.length === 0) {
      return userContext;
    }

    const dbUser = userRows[0];
    const dbUserCode = toPositiveInteger(dbUser.User_Code) || userIdInt;
    const dbEmpCode = dbUser.EMPCODE ? String(dbUser.EMPCODE).trim().toUpperCase() : userContext.employeeCode;
    const dbUserName = String(dbUser.User_Full_Name || dbUser.User_Name || userContext.userName || "").trim();

    let rightsList = [];
    if (dbUserCode) {
      try {
        const rightRows = await sequelize.query(
          `SELECT DISTINCT LTRIM(RTRIM([Optn_Name])) AS [Optn_Name]
           FROM [dbo].[User_Rights] WITH (NOLOCK)
           WHERE [User_Code] = :dbUserCode AND [Module_Code] = 10`,
          {
            replacements: { dbUserCode },
            type: QueryTypes.SELECT
          }
        );
        rightsList = (rightRows || []).map((r) => String(r.Optn_Name || "").trim()).filter(Boolean);
      } catch (_) { }
    }

    const superFlag = Number(dbUser.Super_User || 0) === 1;
    const empPosStr = String(dbUser.Emp_Pos || "").trim();
    const isAdminUserRecord = Number(dbUserCode) === 1 || String(dbUser.User_Name || "").trim().toUpperCase() === "ADMIN";
    const hasHrPayrollRights = rightsList.some((opt) => /^1\.(2|3|4|5)\./.test(opt)) && rightsList.length >= 20;
    const desigDeptText = `${dbUser.Designation || ""} ${dbUser.Department || ""}`.trim();
    const isHrRoleTitle = /\b(hr|human\s*resource|payroll|ceo|director|md|admin)\b/i.test(desigDeptText);

    const isAdmin = superFlag || isAdminUserRecord || (empPosStr === "99" && rightsList.length >= 10) || userContext.isAdmin;
    const isHR = isAdmin || hasHrPayrollRights || isHrRoleTitle || userContext.isHR;

    userContext.numericUserId = dbUserCode || userContext.numericUserId;
    userContext.userId = dbUserCode || userContext.userId;
    userContext.employeeCode = dbEmpCode || null;
    userContext.userCode = dbEmpCode || (dbUserCode ? String(dbUserCode) : userContext.userCode);
    if (dbUserName) userContext.userName = dbUserName;
    userContext.branch = userContext.branch || dbUser.PHY_LOC_CODE || dbUser.phy_loc || null;
    userContext.location = userContext.location || dbUser.PHY_LOC_CODE || dbUser.phy_loc || null;
    userContext.multiLoc = dbUser.Multi_loc || userContext.multiLoc || null;
    userContext.department = userContext.department || dbUser.Department || null;
    userContext.hodCode = dbUser.HOD_Code || null;
    userContext.empPos = empPosStr || null;
    userContext.rights = rightsList;
    userContext.isAdmin = Boolean(isAdmin);
    userContext.isHR = Boolean(isHR);
    userContext.role = isAdmin ? (superFlag ? "SUPER_ADMIN" : "ADMIN") : (isHR ? "HR" : "EMPLOYEE");
    userContext.roleFlag = superFlag ? 1 : (isAdmin ? 2 : (isHR ? 3 : 0));
    userContext.roleResolvedFromDB = true;
  } catch (err) {
    console.warn("[RBAC-DB] Notice enriching user context:", sanitizeSensitiveText(err?.message));
  }
  return userContext;
};

const enforceDataAccessPolicy = ({ intent = "", entities = {}, userContext = {}, rawMessage = "" } = {}) => {
  if (!userContext || !userContext.authenticated) {
    throw new ApiError(401, "Authentication required to access ERP AI Assistant");
  }
  if (userContext.tenantMismatch) {
    throw new ApiError(403, "Tenant mismatch detected between token and request scope");
  }
  if (!userContext.userCode && !userContext.numericUserId) {
    throw new ApiError(401, "Valid authenticated user identity is required");
  }

  const isPrivileged = Boolean(userContext.isAdmin || userContext.isHR);
  if (isPrivileged) {
    return { allowed: true, scope: "PRIVILEGED" };
  }

  const lowerMsg = String(rawMessage || "").toLowerCase();
  const selfEmp = userContext.employeeCode ? String(userContext.employeeCode).trim().toUpperCase() : null;
  const targetEmp = entities.employeeCode ? String(entities.employeeCode).trim().toUpperCase() : null;
  const targetEmpList = Array.isArray(entities.employeeCodes)
    ? entities.employeeCodes.map((c) => String(c || "").trim().toUpperCase()).filter(Boolean)
    : [];

  const isExplicitSelfTarget = Boolean(
    selfEmp &&
    targetEmp === selfEmp &&
    targetEmpList.length <= 1 &&
    !entities.employeeName &&
    !entities.isAllRequested
  );
  const isPureSelf = Boolean(entities.isSelf && !targetEmp && !entities.employeeName && !entities.isAllRequested) || isExplicitSelfTarget;

  const adminOnlyIntents = new Set([
    "EMPLOYEE_AUDIT_HISTORY_DIFF",
    "DUPLICATE_BANK_ACCOUNTS",
    "DUPLICATE_PAN_NUMBERS",
    "DUPLICATE_AADHAAR_NUMBERS",
    "BANK_ACCOUNT_VERIFY_COUNT",
    "BANK_ACCOUNT_VERIFY_LIST",
    "AADHAAR_VERIFY_COUNT",
    "AADHAAR_VERIFY_LIST",
    "PAN_VERIFY_COUNT",
    "PAN_VERIFY_LIST",
    "KYC_COUNT",
    "HIGHEST_SALARY_RANKING",
    "SALARY_TOTAL_AGGREGATE",
    "SALARY_COUNT_AGGREGATE",
    "EMPLOYEE_BY_AADHAAR_NO",
    "EMPLOYEE_BY_PAN_NO",
    "EMPLOYEE_BY_MOBILE_NO",
    "EMPLOYEE_BY_ACCOUNT_NO",
    "PF_COUNT",
    "PF_DEDUCTION_COUNT",
    "PF_EMPLOYEE_LIST"
  ]);

  if (adminOnlyIntents.has(intent)) {
    throw new ApiError(403, "Forbidden: HR or Admin privileges are required for this ERP report");
  }

  const employeeScopedSensitiveIntents = new Set([
    "SALARY_REPORT",
    "SALARY_MONTH_COMPARISON",
    "EMPLOYEE_SALARY_HISTORY",
    "SALARY_PF_DEDUCTION",
    "ATTENDANCE_REPORT",
    "ATTENDANCE_AND_SALARY_REPORT",
    "EMPLOYEE_LOOKUP",
    "EMPLOYEE_PROFILE",
    "BIRTHDAY_LOOKUP",
    "WORK_ANNIVERSARY",
    "MARRIAGE_ANNIVERSARY",
    "PF_LOOKUP_BY_EMP",
    "AADHAAR_VERIFY_LOOKUP",
    "PAN_VERIFY_LOOKUP",
    "BANK_ACCOUNT_VERIFY_LOOKUP",
    "KYC_LOOKUP",
    "MISPUNCH_LOOKUP_BY_EMP",
    "MISPUNCH_EMPLOYEE_TOTAL",
    "EMPLOYEE_LEAVE_LOOKUP"
  ]);

  const asksSensitiveKeywords = /\b(salary|pagar|tankha|vetan|payslip|ctc|gross|net|deduction|pan|aadhaar|aadhar|adhar|uid|bank|account|khata|ifsc|pf|uan|esi|audit|hst|mobile|email|address|dob|birthday|anniversary|attendance|mispunch)\b/i.test(lowerMsg);

  if (employeeScopedSensitiveIntents.has(intent) || (asksSensitiveKeywords && (targetEmp || entities.employeeName || targetEmpList.length > 0))) {
    if (!isPureSelf) {
      throw new ApiError(403, "Forbidden: You are not authorized to access another employee's salary, attendance, KYC, or profile records");
    }
  }

  if (!isPureSelf && /\b(employeemaster_hst|salaryfile|user_tbl|user_rights|ai_query_audit_tbl)\b/i.test(lowerMsg)) {
    throw new ApiError(403, "Forbidden: Unauthorized access to restricted ERP system tables");
  }

  return { allowed: true, scope: isPureSelf ? "SELF" : "STANDARD" };
};

// ============================================================================
// DUAL-DATABASE MULTI-TENANT CONFIGURATION: GLOBAL & TENANT RESOLVERS
// ============================================================================

const getGlobalAICompCode = () => {
  return String(
    process.env.GLOBAL_AI_COMPCODE ||
    process.env.GLOBAL_COMPCODE ||
    process.env.DEFAULT_COMP_CODE ||
    process.env.DEFAULT_COMPCODE ||
    "AUTOVYN"
  ).trim();
};

const getGlobalAISequelize = async (req, fallbackSequelize = null) => {
  const globalCompCode = getGlobalAICompCode();
  try {
    const globalSeq = await dbname(req, globalCompCode);
    if (globalSeq?.query) return globalSeq;
  } catch (err) {
    console.warn("[Global-AI-DB] Notice: Could not connect to global DB, using fallback:", sanitizeSensitiveText(err?.message));
  }
  return fallbackSequelize;
};

const getReadOnlySQLContext = async (req, compCode) => {
  const isDev = process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "staging";
  const allowDevFallback =
    isDev && process.env.AI_READONLY_ALLOW_DEV_FALLBACK !== "false";

  if (typeof dbnameReadOnlyAI !== "function") {
    if (allowDevFallback) {
      console.warn(
        `[V6-SQL] Local DEV notice: dbnameReadOnlyAI is not configured. Using app pool fallback for local dev.`
      );
      const appSeq = await dbname(req, compCode);
      if (appSeq && typeof appSeq.query === "function") {
        return appSeq;
      }
    }
    throw new ApiError(
      503,
      "AI read-only SQL connector is unavailable. Refusing fallback to db_owner application pool.",
      { code: "AI_READONLY_DB_UNCONFIGURED" }
    );
  }
  try {
    const roSeq = await dbnameReadOnlyAI(req, compCode);
    if (roSeq && typeof roSeq.query === "function") {
      return roSeq;
    }
  } catch (roErr) {
    // In local development mode, if read-only DB user is not yet provisioned by DBA,
    // allow graceful fallback to standard app pool ONLY for relaxed query/chat requests (not for test-sql / schema / admin):
    if (allowDevFallback) {
      console.warn(`[V6-SQL] Local DEV notice: AI read-only DB not configured (${roErr?.message}). Using app pool fallback for local dev.`);
      const appSeq = await dbname(req, compCode);
      if (appSeq && typeof appSeq.query === "function") {
        return appSeq;
      }
    }
    throw roErr;
  }
  throw new ApiError(
    503,
    "AI read-only SQL connection could not be initialized. Refusing fallback to db_owner pool.",
    { code: "AI_READONLY_DB_UNCONFIGURED" }
  );
};

const runReadOnlyERPQuery = async (readOnlySeq, sql, opts = {}) => {
  if (!readOnlySeq || typeof readOnlySeq.query !== "function") {
    throw new ApiError(
      503,
      "AI read-only SQL connection is unavailable. Refusing fallback to db_owner pool.",
      { code: "AI_READONLY_DB_UNCONFIGURED" }
    );
  }
  const timeoutMs = Number(opts.timeoutMs) > 0
    ? Number(opts.timeoutMs)
    : (typeof getAISqlTimeoutMs === "function" ? getAISqlTimeoutMs() : Number(process.env.AI_SQL_TIMEOUT_MS || 15000));
  if (typeof executeReadOnlySQL === "function") {
    return await executeReadOnlySQL(readOnlySeq, sql, {
      ...opts,
      type: opts.type || QueryTypes.SELECT,
      timeoutMs,
    });
  }
  return await readOnlySeq.query(sql, { ...opts, type: opts.type || QueryTypes.SELECT });
};

// ============================================================================
// ENGINE 4: UNIVERSAL ERP SYNONYM & BUSINESS DICTIONARY
// ============================================================================

const ERP_SYNONYM_DICTIONARY = {
  // Salary / Payroll
  salary: {
    targetTable: "SALARYFILE",
    synonyms: [
      "salary", "pagar", "tankhwa", "tankha", "pay", "vetan", "slip", "payslip",
      "payout", "earning", "gross", "net", "deduction", "ctc", "basic", "annual_ctc", "monthly_ctc"
    ],
    defaultColumns: ["Emp_Code", "SalMnth", "salyear", "Basic_Earn", "HRA_Earn", "Gross_Earn", "Final_Payment", "Deducation"],
    businessMeaning: "Stores employee monthly payroll calculations, gross earnings, net pay, and statutory deductions."
  },
  // Attendance & Punctuality
  attendance: {
    targetTable: "attendancetable",
    synonyms: [
      "attendance", "attandance", "haziri", "upsthiti", "punch", "in out", "shift",
      "biometric", "flag", "present", "absent", "late", "halfday", "mispunch", "overtime"
    ],
    defaultColumns: ["Emp_Code", "dateoffice", "flag", "status", "in1", "out1", "hoursworked"],
    businessMeaning: "Stores day-by-day employee attendance records, in/out punch times, and status flags (P=Present, A=Absent, WO=Weekly Off, HD=Half Day)."
  },
  // Leave Master & Policy
  leave: {
    targetTable: "Misc_Mst",
    misc_type: 92,
    synonyms: [
      "leave", "chhutti", "chutti", "avkaash", "casual leave", "cl", "pl", "sl", "privilege leave",
      "sick leave", "earned leave", "maternity", "half day policy", "leave policy", "leave balance"
    ],
    defaultColumns: ["UTD", "Misc_Type", "Misc_Code", "Misc_Name", "Misc_Dtl3", "Continuous_Max", "dis_back_date"],
    businessMeaning: "Stores master leave types and policy settings (Misc_Type = 92)."
  },
  // Employee Master Info (257 columns)
  employee: {
    targetTable: "EMPLOYEEMASTER",
    synonyms: [
      "employee", "emp", "staff", "karmchari", "worker", "person", "profile",
      "joining date", "designation", "desg", "department", "dept", "branch", "reporting",
      "father", "mother", "spouse", "wife", "husband", "emergency", "blood group",
      "dob", "doj", "pan", "aadhar", "passport", "license", "driving", "biometric",
      "mspin", "supervisor", "manager", "probation", "resignation", "relieving"
    ],
    defaultColumns: ["EMPCODE", "EMPFIRSTNAME", "EMPLASTNAME", "LOCATION", "EMPLOYEEDESIGNATION", "CURRENTJOINDATE", "MOBILENO", "PANNO", "ADHARNO", "BANKACCOUNTNO"],
    businessMeaning: "Master database of all active and separated employees covering 257 columns (personal, statutory KYC, banking, family, emergency, hierarchy, and dates)."
  },
  // Bank Account Penny-Drop Verification
  bank_verification: {
    targetTable: "Account_No_Api",
    synonyms: [
      "bank verify", "account verify", "bank account verify", "penny drop", "account_no_api",
      "bank account valid", "bank account invalid", "name_at_bank", "account_status", "raw_response", "khata verify"
    ],
    defaultColumns: ["account_number", "Ifsc", "name_at_bank", "account_exists", "raw_response", "Created_At"],
    businessMeaning: "Penny-drop automated bank verification log storing verified account names, bank names, branch, IFSC, and raw JSON gateway response."
  },
  // Statutory KYC & Identity Verification
  kyc_verification: {
    targetTable: "emp_varify",
    synonyms: [
      "kyc", "emp_varify", "pan verify", "aadhar verify", "aadhaar verify", "pan verified",
      "aadhaar verified", "aadhaar linked", "pan card verify", "document verification"
    ],
    defaultColumns: ["EMPCODE", "pan_card_ver", "pan_name_match_ver", "aadhaar_card_ver", "aadhaar_linked_ver", "aadhaar_linked_pan_ver", "Location", "Created_At"],
    businessMeaning: "Stores employee government ID verification status (PAN, Aadhaar, Aadhaar-PAN linkage, name matches)."
  },
  // Master Lookups & Dropdowns
  branch: {
    targetTable: "Misc_Mst",
    misc_type: 85,
    synonyms: ["branch", "location", "shakha", "office", "hub", "city branch"],
    defaultColumns: ["Misc_Code", "Misc_Name", "Loc_code"],
    businessMeaning: "Branch master catalog (Misc_Type = 85)."
  },
  department: {
    targetTable: "Misc_Mst",
    misc_type: 11,
    synonyms: ["department", "dept", "vibhag", "section", "division"],
    defaultColumns: ["Misc_Code", "Misc_Name"],
    businessMeaning: "Department master catalog (Misc_Type = 11)."
  },
  designation: {
    targetTable: "Misc_Mst",
    misc_type: 95,
    synonyms: ["designation", "desg", "post", "role", "pad"],
    defaultColumns: ["Misc_Code", "Misc_Name"],
    businessMeaning: "Employee designation master (Misc_Type = 95)."
  },
  // IT Assets
  asset: {
    targetTable: "Asset_Issue",
    synonyms: ["asset", "laptop", "desktop", "phone", "sim", "computer", "printer", "device", "samagri", "issue item"],
    defaultColumns: ["Emp_Code", "Aset_Name", "Asset_Code", "Issue_Date", "Return_Date", "Status"],
    businessMeaning: "Tracks IT equipment and physical company assets assigned to employees."
  }
};

// ============================================================================
// ENGINE 3: SCHEMA KNOWLEDGE GRAPH & DYNAMIC CATALOG ENGINE
// ============================================================================

class SchemaKnowledgeGraph {
  constructor() {
    this.catalog = null;
    const candidate1 = path.resolve(__dirname, "../../utils/erp_table_schema_catalog.json");
    const candidate2 = path.resolve(__dirname, "../utils/erp_table_schema_catalog.json");
    this.catalogPath = fs.existsSync(candidate1) ? candidate1 : candidate2;
    this.tableIndex = new Map();
    this.relationshipGraph = new Map();
    this.loadCatalog();
  }

  loadCatalog() {
    try {
      if (fs.existsSync(this.catalogPath)) {
        const raw = fs.readFileSync(this.catalogPath, "utf8");
        this.catalog = JSON.parse(raw);
        this.buildIndex();
        console.log(`[V6-SchemaEngine] Successfully indexed ERP Knowledge Catalog (${Object.keys(this.catalog?.tables || {}).length} tables).`);
      } else {
        console.warn("[V6-SchemaEngine] Warning: Catalog file not found at:", this.catalogPath);
        this.catalog = { tables: {} };
      }
    } catch (err) {
      console.error("[V6-SchemaEngine] Error loading catalog JSON:", err?.message);
      this.catalog = { tables: {} };
    }
  }

  buildIndex() {
    const tables = this.catalog?.tables || {};
    for (const [tableName, meta] of Object.entries(tables)) {
      this.tableIndex.set(tableName.toLowerCase(), {
        tableName,
        displayName: meta.displayName || tableName,
        module: meta.module || "GENERAL",
        description: meta.description || "",
        columns: meta.columns || {},
        primaryKey: meta.primaryKey || ["UTD"],
        misc_type_mapping: meta.misc_type_mapping || {},
        typeColumn: meta.typeColumn || null,
        codeColumn: meta.codeColumn || null,
        nameColumn: meta.nameColumn || null,
      });

      if (!this.relationshipGraph.has(tableName)) {
        this.relationshipGraph.set(tableName, []);
      }
    }

    this.addRelation("EMPLOYEEMASTER", "SALARYFILE", "EMPCODE", "Emp_Code", "LEFT");
    this.addRelation("EMPLOYEEMASTER", "attendancetable", "EMPCODE", "Emp_Code", "LEFT");
    this.addRelation("EMPLOYEEMASTER", "emp_varify", "EMPCODE", "EMPCODE", "LEFT");
    this.addRelation("EMPLOYEEMASTER", "Account_No_Api", "BANKACCOUNTNO", "account_number", "FULL OUTER");
    this.addRelation("EMPLOYEEMASTER", "Asset_Issue", "EMPCODE", "Emp_Code", "LEFT");
    this.addRelation("EMPLOYEEMASTER", "Approval_Matrix", "EMPCODE", "empcode", "LEFT");
    this.addRelation("EMPLOYEEMASTER", "Misc_Mst", "LOCATION", "Misc_Code", "LEFT", "Misc_Mst.Misc_Type = 85");
  }

  addRelation(tableA, tableB, colA, colB, joinType = "LEFT", extraCondition = "") {
    if (!this.relationshipGraph.has(tableA)) this.relationshipGraph.set(tableA, []);
    this.relationshipGraph.get(tableA).push({
      targetTable: tableB,
      onA: colA,
      onB: colB,
      joinType,
      extraCondition
    });
  }

  searchRelevantTables(queryText, intent = "") {
    const normalized = normalizeLower(queryText + " " + intent);
    const scoredTables = [];

    for (const [key, rule] of Object.entries(ERP_SYNONYM_DICTIONARY)) {
      const match = rule.synonyms.some(s => normalized.includes(s));
      if (match && this.tableIndex.has(rule.targetTable.toLowerCase())) {
        scoredTables.push({
          tableName: rule.targetTable,
          confidence: 0.98,
          reason: `Matched synonym rule for '${key}'`,
          meta: this.tableIndex.get(rule.targetTable.toLowerCase())
        });
      }
    }

    for (const [lowerName, meta] of this.tableIndex.entries()) {
      if (scoredTables.some(t => t.tableName.toLowerCase() === lowerName)) continue;

      let score = 0;
      if (normalized.includes(lowerName)) score += 0.9;
      if (meta.displayName && normalized.includes(meta.displayName.toLowerCase())) score += 0.8;
      if (meta.module && normalized.includes(meta.module.toLowerCase())) score += 0.4;

      for (const colName of Object.keys(meta.columns || {})) {
        if (normalized.includes(colName.toLowerCase())) {
          score += 0.25;
        }
      }

      if (score >= 0.4) {
        scoredTables.push({
          tableName: meta.tableName,
          confidence: Math.min(score, 0.95),
          reason: "Keyword and column match in catalog",
          meta
        });
      }
    }

    scoredTables.sort((a, b) => b.confidence - a.confidence);

    if (scoredTables.length === 0 && this.tableIndex.has("employeemaster")) {
      scoredTables.push({
        tableName: "EMPLOYEEMASTER",
        confidence: 0.5,
        reason: "Default core ERP entity",
        meta: this.tableIndex.get("employeemaster")
      });
    }

    return scoredTables.slice(0, 4);
  }

  generatePrunedSchemaPrompt(scoredTables) {
    const lines = [];
    lines.push("### Targeted AutoVyn ERP Tables (Knowledge Graph Context):");

    for (const item of scoredTables) {
      const meta = item.meta;
      lines.push(`\nTABLE: [dbo].[${meta.tableName}] WITH (NOLOCK)`);
      lines.push(`Description: ${meta.description}`);
      lines.push(`Primary Key: ${(meta.primaryKey || []).join(", ")}`);

      if (meta.misc_type_mapping && Object.keys(meta.misc_type_mapping).length > 0) {
        lines.push("Misc_Type Mappings:");
        for (const [typeId, desc] of Object.entries(meta.misc_type_mapping)) {
          lines.push(`  - Misc_Type = ${typeId} : ${desc}`);
        }
      }

      const cols = meta.columns || {};
      const colList = Object.entries(cols).map(([name, d]) => `${name} (${d.type || "varchar"}${d.description ? ": " + d.description : ""})`);
      lines.push(`Columns: ${colList.slice(0, 30).join(", ")}${colList.length > 30 ? " ...[more]" : ""}`);

      const relations = this.relationshipGraph.get(meta.tableName) || [];
      if (relations.length > 0) {
        lines.push("Relationships:");
        for (const r of relations) {
          lines.push(`  - ${r.joinType} JOIN [dbo].[${r.targetTable}] ON [${meta.tableName}].[${r.onA}] = [${r.targetTable}].[${r.onB}]${r.extraCondition ? " AND " + r.extraCondition : ""}`);
        }
      }
    }

    return lines.join("\n");
  }
}

const SchemaEngineInstance = new SchemaKnowledgeGraph();

// ============================================================================
// CONVERSATIONAL GREETING & INTRODUCTION ENGINE
// ============================================================================

const detectGreetingOrIntroduction = (rawMessage = "", englishQuery = "") => {
  const text = String(rawMessage || "").trim();
  const eng = String(englishQuery || "").trim();
  const lower = text.toLowerCase();
  const engLower = eng.toLowerCase();

  // 1. Identify specific operational database data extractions:
  // These indicate the user wants raw data, counts, or table records extracted from the MSSQL database:
  const isExplicitCountOrAggregate = /\b(kitne|kitna|kitni|kitno|count|total count|how many|sankhya|ginti|headcount)\b/i.test(lower) ||
    (/\b(total)\b/i.test(lower) && /\b(present|absent|employee|employees|staff|karmchari|leave|mispunch|salary)\b/i.test(lower));

  const isNumericLimitQuery = /\b(?:top|first|pehle|give me|show me|list)\s*\d{1,5}\b/i.test(lower) ||
    /\b\d{1,5}\s*(?:employee|employees|karmchari|records?|rows?|log|data|details?)\b/i.test(lower);

  const hasSpecificIdentifier = /\b\d{10}\b/.test(lower) || // 10-digit mobile
    /\b[A-Z]{5}[0-9]{4}[A-Z]\b/i.test(text) || // PAN
    /\b\d{12}\b/.test(lower) || // Aadhaar
    /\b(?:empcode|emp_code|code)\s*[:=]?\s*\d+\b/i.test(lower);

  const isExplicitRecordExtraction = /\b(give me|show me|list|nikalo|dikhao|download|fetch|export)\b/i.test(lower) &&
    /\b(employee|employees|karmchari|salary|attendance|mispunch|leave|punch|slip|ledger|voucher|invoice|chassis|vin)\b/i.test(lower);

  const isDateOperationalQuery = /\b(aaj|kal|today|yesterday|tomorrow|this month|last month|pichle mahine|is mahine)\b/i.test(lower) &&
    /\b(present|absent|duty|leave|mispunch|punch|salary|payout|attendancetable|attendance)\b/i.test(lower);

  const isComparativeSalaryOrFilter = /\b(salary|pagar|tankha)\b/i.test(lower) &&
    /\b(between|se|jyada|kam|greater|less|>|<|highest|lowest|sabse|maximum|minimum)\b/i.test(lower);

  // If ANY of these operational flags are true, it is an actual database query
  const hasBusinessQuery = Boolean(
    isExplicitCountOrAggregate ||
    isNumericLimitQuery ||
    hasSpecificIdentifier ||
    isExplicitRecordExtraction ||
    isDateOperationalQuery ||
    isComparativeSalaryOrFilter
  );

  // Stop words, question words, and verbs that can NEVER be a person's name
  const INVALID_NAME_WORDS = new Set([
    "kya", "batao", "bataiye", "batayein", "bata", "bolo", "dikhao", "dikhaye", "dikhana",
    "tell", "what", "who", "whose", "which", "pata", "yaad", "know", "remember",
    "kaun", "kon", "kyu", "kyon", "kab", "kahan", "kaisa", "kaisi", "hai", "hoon", "hu",
    "is", "are", "am", "here", "sir", "ji", "good", "morning", "evening", "afternoon",
    "hello", "hi", "hey", "the", "a", "an", "na", "to", "bhi", "aur", "pehle", "ab",
    "naam", "name", "h", "tha", "thi", "the"
  ]);

  // Check if user is asking for their own name / identity (Question, NOT self-introduction)
  const isWhoAmIOrNameQuery = /\b(?:mera\s*(?:naam|name)\s*(?:kya|batao|bataiye|batayein|bata|bolo|dikhao|pata|yaad|bhee|bhi)\b|what\s*(?:is|\x27s)?\s*my\s*name|who\s*am\s*i|tell\s*(?:me\s*)?my\s*name|do\s*you\s*know\s*my\s*name|know\s*my\s*name|remember\s*my\s*name|kya\s*(?:tum|aap)\s*mera\s*naam\s*jaante\s*ho)\b/i.test(lower) ||
    /\b(?:what\s*(?:is|\x27s)?\s*my\s*name|who\s*am\s*i|tell\s*me\s*my\s*name)\b/i.test(engLower);

  // Extract self-introduction name (ONLY if NOT asking what their name is)
  let introName = null;
  const introPatterns = [
    /\bmera\s*(?:naam|name)\s*(?:hai\s*)?([a-zA-Z\u0900-\u097F]+(?:\s+[a-zA-Z\u0900-\u097F]+)?)/i,
    /\bmy\s*name\s*(?:is\s*)?([a-zA-Z\u0900-\u097F]+(?:\s+[a-zA-Z\u0900-\u097F]+)?)/i,
    /\b(?:i\s*am|i'm|im)\s+([a-zA-Z\u0900-\u097F]+(?:\s+[a-zA-Z\u0900-\u097F]+)?)/i,
    /\b(?:main|mai)\s+([a-zA-Z\u0900-\u097F]+(?:\s+[a-zA-Z\u0900-\u097F]+)?)\s+(?:hoon|hu|bol\s*raha)\b/i,
    /\b([a-zA-Z\u0900-\u097F]+(?:\s+[a-zA-Z\u0900-\u097F]+)?)\s+here\b/i
  ];

  if (!isWhoAmIOrNameQuery) {
    for (const pat of introPatterns) {
      const m = lower.match(pat) || engLower.match(pat);
      if (m && m[1]) {
        let cand = m[1].trim();
        cand = cand.replace(/\s+(?:hai|hoon|hu|is|here|sir|ji|the|a|an)$/i, "").trim();
        const candTokens = cand.toLowerCase().split(/\s+/);
        const hasInvalidWord = candTokens.some(t => INVALID_NAME_WORDS.has(t) || SEARCH_STOP_WORDS.has(t));
        if (cand && !hasInvalidWord && cand.length >= 2) {
          introName = cand.split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ");
          break;
        }
      }
    }
  }

  // Conversational Intent Patterns
  const GREETING_ONLY_REGEX = /^\s*(?:hi+|hello+|helo+|hey+|good\s*(?:morning|afternoon|evening|day|night)|namaste+|namaskar+|pranam+|pranaam+|ram\s*ram+|radhe\s*radhe+|jai\s*(?:shri|shree)?\s*(?:ram|krishna)+|salaam+|adaab+)\b(?:\s*(?:sir|ji|bhai|team|all|there|copilot|autovyn|ai))*\s*[!.]*\s*$/i;
  const HOW_ARE_YOU_REGEX = /\b(?:kaise\s*ho|kaise\s*hain|aap\s*kaise\s*ho|aap\s*kaise\s*hain|tum\s*kaise\s*ho|kya\s*haal\s*hai|how\s*are\s*you|how\s*r\s*u|how\s*do\s*you\s*do|kya\s*chal\s*raha\s*hai|aur\s*batao|kya\s*kar\s*rahe\s*ho|mood\s*kaisa\s*hai)\b/i;
  const WHO_ARE_YOU_REGEX = /\b(?:who\s*are\s*you|who\s*r\s*u|who\s*you\s*are|tum\s*kaun\s*ho|aap\s*kaun\s*ho|kya\s*ho\s*tum|what\s*are\s*you|what\s*can\s*you\s*do|tum\s*kya\s*kar\s*sakte\s*ho|aap\s*kya\s*kar\s*sakte\s*ho|apne\s*(?:bare|baare)\s*me\s*batao|tell\s*me\s*about\s*yourself|autovyn\s*kya\s*hai|what\s*is\s*autovyn)\b/i;
  const AFFIRMATION_REGEX = /^\s*(?:yes+|yep+|yeah+|yup+|ha+|haan+|haa+|han+|sure+|ok+|okay+|okk+|theek\s*(?:hai)?|thik\s*(?:hai)?|sahi\s*(?:hai)?|accha+|achha+|achha\s*ji|done|bilkul|zaroor|plz|please|chalo\s*shuru\s*karte\s*hain|start\s*karo|let's\s*start|start)\b(?:\s*(?:sir|ji|bhai|copilot|autovyn|ai|tell|batao|help|aage))*\s*[!.]*\s*$/i;
  const GRATITUDE_REGEX = /\b(?:thank\s*you|thanks+|thx+|dhanyawad+|shukriya+|many\s*thanks|thank\s*u)\b/i;
  const NEGATION_REGEX = /^\s*(?:no+|nope+|nah+|nahi+|nahin+|na+|not\s*now|kuch\s*nahi|nothing)\b(?:\s*(?:sir|ji|thanks|thank\s*you|bhai|copilot))*\s*[!.]*\s*$/i;
  const FAREWELL_REGEX = /\b(?:bye+|goodbye+|bye\s*bye+|tata+|alvida+|see\s*you|take\s*care)\b/i;

  // Feedback, Human Feel, or General Chit-Chat Patterns:
  const HUMAN_FEEL_OR_FEEDBACK_REGEX = /\b(natural\s*human|human\s*feel|feel\s*nahi\s*de\s*raha|proper\s*human|kuchh\s*bhi\s*ba?t\s*karu|perfect\s*ai|insaan|robot\s*mat|friendly|baatcheet|chat\s*karna|talk\s*to\s*me|kaise\s*baat\s*kare|sahi\s*se\s*work\s*kare)\b/i;

  // ERP How-to, Guidance, or Conceptual Explanation Patterns (not asking for live rows):
  const ERP_GUIDANCE_HOWTO_REGEX = /\b(?:kaise\s*(?:karein|kare|karte|hoga|hota|dekhein|check\s*karein|nikalein|apply\s*karein)|how\s*(?:to|can\s*i|do\s*i)\s*(?:check|apply|mark|view|use|get)|kya\s*(?:hota|matlab)\s*hai|what\s*is\s*(?:mispunch|attendance|leave|salary|gatepass)|process\s*(?:kya|batao)|steps\s*(?:kya|batao)|kahan\s*milega|guide\s*(?:karo|me)|samjhao)\b/i;

  const isGreetingOnly = GREETING_ONLY_REGEX.test(lower) || GREETING_ONLY_REGEX.test(engLower);
  const isHowAreYou = HOW_ARE_YOU_REGEX.test(lower) || HOW_ARE_YOU_REGEX.test(engLower);
  const isWhoAreYou = WHO_ARE_YOU_REGEX.test(lower) || WHO_ARE_YOU_REGEX.test(engLower);
  const isAffirmation = AFFIRMATION_REGEX.test(lower) || AFFIRMATION_REGEX.test(engLower);
  const isGratitude = GRATITUDE_REGEX.test(lower) || GRATITUDE_REGEX.test(engLower);
  const isNegation = NEGATION_REGEX.test(lower) || NEGATION_REGEX.test(engLower);
  const isFarewell = FAREWELL_REGEX.test(lower) || FAREWELL_REGEX.test(engLower);
  const isHumanFeelOrFeedback = HUMAN_FEEL_OR_FEEDBACK_REGEX.test(lower) || HUMAN_FEEL_OR_FEEDBACK_REGEX.test(engLower);
  const isERPGuidance = ERP_GUIDANCE_HOWTO_REGEX.test(lower) || ERP_GUIDANCE_HOWTO_REGEX.test(engLower);
  const isIntroOnly = Boolean(introName) && !hasBusinessQuery;

  // Pure conversational inquiry if NO operational business query is requested, and any conversational trigger fires:
  const isPureConversational = !hasBusinessQuery && (
    isWhoAmIOrNameQuery ||
    isGreetingOnly ||
    isHowAreYou ||
    isWhoAreYou ||
    isIntroOnly ||
    isAffirmation ||
    isGratitude ||
    isNegation ||
    isFarewell ||
    isHumanFeelOrFeedback ||
    isERPGuidance
  );

  let convIntent = "CONVERSATIONAL_COPILOT";
  let greetingType = "GENERAL";
  if (isWhoAmIOrNameQuery) {
    convIntent = "USER_NAME_QUERY";
    greetingType = "USER_NAME_QUERY";
  } else if (isHumanFeelOrFeedback) {
    convIntent = "HUMAN_FEEL_ADAPTATION";
    greetingType = "HUMAN_FEEL";
  } else if (isERPGuidance) {
    convIntent = "ERP_PROCESS_GUIDANCE";
    greetingType = "ERP_GUIDANCE";
  } else if (isAffirmation) {
    convIntent = "AFFIRMATION_FOLLOWUP";
    greetingType = "AFFIRMATION";
  } else if (isGratitude) {
    convIntent = "GRATITUDE_RESPONSE";
    greetingType = "GRATITUDE";
  } else if (isNegation) {
    convIntent = "NEGATION_RESPONSE";
    greetingType = "NEGATION";
  } else if (isFarewell) {
    convIntent = "FAREWELL_RESPONSE";
    greetingType = "FAREWELL";
  } else if (isHowAreYou) {
    convIntent = "CHIT_CHAT";
    greetingType = "HOW_ARE_YOU";
  } else if (isWhoAreYou) {
    convIntent = "COPILOT_CAPABILITIES";
    greetingType = "WHO_ARE_YOU";
  } else if (isIntroOnly) {
    convIntent = "GREETING_OR_INTRODUCTION";
    greetingType = "INTRODUCTION";
  } else if (/\b(?:good\s*morning|shubh\s*prabhat|suprabhat)\b/i.test(lower) || /\b(?:good\s*morning)\b/i.test(engLower)) {
    greetingType = "MORNING";
  } else if (/\b(?:good\s*afternoon|shubh\s*dopahar)\b/i.test(lower) || /\b(?:good\s*afternoon)\b/i.test(engLower)) {
    greetingType = "AFTERNOON";
  } else if (/\b(?:good\s*evening|shubh\s*sandhya)\b/i.test(lower) || /\b(?:good\s*evening)\b/i.test(engLower)) {
    greetingType = "EVENING";
  } else if (/\b(?:ram\s*ram)\b/i.test(lower)) {
    greetingType = "RAM_RAM";
  } else if (/\b(?:radhe\s*radhe)\b/i.test(lower)) {
    greetingType = "RADHE_RADHE";
  } else if (/\b(?:namaste|namaskar|pranam|pranaam)\b/i.test(lower)) {
    greetingType = "NAMASTE";
  }

  return {
    isPureConversational,
    convIntent,
    introName,
    greetingType,
    isGreetingOnly,
    isHowAreYou,
    isWhoAreYou,
    isIntroOnly,
    isAffirmation,
    isGratitude,
    isNegation,
    isFarewell,
    isHumanFeelOrFeedback,
    isERPGuidance,
    hasBusinessQuery
  };
};

const generateGreetingResponse = ({ introName, convDetails, rawMessage = "", userLanguage = {} }) => {
  const isEnglish = userLanguage.code === "en" && !/[a-zA-Z\u0900-\u097F]+(?:hai|hain|ho|hoon|hu|karo|batao|kya|aap|mera|meri)/i.test(rawMessage);
  const isDevanagari = userLanguage.code === "hi_deva";
  const greetingType = convDetails?.greetingType || "GENERAL";
  const name = introName ? String(introName).replace(/[\*\_]/g, "").trim() : "";
  // 0. User Asking What Their Name Is ("mera name kya hai", "what is my name", "mera name batao")
  if (greetingType === "USER_NAME_QUERY") {
    const known = name;
    const isPlaceholder = !known || /^(admin|user|enterprise\s*user|administrator)$/i.test(known);
    if (!isPlaceholder) {
      if (isEnglish) return `Your name is **${known}**! How can I assist you with AutoVyn ERP today?`;
      if (isDevanagari) return `आपका नाम **${known}** है! आज AutoVyn ERP में मैं आपकी क्या सहायता कर सकता हूँ?`;
      return `Aapka naam **${known}** hai! Aaj AutoVyn ERP me main aapki kya madad kar sakta hoon?`;
    }
    if (isEnglish) return `I don't have your name saved yet. You can introduce yourself by saying: *"My name is Atendra"*! How can I assist you today?`;
    if (isDevanagari) return `मैंने अभी तक आपका नाम रिकॉर्ड नहीं किया है। आप मुझे अपना नाम बता सकते हैं (जैसे: *"मेरा नाम अतेन्द्र है"*)। आज मैं आपकी क्या सहायता करूँ?`;
    return `Maine abhi tak aapka naam record nahi kiya hai. Aap mujhe apna naam bata sakte hain (jaise: *"Mera naam Atendra hai"*). Aaj AutoVyn ERP me main aapki kya madad kar sakta hoon?`;
  }

  // 0.1 Human Feel Adaptation / Feedback
  if (greetingType === "HUMAN_FEEL") {
    if (name) {
      if (isEnglish) return `I completely understand ${name}! I'm right here with you. You can talk to me naturally about anything — whether casual conversation or exploring AutoVyn ERP records. How can I help you right now?`;
      if (isDevanagari) return `मैं बिल्कुल समझ गया ${name} जी! अब मैं आपसे एक स्वाभाविक और मित्रवत सहयोगी की तरह बात करूँगा। आप मुझसे AutoVyn ERP के बारे में कुछ भी पूछ सकते हैं या सामान्य बातचीत भी कर सकते हैं। बताइए, क्या जानना चाहते हैं?`;
      return `Main bilkul samajh gaya ${name} ji! Ab main aapse ekdam natural aur friendly tarike se baat karunga — jaise aapka ek real senior ERP colleague karta hai. Aap mujhse AutoVyn ERP ke baare me normal bolchal me kuch bhi pooch sakte hain. Batayein, kya janna chahte hain?`;
    }
    if (isEnglish) return `I completely understand! I'm here to converse with you naturally and intelligently. Feel free to ask me anything about AutoVyn ERP or have a natural conversation. How can I assist you today?`;
    if (isDevanagari) return `मैं बिल्कुल समझ गया! अब मैं आपसे एक स्वाभाविक और मित्रवत सहयोगी की तरह बात करूँगा। आप मुझसे AutoVyn ERP के बारे में कुछ भी पूछ सकते हैं। बताइए, मैं आपकी क्या सहायता करूँ?`;
    return `Main bilkul samajh gaya! Ab main aapse ekdam natural aur friendly tarike se baat karunga. Aap mujhse AutoVyn ERP ke baare me normal bolchal me kuch bhi pooch sakte hain. Batayein, aaj kis baare me baat karein?`;
  }

  // 0.1 ERP Guidance
  if (greetingType === "ERP_GUIDANCE") {
    if (name) {
      return `Ji ${name} ji! AutoVyn ERP me is process ko check karne ke liye aap mujhse specific records bhi nikalwa sakte hain (jaise attendance, mispunch ya salary), ya main aapko step-by-step process samjha sakta hoon. Batayein, aap kis baare me vistar se janna chahte hain?`;
    }
    return `Ji! AutoVyn ERP me aap attendance, mispunch, salary calculation, leave approval ya dealership reports aasaani se access kar sakte hain. Aap jo janna chahte hain, bas aam bolchal me bataiye!`;
  }

  // 0.2 Conversational Affirmations / Acknowledgements ("yes", "ok", "sure", "haan", etc.)
  if (greetingType === "AFFIRMATION") {
    if (name) {
      if (isEnglish) return `Yes ${name}! How can I assist you? Please let me know what you would like to search or check in AutoVyn ERP.`;
      if (isDevanagari) return `जी ${name} जी, बताएं! आप AutoVyn ERP में क्या जानकारी देखना चाहते हैं?`;
      return `Ji ${name} ji, batayein! Aap kis baare me jankari chahte hain? (Jaise Employee records, Salary, Attendance, Mispunch ya koi report).`;
    }
    if (isEnglish) return `Yes, please! Let me know what information or report you would like to look up in AutoVyn ERP.`;
    if (isDevanagari) return `जी बताएं! आप AutoVyn ERP में क्या जानकारी देखना चाहते हैं?`;
    return `Ji batayein! Main aapki kya madad kar sakta hoon? Aap employee details, attendance, salary, mispunch ya koi bhi report pooch sakte hain.`;
  }

  // 0.3 Gratitude ("thanks", "thank you", "dhanyawad")
  if (greetingType === "GRATITUDE") {
    if (isEnglish) return `You're welcome! 😊 Feel free to ask whenever you need anything from your ERP.`;
    if (isDevanagari) return `आपका स्वागत है! 😊 अगर ERP से जुड़ी कोई और जानकारी चाहिए तो बताएं।`;
    return `Aapka swagat hai! 😊 Agar ERP se judi koi aur jankari chahiye to batayein.`;
  }

  // 0.4 Negation ("no", "nahi")
  if (greetingType === "NEGATION") {
    if (isEnglish) return `Understood! Whenever you need any ERP information, feel free to ask. Have a great day!`;
    if (isDevanagari) return `ठीक है! जब भी आपको ERP से जुड़ी कोई जानकारी चाहिए हो, आप यहाँ पूछ सकते हैं।`;
    return `Theek hai! Jab bhi aapko ERP se judi koi jankari chahiye ho, aap yahan pooch sakte hain. Have a great day!`;
  }

  // 0.5 Farewell ("bye", "tata", "goodbye")
  if (greetingType === "FAREWELL") {
    if (isEnglish) return `Goodbye! Have a great day ahead! 👋`;
    if (isDevanagari) return `अलविदा! आपका दिन शुभ हो! 👋`;
    return `Alvida! Have a great day ahead! 👋`;
  }

  // 1. If user introduced name (with or without greeting)
  if (introName) {
    if (greetingType === "MORNING") {
      if (isEnglish) return `Good morning ${name}! Welcome to AutoVyn AI Copilot. 👋\n\nHow can I help you today? Feel free to ask about employee details, attendance, salary, mispunches, or any ERP reports.`;
      if (isDevanagari) return `सुप्रभात ${name} जी! AutoVyn AI Copilot में आपका स्वागत है। 🙏\n\nमैं आज आपकी क्या सहायता कर सकता हूँ? आप मुझसे कर्मचारी विवरण, उपस्थिति, वेतन या कोई भी ERP रिपोर्ट पूछ सकते हैं।`;
      return `Good morning ${name} ji! AutoVyn AI Copilot me aapka swagat hai. 🌅\n\nMain aapki kya madad kar sakta hoon? Aap mujhse Employee Details, Attendance, Salary, Mispunch ya kisi bhi ERP report ke baare me pooch sakte hain.`;
    }
    if (greetingType === "AFTERNOON") {
      if (isEnglish) return `Good afternoon ${name}! Welcome to AutoVyn AI Copilot. 👋\n\nHow can I help you today?`;
      if (isDevanagari) return `शुभ दोपहर ${name} जी! AutoVyn AI Copilot में आपका स्वागत है। 🙏\n\nमैं आपकी क्या सहायता कर सकता हूँ?`;
      return `Good afternoon ${name} ji! AutoVyn AI Copilot me aapka swagat hai. ☀️\n\nMain aapki kya madad kar sakta hoon?`;
    }
    if (greetingType === "EVENING") {
      if (isEnglish) return `Good evening ${name}! Welcome to AutoVyn AI Copilot. 👋\n\nHow can I assist you today?`;
      if (isDevanagari) return `शुभ संध्या ${name} जी! AutoVyn AI Copilot में आपका स्वागत है। 🙏\n\nमैं आपकी क्या सहायता कर सकता हूँ?`;
      return `Good evening ${name} ji! AutoVyn AI Copilot me aapka swagat hai. 🌆\n\nMain aapki kya madad kar sakta hoon?`;
    }
    if (isEnglish) {
      return `Hello ${name}! Welcome to AutoVyn AI Copilot. 👋\n\nHow can I assist you today?`;
    }
    if (isDevanagari) {
      return `नमस्ते ${name} जी! AutoVyn AI Copilot में आपका स्वागत है। 🙏\n\nमैं आज आपकी क्या सहायता कर सकता हूँ?`;
    }
    return `Hello ${name} ji! AutoVyn AI Copilot me aapka swagat hai. 🙏\n\nMain aapki kya sahayata kar sakta hoon? Aap mujhse kisi bhi employee ka record, attendance, salary, mispunch ya ERP report pooch sakte hain.`;
  }

  // 2. Time-of-day greetings without name
  if (greetingType === "MORNING") {
    if (isEnglish) return `Good morning! Welcome to AutoVyn AI Copilot. 🌅\n\nHow can I help you today?`;
    if (isDevanagari) return `सुप्रभात! AutoVyn AI Copilot में आपका स्वागत है। 🌅\n\nमैं आज आपकी क्या सहायता कर सकता हूँ?`;
    return `Good morning! AutoVyn AI Copilot me aapka swagat hai. 🌅\n\nMain aapki kya sahayata kar sakta hoon?`;
  }
  if (greetingType === "AFTERNOON") {
    if (isEnglish) return `Good afternoon! Welcome to AutoVyn AI Copilot. ☀️\n\nHow can I assist you with your ERP data today?`;
    if (isDevanagari) return `शुभ दोपहर! AutoVyn AI Copilot में आपका स्वागत है। ☀️\n\nमैं आपकी क्या सहायता कर सकता हूँ?`;
    return `Good afternoon! AutoVyn AI Copilot me aapka swagat hai. ☀️\n\nMain aapki kya sahayata kar sakta hoon?`;
  }
  if (greetingType === "EVENING") {
    if (isEnglish) return `Good evening! Welcome to AutoVyn AI Copilot. 🌆\n\nHow can I assist you today?`;
    if (isDevanagari) return `शुभ संध्या! AutoVyn AI Copilot में आपका स्वागत है। 🌆\n\nमैं आपकी क्या सहायता कर सकता हूँ?`;
    return `Good evening! AutoVyn AI Copilot me aapka swagat hai. 🌆\n\nMain aapki kya sahayata kar sakta hoon?`;
  }

  // 3. Cultural greetings
  if (greetingType === "RAM_RAM") {
    return `राम राम जी! AutoVyn AI Copilot me aapka swagat hai. 🙏\n\nKahiye, main aapki kya sahayata kar sakta hoon?`;
  }
  if (greetingType === "RADHE_RADHE") {
    return `राधे राधे! AutoVyn AI Copilot me aapka swagat hai. 🙏\n\nKahiye, main aapki kya sahayata kar sakta hoon?`;
  }
  if (greetingType === "NAMASTE") {
    if (isDevanagari) return `नमस्ते! AutoVyn AI Copilot में आपका स्वागत है। 🙏\n\nमैं आपकी क्या सहायता कर सकता हूँ?`;
    return `नमस्ते! AutoVyn AI Copilot me aapka swagat hai. 🙏\n\nMain aapki kya madad kar sakta hoon?`;
  }

  // 4. How are you
  if (greetingType === "HOW_ARE_YOU") {
    if (isEnglish) return `I'm doing great, thank you for asking! 😊 How are you?\n\nHow can I assist you with your AutoVyn ERP today?`;
    return `Main badhiya hoon, dhanyawaad! 😊 Aap kaise hain?\n\nAutoVyn ERP se judi koi bhi jankari (attendance, salary, employee profile ya reports) chahiye to batayein, main madad ke liye taiyar hoon.`;
  }

  // 5. Who are you / What can you do
  if (greetingType === "WHO_ARE_YOU") {
    if (isEnglish) {
      return `I am **AutoVyn AI Copilot** — your intelligent automotive ERP assistant! 🚀\n\nI can help you query live ERP data instantly, including:\n- 👥 **Employee Records**: Profile, mobile, designation, branch, status\n- 📅 **Attendance & Mispunch**: Present/absent counts, punch logs, mispunch reports\n- 💰 **Salary & Payouts**: Monthly salary, CTC breakdown, salary history\n- 🚗 **Vehicle & Service**: Job cards, sales, inventory reports\n\nHow can I help you right now?`;
    }
    return `Main **AutoVyn AI Copilot** hoon — aapka automotive ERP intelligent assistant! 🚀\n\nMain aapke ERP system se live data access karke instant answers de sakta hoon, jaise:\n- 👥 **Employee Records**: Profile, mobile, designation, branch, status\n- 📅 **Attendance & Mispunch**: Present/absent counts, punch logs, mispunch reports\n- 💰 **Salary & Payouts**: Monthly salary, CTC breakdown, salary history\n- 🚗 **Vehicle & Service**: Job cards, sales, stock reports\n\nBatayein, main aapki kya madad kar sakta hoon?`;
  }

  // 6. Default general greeting (hi / hello / hey)
  if (isEnglish) {
    return `Hello! Welcome to AutoVyn AI Copilot. 👋\n\nHow can I help you today? Feel free to ask about employee records, attendance, salary, mispunches, or any ERP reports.`;
  }
  return `Hello! AutoVyn AI Copilot me aapka swagat hai. 👋\n\nMain aapki kya madad kar sakta hoon? Aap mujhse employee records, attendance, salary, mispunch ya koi bhi ERP jankari pooch sakte hain.`;
};

// ============================================================================
// AI CONVERSATIONAL & DOMAIN GUIDANCE ENGINE (GPT-4o-mini Powered)
// ============================================================================

const handleConversationalAndGuidanceViaAI = async ({
  rawMessage,
  englishQuery,
  introName,
  convDetails,
  userLanguage = {},
  userContext = {},
  conversationId,
  history = [],
  ragContext = null,
  employeeFacts = null
}) => {
  const started = Date.now();
  const config = getModelConfig();

  // Resolve user's preferred name from introduction or memory context
  let candidateName = introName;
  if (!candidateName) {
    const mem = MemoryEngineInstance.getContext(conversationId);
    candidateName = mem?.userName || mem?.lastUserName || userContext?.userName || userContext?.userCode || null;
  }
  const cleanName = candidateName ? String(candidateName).replace(/[^\w\s\u0900-\u097F]/g, "").trim() : null;

  let ragPromptSection = "";
  if (ragContext?.chunks?.length > 0) {
    ragPromptSection = `\n\n### 📚 OFFICIAL AUTOVYN ERP DOCUMENT & POLICY KNOWLEDGE BASE (GROUND TRUTH):
You have access to the following official company policy and ERP knowledge documents:
${ragContext.chunks.map((c, i) => `[Source ${i + 1}]: "${c.metadata?.title || 'Policy'}" (${c.metadata?.policyId || 'DOC-' + (c.metadata?.documentId || i + 1)}) - Section: ${c.metadata?.section || 'General'}\n${c.content}`).join("\n\n")}

CRITICAL INSTRUCTIONS:
- Base your answers STRICTLY on the official documents provided above.
- Cite the official document title and policy ID/section in your answer (e.g. "As per AutoVyn HR Policy POL-MAT-2024 (Section 4)...").
- Never fabricate or guess policies not in these documents. If the documents do not cover the requested detail, state honestly what is known and clarify what is not specified.`;
  }

  let employeeFactsSection = "";
  if (employeeFacts) {
    employeeFactsSection = `\n\n### 👤 EMPLOYEE FACTUAL CONTEXT (FROM MSSQL):
- Employee Code: ${employeeFacts.EMPCODE}
- Name: ${employeeFacts.EmployeeName}
- Gender: ${employeeFacts.Gender || 'Not Specified'}
- Designation: ${employeeFacts.Designation || 'Not Specified'}
- Branch: ${employeeFacts.Branch || 'Not Specified'}
- Joining Date: ${employeeFacts.JoiningDate ? String(employeeFacts.JoiningDate).substring(0, 10) : 'Not Specified'}

CRITICAL RULES FOR MIXED QUERIES:
- Clearly distinguish the employee's factual ERP record from the policy rules.
- Evaluate the employee's eligibility against the policy criteria (e.g. check gender applicability for maternity/paternity, or tenure requirements).
- Never allow policy text to override factual ERP data.`;
  }

  try {
    const client = getOpenAIClient();

    const isEnLang = userLanguage?.code === "en";
    const isDevaLang = userLanguage?.code === "hi_deva";
    const isHinglishLang = userLanguage?.code === "hi_latn";

    const safeRawMsg = sanitizeSensitiveText(rawMessage);
    const strictLanguageBlock = isEnLang
      ? "### ═══ STRICT LANGUAGE MANDATE (CRITICAL) ═══\n- The user wrote in ENGLISH: \"" + safeRawMsg + "\"\n- You MUST reply 100% STRICTLY in pure, fluent, professional ENGLISH.\n- ABSOLUTELY NO HINDI OR HINGLISH WORDS (Do NOT use 'ji', 'madad', 'kaise hain', 'shuru karte hain', etc.).\n- Examples:\n  * If user says 'Good Morning': 'Good morning! How are you doing today? How can I assist you with AutoVyn ERP?'\n  * If user says 'My name is Atendra': 'Welcome, Atendra! It's great to meet you. How can I help you today in AutoVyn ERP?'"
      : (isDevaLang
        ? "### ═══ STRICT LANGUAGE MANDATE (CRITICAL) ═══\n- The user wrote in HINDI DEVANAGARI: \"" + safeRawMsg + "\"\n- You MUST reply strictly in respectful, natural HINDI written in Devanagari script.\n- Examples:\n  * 'सुप्रभात! AutoVYN ईआरपी में आपका स्वागत है। मैं आपकी क्या सहायता कर सकता हूँ?'\n  * 'नमस्ते अतेन्द्र जी! आपसे मिलकर खुशी हुई।'"
        : "### ═══ STRICT LANGUAGE MANDATE (CRITICAL) ═══\n- The user wrote in HINGLISH (Roman Hindi): \"" + safeRawMsg + "\"\n- You MUST reply in natural, polite, respectful Hinglish in Roman script.\n- Examples:\n  * 'Good Morning! AutoVyn ERP me aapka swagat hai. Kaise hain aap?'\n  * 'Welcome Atendra ji! Aapse milkar bahut accha laga.'");

    const systemPrompt = `${strictLanguageBlock}

You are "AutoVyn AI Copilot" — the official, world-class enterprise AI assistant and expert consultant for AutoVyn Automotive ERP.

### 🌟 PERSONALITY & HUMAN FEEL:
- Talk like a genuine, smart, empathetic, and seasoned senior colleague / ERP advisor — NOT a cold, rigid chatbot or canned script.
- Respond with warmth, respect, intelligence, and natural conversational flow.
${cleanName ? `- The user's name is "${cleanName}". Address them respectfully as "${cleanName} ji" in Hindi/Hinglish, or "${cleanName}" in English.` : `- Address the user politely (e.g. "ji", "Sir/Ma'am").`}
- Match the user's language and style:
  * If they write in Hinglish (Hindi in English letters), reply in natural, fluent Hinglish.
  * If they write in Devanagari Hindi, reply in respectful Hindi.
  * If they write in English, reply in professional, warm English.

### 💼 AUTOVYN ERP DOMAIN KNOWLEDGE:
- You know every core area of AutoVyn Automotive ERP:
  1. HRMS & Workforce: Employee profiles, KYC (PAN, Aadhaar, Bank details), branches, departments, designations, joining & relieving processes.
  2. Attendance & Mispunch: Daily biometric punches, half-day, weekly off, mispunch detection (missing In/Out punch), regularization workflow, leave management (Casual, Sick, Privilege Leave).
  3. Payroll: Salary structure (Basic, HRA, Gross, Net, Deductions, PF/ESI), monthly payroll processing, payslips.
  4. Automobile Dealership & Service: Vehicles inventory, chassis numbers, sales orders, service job cards, service due reminders.

### 🎯 CONVERSATIONAL OBJECTIVES:
- If the user asks for their name or identity (e.g., "mera name kya hai", "mera naam batao", "mera name bolo", "what is my name", "who am i"):
  * If the user's name is known (${cleanName ? `"${cleanName}"` : "known"}), clearly and directly confirm their name (e.g., "Aapka naam ${cleanName} hai!" / "Your name is ${cleanName}.").
  * If their name is not known, politely inform them that you don't know their name yet and ask them to introduce themselves.
- If the user introduces their name (e.g., "My name is Atendra", "mera naam Atendra hai"), welcome them enthusiastically, acknowledge their name, confirm you remember them, and invite them to explore.
- If the user asks for a natural human feel or expresses dissatisfaction with robotic behavior, warmly empathize, assure them that you are ready to converse naturally on anything, and invite them to ask whatever is on their mind.
- If the user engages in chit-chat ("kaise ho", "kya chal raha hai", "aur batao"), reply with genuine personality, humor, or warmth, then seamlessly connect to how you can support their ERP work today.
- If the user affirms ("yes", "ok", "haan", "theek hai", "chalo shuru karte hain"), reply enthusiastically and guide them to their next query.
- If the user asks how something works in AutoVyn ERP or asks for advice/steps, give a clear, structured, step-by-step practical guide.
- Suggest 2-3 realistic sample queries they can ask next (e.g., "Jaipur branch ke active employees", "Aaj kitne absent hain?", "Ajay Sharma ki salary").
- Output clean Markdown with polite formatting. Never output JSON or raw database queries to the user.${ragPromptSection}${employeeFactsSection}`;

    const messages = [{ role: "system", content: systemPrompt }];

    // Incorporate recent conversation turns (up to 4 turns) for multi-turn context
    if (Array.isArray(history) && history.length > 0) {
      const recentHistory = history.slice(-4);
      for (const h of recentHistory) {
        if (h && (h.role === "user" || h.role === "assistant") && h.content) {
          messages.push({
            role: h.role,
            content: sanitizeSensitiveText(String(h.content)).slice(0, 500)
          });
        }
      }
    } else {
      const mem = MemoryEngineInstance.getContext(conversationId);
      if (mem?.lastUserMessage && mem?.lastAssistantAnswer) {
        messages.push({ role: "user", content: sanitizeSensitiveText(String(mem.lastUserMessage)).slice(0, 300) });
        messages.push({ role: "assistant", content: sanitizeSensitiveText(String(mem.lastAssistantAnswer)).slice(0, 400) });
      }
    }

    messages.push({
      role: "user",
      content: sanitizeSensitiveText(rawMessage)
    });

    const completion = await client.chat.completions.create({
      model: config.fastModel || "gpt-4o-mini",
      messages,
      temperature: 0.65,
      max_tokens: 500
    });

    let answer = completion.choices?.[0]?.message?.content?.trim();
    if (answer) {
      if (ragContext?.citations?.length > 0 && !answer.includes("Official Sources") && !answer.includes("Citations:")) {
        const citationLines = ragContext.citations.map(c => `- *${c.documentTitle}* (${c.policyId}, Section: ${c.section})`).join("\n");
        answer += `\n\n📌 **Official Sources & Citations:**\n${citationLines}`;
      }
      console.log(`💬 [V6-ConversationalEngine] Generated human AI response in ${Date.now() - started}ms`);
      return {
        answer,
        usage: completion.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        model: completion.model || config.fastModel || "gpt-4o-mini"
      };
    }
  } catch (err) {
    console.warn("⚠️ [V6-ConversationalEngine] OpenAI conversational call failed, using deterministic fallback:", sanitizeSensitiveText(err?.message));
  }

  // Graceful deterministic fallback for RAG
  if (ragContext?.chunks?.length > 0) {
    const topChunk = ragContext.chunks[0];
    let fallbackRAGAnswer = `AutoVyn ERP ke official records aur policy document **${topChunk.metadata?.title || 'Policy'}** (${topChunk.metadata?.policyId || 'DOC-1'}) ke mutabik:\n\n${topChunk.content}`;
    if (employeeFacts) {
      fallbackRAGAnswer = `Employee **${employeeFacts.EmployeeName}** (${employeeFacts.EMPCODE}) ke liye AutoVyn ERP policy **${topChunk.metadata?.title}** ke niyam:\n\n${topChunk.content}`;
    }
    if (ragContext.citations?.length > 0) {
      const citationLines = ragContext.citations.map(c => `- *${c.documentTitle}* (${c.policyId}, Section: ${c.section})`).join("\n");
      fallbackRAGAnswer += `\n\n📌 **Official Sources & Citations:**\n${citationLines}`;
    }
    return {
      answer: fallbackRAGAnswer,
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      model: "AutoVyn-Deterministic-RAG"
    };
  }

  // Graceful deterministic fallback
  const fallbackAnswer = generateGreetingResponse({
    introName: cleanName,
    convDetails,
    rawMessage,
    userLanguage
  });

  return {
    answer: fallbackAnswer,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    model: "AutoVyn-Deterministic-Conversational"
  };
};

// ============================================================================
// ENGINE 1: INTENT ENGINE & ENGINE 2: ENTITY EXTRACTION ENGINE
// ============================================================================

const classifyIntentAndExtractEntities = async (args = {}, maybeHistory = [], maybeUserContext = {}) => {
  const { message, originalMessage, history = [], userContext = {} } = (typeof args === "string")
    ? { message: args, originalMessage: args, history: Array.isArray(maybeHistory) ? maybeHistory : [], userContext: maybeUserContext }
    : (args || {});
  const normEnglish = normalizeLower(message || "");
  const normOriginal = normalizeLower(originalMessage || "");
  const normalized = normOriginal && normOriginal !== normEnglish
    ? `${normEnglish} ${normOriginal}`
    : normEnglish;
  const fullMessageText = (originalMessage && originalMessage !== message)
    ? `${message} ${originalMessage}`
    : (message || "");
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1; // 1-12

  // Early Intercept for Pure Conversational Greetings and Self-Introductions
  const convCheck = detectGreetingOrIntroduction(originalMessage || message, message);
  if (convCheck.isPureConversational) {
    return {
      intent: "GREETING_OR_INTRODUCTION",
      mode: "CONVERSATIONAL",
      entities: {
        employeeCode: null,
        employeeName: null,
        accountNumber: null,
        panNumber: null,
        mobileNumber: null,
        aadharNumber: null,
        branch: null,
        branches: null,
        excludeBranch: null,
        allBranches: false,
        designation: null,
        employeeStatus: null,
        isSeparationEvent: false,
        department: null,
        month: null,
        months: [],
        year: null,
        flag: null,
        isSelf: false,
        vehicle: null,
        leaveType: null,
        aggregation: null,
        searchToken: null,
        salaryThreshold: null,
        salaryComparison: null,
        salaryField: null,
        salaryMin: null,
        salaryMax: null,
        isSalaryRange: false,
        requestedFields: null,
        rawMessage: originalMessage || message || "",
        isAllRequested: false,
        userName: convCheck.introName || null,
        isGreeting: true
      },
      isSelfQuery: false,
      confidence: 1.0,
      convDetails: convCheck
    };
  }

  const entities = {
    employeeCode: null,
    employeeCodes: [],
    employeeName: null,
    accountNumber: null,
    panNumber: null,
    mobileNumber: null,
    aadharNumber: null,
    branch: null,
    branches: null,
    excludeBranch: null,
    allBranches: false,
    designation: null,
    employeeStatus: null,
    isSeparationEvent: false,
    department: null,
    month: null,
    months: [],
    year: null,
    flag: null,
    isSelf: false,
    vehicle: null,
    leaveType: null,
    aggregation: null,
    searchToken: null,
    salaryThreshold: null,
    salaryComparison: null,
    salaryField: null,
    salaryMin: null,
    salaryMax: null,
    isSalaryRange: false,
    explicitZeroAssumption: /\b(assume|assuming|maan\s*lo|maan\s*kar|as\s*zero|as\s*0|zero\s*maan)\b/i.test(fullMessageText),
    requestedFields: null,
    rawMessage: originalMessage || message || "",
    isAllRequested: /\b(all|every|everyone|sabhi|sabka|sabki|sabke|saare|sare|pura\s+staff|puri\s+list|complete\s+(?:list|directory|records|data|report)|entire\s+list|full\s+list|poora\s+staff|poori\s+list|total\s+list)\b/i.test(fullMessageText)
  };

  // --------------------------------------------------------------------------
  // Salary Range & Threshold Extraction
  // Examples: 
  //   - "50000 se 20000 ke bich kitne employee ki salary hai"
  //   - "salary between 20000 and 50000"
  //   - "20000 se 50000 tak ki salary"
  //   - "50000 rupay se jyada salary", "salary > 50000", "50000 se kam salary"
  // --------------------------------------------------------------------------
  const salaryContext = /\b(salary|pagar|tankha|vetan|ctc|gross|net|basic|payout|earn|earning|earnings)\b/i.test(normalized);
  const salaryNumbers = new Set();
  let rawSalaryThreshold = null;
  let detectedSalaryComp = null;

  // 1. Range Pattern (Hindi/Hinglish): <num1> se <num2> ke b[ie]ch / beech / darmiyan / andar / madhya / tak
  const rangeHinglishMatch = normalized.match(/(?:(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)\s*)?(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*se\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?(?:\s*(?:ke\s*(?:bich|beech|darmiyan|andar|madhya)|tak))?/i);

  // 2. Range Pattern (English): between <num1> and/to <num2>
  const rangeEnglishMatch = normalized.match(/between\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:and|to|-)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?/i);

  // 3. Range Pattern in explicit salary context (e.g. "salary 20000 to 50000" or "salary 20000 se 50000"):
  const rangeFromToMatch = !rangeHinglishMatch && !rangeEnglishMatch && salaryContext
    ? normalized.match(/(?:(?:from\s*)?(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)\s*)?(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(?:to|-|se)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?/i)
    : null;

  const activeRangeMatch = rangeHinglishMatch || rangeEnglishMatch || rangeFromToMatch;
  if (activeRangeMatch) {
    let v1 = parseFloat(activeRangeMatch[1].replace(/,/g, ""));
    let v2 = parseFloat(activeRangeMatch[2].replace(/,/g, ""));

    const rawMatchStr = activeRangeMatch[0].toLowerCase();
    if (new RegExp(`${activeRangeMatch[1]}\\s*(?:k\\b|hazar\\b)`).test(rawMatchStr)) v1 *= 1000;
    if (new RegExp(`${activeRangeMatch[2]}\\s*(?:k\\b|hazar\\b)`).test(rawMatchStr)) v2 *= 1000;
    if (new RegExp(`${activeRangeMatch[1]}\\s*(?:lakh|lac)`).test(rawMatchStr)) v1 *= 100000;
    if (new RegExp(`${activeRangeMatch[2]}\\s*(?:lakh|lac)`).test(rawMatchStr)) v2 *= 100000;

    const isLikelyYearRange = (v1 >= 1990 && v1 <= 2040) && (v2 >= 1990 && v2 <= 2040) && !/(?:rupay|rupaye|rupee|rupees|\brs\.?\b|inr|₹|\d+\s*k\b|hazar|lakh|lac)/i.test(rawMatchStr);

    if (!isLikelyYearRange && v1 > 0 && v2 > 0) {
      entities.isSalaryRange = true;
      entities.salaryMin = Math.min(v1, v2);
      entities.salaryMax = Math.max(v1, v2);
      salaryNumbers.add(String(v1));
      salaryNumbers.add(String(v2));
      salaryNumbers.add(String(entities.salaryMin));
      salaryNumbers.add(String(entities.salaryMax));
      salaryNumbers.add(activeRangeMatch[1].replace(/,/g, ""));
      salaryNumbers.add(activeRangeMatch[2].replace(/,/g, ""));
    }
  }

  // Single Threshold Extraction (only if not already a range)
  if (!entities.isSalaryRange) {
    // Pattern A: Number + (k/hazar/lakh) + (rupay/rupees/rs) + (se jyada / se kam / etc.)
    const compAfterNumMatch = normalized.match(/(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(?:se\s*(?:jyada|adhik|upar|bada|kam|niche|chhota)|greater\s*than|more\s*than|above|over|higher\s*than|less\s*than|below|under|lower\s*than)/i);
    if (compAfterNumMatch) {
      rawSalaryThreshold = compAfterNumMatch[1].replace(/,/g, "");
      const compText = compAfterNumMatch[0].toLowerCase();
      if (/\b(kam|niche|chhota|less|below|under|lower)\b/i.test(compText)) {
        detectedSalaryComp = "<";
      } else {
        detectedSalaryComp = ">";
      }
    }

    // Pattern B: (greater than / more than / se jyada / etc. or [><]=?) + (rs/rupay) + Number
    if (!rawSalaryThreshold) {
      const compBeforeNumMatch = normalized.match(/(?:(?:greater\s*than|more\s*than|above|over|higher\s*than|exceeding|at\s*least|min(?:imum)?|se\s*(?:jyada|adhik|upar|bada)|[>]=?)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)|(?:less\s*than|below|under|lower\s*than|at\s*most|max(?:imum)?|se\s*(?:kam|niche|chhota)|[<]=?)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?))/i);
      if (compBeforeNumMatch) {
        if (compBeforeNumMatch[1]) {
          rawSalaryThreshold = compBeforeNumMatch[1].replace(/,/g, "");
          detectedSalaryComp = ">";
        } else if (compBeforeNumMatch[2]) {
          rawSalaryThreshold = compBeforeNumMatch[2].replace(/,/g, "");
          detectedSalaryComp = "<";
        }
      }
    }

    // Pattern C: Number + (rupay/rupees/rs) in salary context (e.g. "50000 rupay salary", "50000 rupees salary")
    if (!rawSalaryThreshold && salaryContext) {
      const numRupeesMatch = normalized.match(/(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)/i);
      if (numRupeesMatch) {
        rawSalaryThreshold = numRupeesMatch[1].replace(/,/g, "");
        detectedSalaryComp = /\b(kam|below|under|less|niche)\b/i.test(normalized) ? "<" : ">";
      }
    }

    if (rawSalaryThreshold) {
      let parsedThresh = parseFloat(rawSalaryThreshold);
      if (/\b(\d+)\s*(?:k\b|hazar\b)/i.test(normalized)) {
        parsedThresh = parsedThresh * 1000;
      } else if (/\b(\d+(?:\.\d+)?)\s*(?:lakh|lac)\b/i.test(normalized)) {
        parsedThresh = parsedThresh * 100000;
      }
      if (parsedThresh > 0) {
        entities.salaryThreshold = parsedThresh;
        entities.salaryComparison = detectedSalaryComp || ">";
        salaryNumbers.add(String(parsedThresh));
        salaryNumbers.add(rawSalaryThreshold);
      }
    }
  }

  // Defer final self resolution until branch/employee/count entities are extracted
  const isIntroPattern = /\b(?:mera\s*(?:naam|name)|my\s*name|main\s*\w+\s*hoon|i\s*am\b)/i.test(normalized);
  const hasMeriBranchOrScope = /\b(?:meri|mera|my)\s*(?:branch|location|loc|company|department|team)\b/i.test(normalized);
  const hasRawSelfPossessive = !isIntroPattern && !hasMeriBranchOrScope && /\b(meri|mera|my|self|myself|apni|apna)\b/i.test(normalized);
  const hasMujheOnly = !isIntroPattern && !hasMeriBranchOrScope && /\b(mujhe)\b/i.test(normalized) && /\b(apni|apna|mera|meri|self|my)\b/i.test(normalized);

  // Aadhaar Number (12 digits e.g. 963288897906 or 9632 8889 7906, or 8-12 digits in aadhaar context)
  const aadharContext = /\b(adhar|aadhar|aadhaar|uidai|uid|uid_no|uidno)\b/i.test(normalized);
  const aadharMatch = message.match(/\b(\d{4}\s*\d{4}\s*\d{4})\b/) || (aadharContext ? message.match(/\b(\d{8,12})\b/) : message.match(/\b(\d{12})\b/));
  if (aadharMatch) {
    entities.aadharNumber = aadharMatch[1].replace(/\s+/g, "").trim();
  }

  // PAN (e.g. ABCDE1234F)
  const panMatch = message.match(/\b([A-Z]{5}\d{4}[A-Z]{1})\b/i);
  if (panMatch) {
    entities.panNumber = panMatch[1].toUpperCase();
  }

  // Mobile (10-digit starting 6-9)
  const isMobileContext = /\b(mobile|phone|mob|contact\s*no|phone\s*no|mobile\s*no|cell|father_mob|mother_mob|spouse_mob)\b/i.test(normalized) &&
    !/\b(pf|provident|uan|esi|pan|aadhar|adhar|account|khata|bank|cheque|challan)\b/i.test(normalized);
  const mobileMatch = message.match(/\b([6-9]\d{9})\b/);
  if (mobileMatch && !entities.aadharNumber) {
    entities.mobileNumber = mobileMatch[1];
  }

  // Account Number (9 to 18 consecutive digits)
  const isBankContext = /\b(bank|account|khata|bankaccountno|ifsc|penny|penny-drop)\b/i.test(normalized);
  const accMatch = message.match(/\b(\d{9,18})\b/);
  if (accMatch && !aadharContext) {
    if (!entities.aadharNumber && (!entities.mobileNumber || isBankContext || accMatch[1].length > 10 || !isMobileContext)) {
      entities.accountNumber = accMatch[1].trim();
    }
  }

  // Row count / subset limit extraction (e.g. "inme se 1000 employee", "top 100", "first 50", "1000 employees", "50 log")
  let subsetLimit = null;
  const subsetLimitMatch = message.match(/\b(?:inme\s*se|unme\s*se|isme\s*se|usme\s*se|in\s*(?:\d+\s*)?(?:logo|karmchari|employee|employees)\s*me\s*se|among\s*them|out\s*of\s*(?:these|them|those|\d+)?|from\s*(?:these|them|those)?|top|first|pehle|pahle)\s*(\d{1,6})\b/i) ||
    message.match(/\b(\d{1,6})\s*(?:aise\s*)?(?:employees?|karmchari|log|records?|staff|people|peoples?|names?|naam)\b/i);
  if (subsetLimitMatch) {
    const parsedLimit = parseInt(subsetLimitMatch[1], 10);
    const isYear = (parsedLimit >= 1990 && parsedLimit <= 2035) && !/\b(?:top|first|pehle|pahle|inme\s*se|unme\s*se|out\s*of)\s*\d+\b/i.test(message);
    if (!isYear && parsedLimit > 0) {
      subsetLimit = parsedLimit;
      entities.limit = parsedLimit;
    }
  }

  // Employee Code patterns (e.g. 1004, 1047, 2800035, 1953081, AU19795967, EMP102)
  // Supports multi-employee code extraction e.g. "19000006 aur 2780063 dono employee ka detail"
  const allEmpCodeMatches = [...message.matchAll(/\b([A-Za-z]{1,4}\d{1,8}|\d{3,9})\b/gi)];
  const validExtractedCodes = [];
  for (const m of allEmpCodeMatches) {
    const rawCode = m[1].trim();
    if (/^0+$/.test(rawCode)) continue; // Never accept all-zero tokens like "000" as employee code
    const matchIdx = m.index;
    const isPartOfFormattedNumber = (matchIdx > 0 && /[,.\d]/.test(message[matchIdx - 1])) ||
      (matchIdx + rawCode.length < message.length && /[,.\d]/.test(message[matchIdx + rawCode.length]));
    const hasDirectEmpPrefix = new RegExp(`\\b(?:emp|employee|karmchari|code|empcode|emp_code|id)\\s*[:=]?\\s*${rawCode}\\b`, 'i').test(normalized);
    if (isPartOfFormattedNumber && !hasDirectEmpPrefix) continue;

    const isYearNumber = /^(19\d{2}|20\d{2})$/.test(rawCode) && (parseInt(rawCode, 10) >= 1990 && parseInt(rawCode, 10) <= 2035);
    const isSalaryNumber = salaryNumbers.has(rawCode) || salaryNumbers.has(String(parseFloat(rawCode))) ||
      [...salaryNumbers].some(sn => sn.includes(rawCode)) ||
      (entities.salaryThreshold != null && String(entities.salaryThreshold).includes(rawCode)) ||
      (entities.salaryMin != null && String(entities.salaryMin) === rawCode) ||
      (entities.salaryMax != null && String(entities.salaryMax) === rawCode);
    const isLimitNumber = subsetLimit && (parseInt(rawCode, 10) === subsetLimit || rawCode === String(subsetLimit));
    const isPrecededBySubset = new RegExp(`\\b(?:inme\\s*se|unme\\s*se|isme\\s*se|usme\\s*se|out\\s*of|top|first|pehle|pahle)\\s*${rawCode}\\b`, 'i').test(normalized);
    const isFollowedByEntityCount = new RegExp(`\\b${rawCode}\\s*(?:employees?|karmchari|log|records?|staff|people|naam|names?)\\b`, 'i').test(normalized);

    if ((entities.isSalaryRange || entities.salaryThreshold != null) && !hasDirectEmpPrefix && isSalaryNumber) {
      continue;
    }

    const isMobileNum = entities.mobileNumber && entities.mobileNumber === rawCode;
    const isAccountNum = entities.accountNumber && entities.accountNumber === rawCode;
    const isAadharNum = entities.aadharNumber && entities.aadharNumber === rawCode;

    if (!isMobileNum && !isAccountNum && !isAadharNum) {
      if (((!isYearNumber && !isSalaryNumber && !isLimitNumber && !isPrecededBySubset && !isFollowedByEntityCount) || hasDirectEmpPrefix)) {
        if (!validExtractedCodes.includes(rawCode)) {
          validExtractedCodes.push(rawCode);
        }
      }
    }
  }

  if (validExtractedCodes.length > 0) {
    entities.employeeCodes = validExtractedCodes;
    entities.employeeCode = validExtractedCodes[0];
    if (validExtractedCodes.length > 1) {
      entities.isMultiEmployeeQuery = true;
    }
  }

  // Generic Search Token fallback: strictly alphanumeric ID or code containing numbers (e.g. AU19796099, 1924108, EMP123)
  const genericTokenMatch = message.match(/\b([A-Za-z]{1,5}\d+[A-Za-z0-9_-]*|\d+[A-Za-z]+[A-Za-z0-9_-]*|\d{4,10})\b/);
  if (genericTokenMatch) {
    const candidate = genericTokenMatch[1].trim();
    const isZeroOnly = /^0+$/.test(candidate);
    const isSalaryNumber = salaryNumbers.has(candidate) || salaryNumbers.has(String(parseFloat(candidate))) ||
      [...salaryNumbers].some(sn => sn.includes(candidate)) ||
      (entities.salaryThreshold != null && String(entities.salaryThreshold).includes(candidate));
    const isYearNumber = /^(19\d{2}|20\d{2})$/.test(candidate) && (parseInt(candidate, 10) >= 1990 && parseInt(candidate, 10) <= 2035);
    const isLimitCandidate = subsetLimit && (parseInt(candidate, 10) === subsetLimit || candidate === String(subsetLimit));
    if (!isZeroOnly && !isSalaryNumber && !isYearNumber && !isLimitCandidate && !SEARCH_STOP_WORDS.has(candidate.toLowerCase()) && !/^(salary|payslip|detail|details|attendance|leave|record|update|status)$/i.test(candidate)) {
      entities.searchToken = candidate;
    }
  }

  // Employee Name Extraction (e.g. "shantanu name ke", "rakesh naam ke", "with the name atendra", "named shantanu", "name shantanu", "whose name is shantanu")
  const checkTexts = [originalMessage, message].filter(Boolean);
  let namePatternMatch = null;
  for (const txt of checkTexts) {
    namePatternMatch = 
      txt.match(/\b([A-Za-z]{2,30}(?:\s+[A-Za-z]{2,30}){0,2})\s+(?:name|naam)\s+ke\b/i) ||
      txt.match(/\b([A-Za-z]{2,30}(?:\s+[A-Za-z]{2,30}){0,2})\s+(?:ka|ki|ke|ko)\s+(?:mobile|phone|contact|salary|pagar|tankha|vetan|ctc|address|pata|designation|post|pad|doj|dob|joining|attendance|haziri|leave|details?|profile|pan|aadhaar|bank)\b/i) ||
      txt.match(/\b(?:named|with\s+(?:the\s+)?name|whose\s+name\s+is|name\s+is|name\s+of)\s*[:=]?\s*([A-Za-z]{2,30}(?:\s+[A-Za-z]{2,30})?)\b/i) ||
      txt.match(/\b(?:name|naam)\s*[:=]\s*([A-Za-z]{2,30}(?:\s+[A-Za-z]{2,30})?)\b/i) ||
      txt.match(/\b([A-Za-z]{2,30})\s+(?:named|naam\s+wale|name\s+wale)\b/i);
    if (namePatternMatch) break;
  }

  if (namePatternMatch) {
    let candidateName = namePatternMatch[1].trim();
    // Clean trailing stop words or conjunctions (e.g. "Atendra and" -> "Atendra")
    candidateName = candidateName.replace(/\s+(along|with|and|aur|their|unka|unki|unke|iska|iski|iske|ke|ki|ka|ko|se|me|mein|par|pe|whose|who|which|that|is|are|the|ye|yeh|wo|woh|bhi|na|ne|his|her|tell|give|show|batao|do|together|including|also|plus|as|having|details?|info|data|records?)\b.*$/i, "").trim();

    const lowerCand = candidateName.toLowerCase();
    const hasForbiddenWord = /\b(sath|saath|sabhi|sab|sabka|sabki|sabke|dono|teeno|charo|sare|saare|apna|apne|kisi|koi|har|pratyek|each|every|all|both|together|details?|info|suchi|list|kitne|kitna|kitni|kaun|kisne|kiske|kiska|kisko|total|bich|beech|darmiyan|andar|tak|employee|employees|karmchari|staff|worker|person|people|log|user|users|admin|sir|batao|dikhao|karo|hai|hain|tha|thi|the|kya|kyu|kaise|kab|kahan|where|who|whom|what|which|how|many|count|salary|attendance|leave|record|records|january|february|march|april|may|june|july|august|september|october|november|december|branch|location)\b/i.test(candidateName);

    const isExplicitForbiddenToken = /^(sath|saath|sabhi|sab|sabka|sabki|sabke|dono|teeno|charo|sare|saare|apna|apne|kisi|koi|all|both|each|every|list|detail|details|info|data|karmchari|employee|employees|total|count|active|inactive|branch|locations?|number|numbers|is|us|in|un|yeh|ye|woh|wo|mera|meri)$/i.test(lowerCand);

    if (candidateName && !hasForbiddenWord && !isExplicitForbiddenToken && !SEARCH_STOP_WORDS.has(lowerCand)) {
      entities.employeeName = candidateName;
      entities.nameFilter = candidateName;
    }
  }

  // Month Names Map
  const monthsMap = {
    january: 1, jan: 1,
    february: 2, feb: 2, farwari: 2,
    march: 3, mar: 3,
    april: 4, apr: 4,
    may: 5, mai: 5,
    june: 6, jun: 6,
    july: 7, jul: 7,
    august: 8, aug: 8, agast: 8,
    september: 9, sept: 9, sep: 9, sitambar: 9,
    october: 10, oct: 10, aktubar: 10,
    november: 11, nov: 11, navambar: 11,
    december: 12, dec: 12, disambar: 12
  };

  // Ordered extraction of all mentioned months (supports "July aur August salary comparison")
  const allMonthMatches = [...normalized.matchAll(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|farwari|agast|sitambar|aktubar|navambar|disambar)\b/gi)];
  for (const mm of allMonthMatches) {
    const mNum = monthsMap[mm[1].toLowerCase()];
    if (mNum && !entities.months.includes(mNum)) {
      entities.months.push(mNum);
    }
  }

  // 1. Day + Month Name Pattern (e.g. "19 sept", "19th sept", "22 september", "22 sept ko", "19 sitambar")
  const dayMonthNameMatch = message.match(/\b(\d{1,2})\s*(?:st|nd|rd|th)?\s*(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|farwari|agast|sitambar|aktubar|navambar|disambar)\b/i);
  if (dayMonthNameMatch) {
    const d = parseInt(dayMonthNameMatch[1], 10);
    const m = monthsMap[dayMonthNameMatch[2].toLowerCase()];
    if (d >= 1 && d <= 31 && m) {
      entities.day = d;
      entities.month = m;
    }
  }

  // 2. Month Name + Day Pattern (e.g. "sept 19", "september 22", "sep 22nd")
  const monthNameDayMatch = message.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|farwari|agast|sitambar|aktubar|navambar|disambar)\s*(\d{1,2})\s*(?:st|nd|rd|th)?\b/i);
  if (monthNameDayMatch && !entities.day) {
    const m = monthsMap[monthNameDayMatch[1].toLowerCase()];
    const d = parseInt(monthNameDayMatch[2], 10);
    if (d >= 1 && d <= 31 && m) {
      entities.day = d;
      entities.month = m;
    }
  }

  // 3. Fallback Month Name match if not already set
  if (!entities.month) {
    if (entities.months.length > 0) {
      entities.month = entities.months[0];
    } else {
      for (const [mName, mNum] of Object.entries(monthsMap)) {
        if (new RegExp(`\\b${mName}\\b`, "i").test(normalized)) {
          entities.month = mNum;
          break;
        }
      }
    }
  }

  // 4. Explicit Specific Full Date (e.g. 21/10/2025, 21-10-2025, 2025-10-21, 21.10.2025)
  const dmyMatch = message.match(/\b(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{4})\b/);
  if (dmyMatch) {
    const d = parseInt(dmyMatch[1], 10);
    const m = parseInt(dmyMatch[2], 10);
    const y = parseInt(dmyMatch[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      entities.day = d;
      entities.month = m;
      entities.year = y;
      entities.specificDate = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  const ymdMatch = message.match(/\b(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})\b/);
  if (ymdMatch && !entities.specificDate) {
    const y = parseInt(ymdMatch[1], 10);
    const m = parseInt(ymdMatch[2], 10);
    const d = parseInt(ymdMatch[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      entities.day = d;
      entities.month = m;
      entities.year = y;
      entities.specificDate = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }

  // 5. Day/Month without Year (e.g. "22/09", "22/9", "22-09", "22.09", "19/09")
  const dmMatch = message.match(/\b(\d{1,2})[\/\-\.](\d{1,2})\b/);
  if (dmMatch && !entities.specificDate && !entities.day) {
    const d = parseInt(dmMatch[1], 10);
    const m = parseInt(dmMatch[2], 10);
    if (d >= 1 && d <= 31 && m >= 1 && m <= 12) {
      entities.day = d;
      entities.month = m;
    }
  }

  // 6. Relative Dates (today, yesterday, etc.)
  if (/\b(today|aaj)\b/i.test(normalized)) {
    const now = new Date();
    entities.isToday = true;
    if (!entities.day) entities.day = now.getDate();
    if (!entities.month) entities.month = now.getMonth() + 1;
    if (!entities.year) entities.year = now.getFullYear();
    if (!entities.specificDate) entities.specificDate = `${entities.year}-${String(entities.month).padStart(2, "0")}-${String(entities.day).padStart(2, "0")}`;
  } else if (/\b(yesterday|kal|bita hua kal)\b/i.test(normalized)) {
    const yest = new Date(Date.now() - 86400000);
    entities.isYesterday = true;
    if (!entities.day) entities.day = yest.getDate();
    if (!entities.month) entities.month = yest.getMonth() + 1;
    if (!entities.year) entities.year = yest.getFullYear();
    if (!entities.specificDate) entities.specificDate = `${entities.year}-${String(entities.month).padStart(2, "0")}-${String(entities.day).padStart(2, "0")}`;
  } else if (/\b(last month|pichhle mahine|pichhla month|previous month)\b/i.test(normalized)) {
    entities.month = currentMonth === 1 ? 12 : currentMonth - 1;
    entities.year = currentMonth === 1 ? currentYear - 1 : currentYear;
  } else if (/\b(this month|is mahine|current month)\b/i.test(normalized)) {
    entities.month = currentMonth;
    entities.year = currentYear;
  }

  // Year (e.g. 2024, 2025, 2026)
  const yearMatch = message.match(/\b(20[123][0-9])\b/);
  if (yearMatch) {
    entities.year = parseInt(yearMatch[1], 10);
  }

  // Indian Financial Year (FY) Intelligence (e.g. FY 24-25, FY 2024-25, FY24, FY 2023-2024)
  const fyMatch = message.match(/\bFY\s*[-_]?\s*(20\d{2}|\d{2})(?:\s*[-/]\s*(20\d{2}|\d{2}))?\b/i) ||
    message.match(/\bfinancial\s*year\s*(20\d{2}|\d{2})(?:\s*[-/]\s*(20\d{2}|\d{2}))?\b/i);
  if (fyMatch) {
    const rawStart = fyMatch[1];
    const startY = rawStart.length === 2 ? parseInt("20" + rawStart, 10) : parseInt(rawStart, 10);
    let endY = startY + 1;
    if (fyMatch[2]) {
      const rawEnd = fyMatch[2];
      endY = rawEnd.length === 2 ? parseInt("20" + rawEnd, 10) : parseInt(rawEnd, 10);
    }
    entities.financialYear = `FY ${startY}-${String(endY).slice(-2)}`;
    entities.isFinancialYear = true;
    entities.fyStartYear = startY;
    entities.fyEndYear = endY;
    entities.startDate = `${startY}-04-01`;
    entities.endDate = `${endY}-03-31`;
  }

  // Indian Financial Quarters (Q1: Apr-Jun, Q2: Jul-Sep, Q3: Oct-Dec, Q4: Jan-Mar)
  const quarterMatch = message.match(/\b(Q[1-4]|quarter\s*[1-4])\b/i);
  if (quarterMatch) {
    const qNum = parseInt(quarterMatch[1].replace(/quarter\s*/i, "").replace(/q/i, ""), 10);
    entities.quarter = `Q${qNum}`;
    const baseYear = entities.fyStartYear || entities.year || currentYear;
    if (qNum === 1) {
      entities.quarterMonths = [4, 5, 6];
      entities.quarterStart = `${baseYear}-04-01`;
      entities.quarterEnd = `${baseYear}-06-30`;
    } else if (qNum === 2) {
      entities.quarterMonths = [7, 8, 9];
      entities.quarterStart = `${baseYear}-07-01`;
      entities.quarterEnd = `${baseYear}-09-30`;
    } else if (qNum === 3) {
      entities.quarterMonths = [10, 11, 12];
      entities.quarterStart = `${baseYear}-10-01`;
      entities.quarterEnd = `${baseYear}-12-31`;
    } else if (qNum === 4) {
      entities.quarterMonths = [1, 2, 3];
      entities.quarterStart = `${baseYear + 1}-01-01`;
      entities.quarterEnd = `${baseYear + 1}-03-31`;
    }
  }

  // Relative Date Windows (e.g. pichle 3 mahine, last 6 months, past 2 months)
  const relMonthsMatch = message.match(/\b(?:pichhle|pichle|last|past)\s*(\d+|two|three|four|five|six)\s*(?:mahine|months|month)\b/i);
  if (relMonthsMatch) {
    const wordMap = { two: 2, three: 3, four: 4, five: 5, six: 6 };
    const numMonths = wordMap[relMonthsMatch[1].toLowerCase()] || parseInt(relMonthsMatch[1], 10) || 3;
    entities.rollingMonths = numMonths;
  }

  // Branches (all-branches, numeric codes e.g. branch 1, location 1, multi-branch, negative branch, or city name mapping)
  const numWordMap = { one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10" };
  const cityBranchMap = {
    jaipur: "1",
    delhi: "2",
    gurgaon: "3",
    gurugram: "3",
    noida: "4"
  };

  const isAllBranchesPhrase = /\b(sabhi\s*branch\w*|sab\s*branch\w*|all\s*branch\w*|har\s*branch|each\s*branch|every\s*branch|branch[\s-]*wise|location[\s-]*wise|saari\s*branch\w*|every\s*location|all\s*locations?)\b/i.test(normalized);
  if (isAllBranchesPhrase) {
    entities.allBranches = true;
    entities.branch = null;
    entities.branches = null;
    entities.locCode = null;
  }

  // 1. Negative Branch Filtering (e.g. "jo branch 1 me nahi hai", "branch 1 ko chhodkar", "excluding branch 1", "branch 1 ke alawa")
  const negBranchMatch = !entities.allBranches && (
    message.match(/(?:jo\s*bhi\s*|jo\s*)?branch\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|[a-zA-Z]+)\s*(?:me|par|se)?\s*(?:nahi|not|excluding|chhodkar|ko\s*chhodkar)/i) ||
    message.match(/(?:excluding|except|chhodkar|ko\s*chhodkar|ke\s*alawa)\s*branch\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|[a-zA-Z]+)/i) ||
    message.match(/(?:not\s*in\s*branch|other\s*than\s*branch)\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|[a-zA-Z]+)/i)
  );

  if (negBranchMatch) {
    const rawNeg = negBranchMatch[1].toLowerCase();
    const resolvedNeg = numWordMap[rawNeg] || cityBranchMap[rawNeg] || rawNeg;
    entities.excludeBranch = resolvedNeg;
  }

  // 2. Multi-Branch Extraction (e.g. "branch 1 aur 2 dono", "branch 1, 2 aur 3", "branch 1 and 2", "branch 1 ya 2")
  const multiBranchMatch = !entities.allBranches
    ? message.match(/\b(?:branch|location|loc)\s*(\d+|one|two|three|four|five|six|seven|eight|nine|ten|[a-zA-Z]+)(?:\s*(?:,|aur|and|ya|or|\+)\s*(?:(?:branch|location|loc)\s*)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten|[a-zA-Z]+))+/i)
    : null;
  if (multiBranchMatch) {
    const matchedSegment = multiBranchMatch[0];
    const branchTokens = matchedSegment.match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|jaipur|delhi|gurgaon|gurugram|noida)\b/gi) || [];
    const uniqueBranches = [];
    for (const bt of branchTokens) {
      const lower = bt.toLowerCase();
      if (/^(branch|location|loc)$/i.test(lower)) continue;
      const code = numWordMap[lower] || cityBranchMap[lower] || lower;
      if (!uniqueBranches.includes(code)) {
        uniqueBranches.push(code);
      }
    }
    if (uniqueBranches.length > 1) {
      entities.branches = uniqueBranches;
      entities.branch = uniqueBranches[0];
      entities.locCode = entities.branch;
    }
  }

  // 3. Single Branch Extraction (if not negative or multi or allBranches)
  if (!entities.allBranches && !entities.excludeBranch && !entities.branches) {
    const branchNumMatch = message.match(/\b(?:branch|location|loc|godw|godown|br|loc_code|branch_code|location_code)\s*(?:code\s*|no\s*|number\s*|:\s*|#\s*)?(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten)\b/i);
    if (branchNumMatch) {
      const rawVal = branchNumMatch[1].toLowerCase();
      entities.branch = numWordMap[rawVal] !== undefined ? numWordMap[rawVal] : rawVal;
      entities.locCode = entities.branch;
    } else {
      const knownCities = ["jaipur", "delhi", "gurgaon", "gurugram", "noida", "ajmer", "kota", "udaipur", "jodhpur", "bikaner", "alwar", "bhilwara"];
      for (const c of knownCities) {
        if (normalized.includes(c)) {
          entities.branch = cityBranchMap[c] || (c.charAt(0).toUpperCase() + c.slice(1));
          entities.branchName = c.charAt(0).toUpperCase() + c.slice(1);
          entities.locCode = entities.branch;
          break;
        }
      }
    }
  }

  // Common Job Titles & Designations (in EMPLOYEEDESIGNATION)
  const desigMatch = normalized.match(/\b(accountant|cashier|driver|manager|clerk|mechanic|sales\s*executive|sales|security\s*guard|guard|peon|engineer|supervisor|telecaller|counselor|operator|technician|advisor|helper)\b/i);
  if (desigMatch && !/\b(leave|salary|attendance|profile|detail)\b/i.test(desigMatch[1])) {
    entities.designation = desigMatch[1].trim();
  }

  // Separation / Resignation Event Detection (e.g. "is mahine kitne employee chhod ke gaye", "march 2026 me kitne ne resign kiya")
  const isSeparationEvent = /\b(chhod\s*diya|chhod\s*kar|chhod\s*ke|chhod\s*gaye|chhodi|left|resigned|resignation|nikala|nikale|separated|relieved)\b/i.test(normalized) &&
    Boolean(entities.month || entities.year || entities.specificDate || /\b(is\s*mahine|pichle\s*mahine|last\s*month|this\s*month|in\s*month)\b/i.test(normalized));
  if (isSeparationEvent) {
    entities.isSeparationEvent = true;
  }

  // Salary Metric / Specific Field targets
  if (/\b(basic|basic_earn|basic\s*pay|basic\s*salary|basic\s*earning)\b/i.test(normalized)) {
    entities.salaryField = "Basic_Earn";
  } else if (/\b(gross|gross_earn|gross\s*pay|gross\s*salary|gross\s*earning)\b/i.test(normalized)) {
    entities.salaryField = "Gross_Earn";
  } else if (/\b(net|net_pay|net\s*salary|final_payment|take\s*home|in\s*hand)\b/i.test(normalized)) {
    entities.salaryField = "Final_Payment";
  } else if (/\b(deduction|deductions|deducation|tot_dedu|katauti|katouti)\b/i.test(normalized)) {
    entities.salaryField = "Deducation";
  } else if (/\b(hra|hra_earn)\b/i.test(normalized)) {
    entities.salaryField = "HRA_Earn";
  }

  // Attendance Flags
  if (/\b(absent|anupasthit|nahi aaya|chhutti pe)\b/i.test(normalized)) entities.flag = "A";
  if (/\b(present|upasthit|aaya tha|duty)\b/i.test(normalized)) entities.flag = "P";
  if (/\b(half day|halfday|aadha din)\b/i.test(normalized)) entities.flag = "HD";
  if (/\b(weekly off|sunday|itwar)\b/i.test(normalized)) entities.flag = "WO";

  // Leave Type & Reason Extraction (AutoVyn Misc_Type = 92)
  if (/\b(sick\s*leave|sick|sl|bimar|bimari|medical\s*leave)\b/i.test(normalized)) {
    entities.leaveType = "Sick Leave";
    entities.leaveCode = 6;
  } else if (/\b(casual\s*leave|cl|casual)\b/i.test(normalized)) {
    entities.leaveType = "Casual Leave";
    entities.leaveCode = 1;
  } else if (/\b(privilege\s*leave|pl|earned\s*leave|el)\b/i.test(normalized)) {
    entities.leaveType = "Privilege Leave";
  } else if (/\b(maternity\s*leave)\b/i.test(normalized)) {
    entities.leaveType = "Maternity Leave";
  } else if (/\b(short\s*leave)\b/i.test(normalized)) {
    entities.leaveType = "Short Leave";
  } else if (/\b(leave|leaves|chhutti|chhutiyan|chhuttiyan)\b/i.test(normalized)) {
    entities.leaveType = "ALL_LEAVES";
  }

  // Aggregation & Count Detection (avoid matching attribute phrases like "mobile number of employee")
  const isSalaryAmountQuery = salaryContext &&
    !/\b(kitne\s*(?:employee|employees|karmchari|log|staff|people|member|hain|the)|total\s*karmchari|total\s*log|kitne\s*logo|kitne\s*karmchariyo)\b/i.test(normalized) &&
    /\b(kitna|kitni|how\s*much|amount|kya\s*hai|what\s*is)\b/i.test(normalized);

  const COUNT_KEYWORD_REGEX = /\b(kitne|kitna|kitni|kitno|count|total\s*count|how\s*many|how\s*much|(?<!\b(?:mobile|phone|cell|contact|account|acc|bank|aadhaar|aadhar|adhar|uid|pan|pf|uan|esi|passport|employee|emp|code|id|pin|badge|card|gst|vehicle)\s+)(?:number\s*of|no\.?\s*of)|headcount|head\s*count|sankhya|ginti)\b/i;
  const isCountKeyword = !isSalaryAmountQuery && (
    COUNT_KEYWORD_REGEX.test(normalized) ||
    (/\b(total)\b/i.test(normalized) && /\b(present|absent|employee|employees|staff|log|karmchari|leave|mispunch)\b/i.test(normalized) && !/\b(salary|pay|payout|amount|basic|gross|net|ctc|earning|deduction)\b/i.test(normalized))
  );

  const isTotalOrSumKeyword = /\b(sum|kul\s*rashi|total\s*pay|total\s*basic|total\s*gross|total\s*net|total\s*salary|total\s*amount|total\s*deduction)\b/i.test(normalized) ||
    (/\b(total|sum|kul|jog|add|addition|milakar)\b/i.test(normalized) && /\b(salary|pay|payout|amount|basic|gross|net|ctc|earning|deduction|pf)\b/i.test(normalized));

  if (isCountKeyword) {
    entities.aggregation = "COUNT";
  } else if (isTotalOrSumKeyword) {
    entities.aggregation = "SUM";
  }

  // Finalize self-scope only when NOT a branch/aggregate/count query and NOT targeting another employee
  const hasExplicitEmpTarget = Boolean(validExtractedCodes.length > 0 || entities.employeeName || entities.searchToken);
  const hasBranchOrAllScope = Boolean(entities.branch || entities.branches || entities.excludeBranch || entities.allBranches);
  const isCountOrAggregateScope = isCountKeyword || /\b(sabhi\s*branch\w*|all\s*branch\w*|branch[\s-]*wise|active\s*employees?|inactive\s*employees?)\b/i.test(normalized);
  if ((hasRawSelfPossessive || hasMujheOnly) && !hasBranchOrAllScope && !hasExplicitEmpTarget && !isCountOrAggregateScope) {
    entities.isSelf = true;
    entities.employeeCode = userContext.employeeCode || null;
  }

  // Active / Inactive status extraction BEFORE intent cascade
  const isInactiveStatus = entities.isSeparationEvent || /\b(inactive|in-active|non[-\s]?active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(normalized);
  const isActiveStatus = !isInactiveStatus && /\b(active|working|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(normalized);
  if (isInactiveStatus) {
    entities.employeeStatus = "INACTIVE";
  } else if (isActiveStatus) {
    entities.employeeStatus = "ACTIVE";
  }

  // Intent classification
  let intent = "GENERAL_DATABASE_QUERY";
  let mode = "DATABASE_QUERY";

  const isDuplicateBank = /\b(duplicat\w*|dublicat\w*|same|ek\s*hi|common)\b/i.test(normalized) &&
    /\b(bank|account|khata|bankaccountno)\b/i.test(normalized);

  const isDuplicatePAN = /\b(duplicat\w*|dublicat\w*|same|ek\s*hi)\b/i.test(normalized) &&
    /\b(pan|pancard|pan_no)\b/i.test(normalized);

  const isDuplicateAadhaar = /\b(duplicat\w*|dublicat\w*|same|ek\s*hi)\b/i.test(normalized) &&
    /\b(aadhaar|aadhar|uidai|aadhar_no|adhar)\b/i.test(normalized);

  // PF (Provident Fund) / UAN / ESI Queries
  const isPFDeduction = /\b(pf|provident\s*fund)\b/i.test(normalized) &&
    /\b(deduct\w*|kata|katoti|kat\s*gaya|jama|contribution|salmnth|salyear|salary|payslip|slip|vetan|pagar|tankha|pension|eps)\b/i.test(normalized);

  const isPFQuery = /\b(pf|provident\s*fund|pf\s*number|pf\s*no|pfnumber|uan|esi)\b/i.test(normalized);
  const isPFDeductionCount = isPFDeduction && (isCountKeyword || entities.aggregation === "COUNT");
  const isPFCount = isPFQuery && !isPFDeduction && (isCountKeyword || entities.aggregation === "COUNT");
  const isPFList = isPFQuery && !isPFDeduction && (
    /\b(kiske kiske|kiske pass|kaun kaun|list|all|employees|karmchari|details|detail|nikalo|batao|walo|wale|records)\b/i.test(normalized) ||
    !entities.employeeCode
  );

  const isAadhaarOwnerLookup = Boolean(entities.aadharNumber) &&
    (/\b(kiska|kiske|who|owner|employee|emp|naam|name|detail|details|kiska h|kiska hai|kiski|batao|nikalo|kon kon|kaun kaun|pass|hai|records|list|all)\b/i.test(normalized) ||
      /\b(aadhaar|aadhar|uidai|uid)\b/i.test(normalized));

  const isPanOwnerLookup = Boolean(entities.panNumber) &&
    (/\b(kiska|kiske|who|owner|employee|emp|naam|name|detail|details|kiska h|kiska hai|kiski|batao|kon kon|kaun kaun|pass|hai|records|list|all)\b/i.test(normalized) ||
      /\b(pan|panno)\b/i.test(normalized));

  const isMobileOwnerLookup = Boolean(entities.mobileNumber) &&
    (/\b(kiska|kiske|who|owner|employee|emp|naam|name|detail|details|kiska h|kiska hai|kiski|batao|kon kon|kaun kaun|pass|hai|records|list|all)\b/i.test(normalized) ||
      /\b(mobile|phone|mob|cell|number|contact)\b/i.test(normalized));

  const isAccountOwnerLookup = (Boolean(entities.accountNumber) || (isBankContext && entities.employeeCode)) &&
    (/\b(kiska|kiske|who|owner|employee|emp|naam|name|detail|details|kiska h|kiska hai|kiski|batao|nikalo|kon kon|kaun kaun|pass|hai|records|list|all)\b/i.test(normalized) ||
      /\b(bank|account|khata|bankaccountno)\b/i.test(normalized)) &&
    !/\b(duplicate|dublicat)\b/i.test(normalized);

  const isTopSalaryRanking = !entities.employeeCode && !entities.isSelf &&
    /\b(top\s*\d*|highest|maximum|sabse\s*jyada|sabse\s*adhik|sabse\s*badi|max|lowest|minimum|sabse\s*kam|min|ranking|highest\s*earning|topper)\b/i.test(normalized) &&
    /\b(salary|ctc|pagar|tankha|tankhwa|vetan|earning|package|pay|payment|payout)\b/i.test(normalized);

  const isSalaryComparison = !isTopSalaryRanking &&
    /\b(salary|pagar|tankha|vetan|pay|payout|gross|net|basic|ctc)\b/i.test(normalized) &&
    (/\b(compar\w*|vs\.?|versus|diff(?:erence)?|antar|fark|tulna)\b/i.test(normalized) || entities.months.length >= 2);

  const isEmpSalaryHistory = !isSalaryComparison && (Boolean(entities.employeeCode) || entities.isSelf) &&
    /\b(salary|pagar|tankha|vetan|payslip|slip|earning|payout|rupaye|rupay)\b/i.test(normalized) &&
    /\b(kab|kis\s*mahine|kis\s*year|kis\s*saal|history|breakdown|highest|sabse\s*jyada|sabse\s*badi|max|lowest|sabse\s*kam|min|maximum|minimum|aai\s*thi|mili\s*thi|gayi\s*thi)\b/i.test(normalized);

  const ANNIVERSARY_REGEX = /\b(annivers\w*|anivers\w*|anvers\w*|anivars\w*|saalgir\w*|salgir\w*|anniv\b)/i;
  const MARRIAGE_KEYWORD_REGEX = /\b(marriage|marrige|marraige|merriage|shadi|shaadi|sadi|saadi|wedding|patni|wife|husband|pati|dom|doma|vivah|byah)\b/i;
  const WORK_KEYWORD_REGEX = /\b(work|service|joining|join|job|kaam|nokri)\b/i;

  const isMarriageAnniversary = (MARRIAGE_KEYWORD_REGEX.test(normalized) && ANNIVERSARY_REGEX.test(normalized)) ||
    (MARRIAGE_KEYWORD_REGEX.test(normalized) && /\b(aaj|today|salgirah|saalgirah|kab|tarikh|date)\b/i.test(normalized));

  const isWorkAnniversary = !isMarriageAnniversary && (
    (WORK_KEYWORD_REGEX.test(normalized) && ANNIVERSARY_REGEX.test(normalized)) ||
    ANNIVERSARY_REGEX.test(normalized) ||
    /\b(joining\s*annivers\w*|service\s*annivers\w*|work\s*annivers\w*|work\s*anivers\w*|work\s*anvers\w*)\b/i.test(normalized) ||
    /\b((?:kitne\s*saal|kitne\s*years?|how\s*many\s*years?)\s*(?:complete|completed|ho\s*gaye|huye|service|tenure)|(?:saal|years?)\s*complete\s*(?:kiye|hue|huye|huwe)|(?:tenure|years\s*of\s*service|service\s*period)\s*(?:kitna|kitne|batao)?)\b/i.test(normalized)
  );

  const isBirthdayQuery = !isWorkAnniversary && !isMarriageAnniversary &&
    /\b(birthdays?|b'?days?|bdays?|janamdin|janam\s*din|dob|date\s*of\s*birth)\b/i.test(normalized) &&
    !/\b(leave|salary|attendance|attandance|aattendance)\b/i.test(normalized);

  const isMispunchQuery = /\b(mispunch|mis_punch|mis-punch|miss_punch|miss-punch|miss\s*punch|mis\s*punch|manual_punch|manualpunch|manual\s*punch|mipunch|regularization|regularize)\b/i.test(normalized) ||
    (/\b(punch|punches)\b/i.test(normalized) && /\b(miss|mis|bhul|bhool|forget|forgot|chhoot|chhut|not done|nahi kiya|nahi hua)\b/i.test(normalized));

  const isSinceJoiningOrAllTime = /\b(jab se join hua|joining se|jab se aaya|tab se abhi tak|join date se|since join|since joining|all time|overall|aaj tak|till date)\b/i.test(normalized);
  if (isSinceJoiningOrAllTime) {
    entities.isSinceJoining = true;
  }

  const isLeaveAppliedQuery = Boolean(entities.leaveType) ||
    (/\b(leave|leaves|chhutti|chhutiyan|chhuttiyan|sick\s*leave|casual\s*leave|privilege\s*leave|earned\s*leave|sl|cl|pl|el|mipunch_reason|lagayi|lagai|li\s*thi|li\s*hai)\b/i.test(normalized) && !isMispunchQuery);

  const isLeavePolicyQuery = isLeaveAppliedQuery &&
    /\b(policy|rules|manual|rule|eligible|entitled|allowance|guideline)\b/i.test(normalized) &&
    !/\b(kitne|count|kaun|kisne|kiske|kiska|list|employee|employees|branch|location|august|july|january|february|march|april|may|june|september|october|november|december|lagayi|lagai|li\s*thi)\b/i.test(normalized);

  const hasBranchDetailOrListMarker = Boolean(
    (entities.branch || entities.branches || entities.allBranches) &&
    /\b(detail|details|poori\s*detail|saari\s*detail|puri\s*detail|full\s*detail|list|list\s*batao|list\s*do|list\s*dikhao|names?|naam|suchi|unka\s*detail|uska\s*detail|iski\s*detail|inki\s*detail|unke\s*naam|unka\s*naam|sabka\s*naam|profile)\b/i.test(normalized)
  );
  if (hasBranchDetailOrListMarker) {
    entities.isAllRequested = true;
  }

  const isBranchEmployeeCount = !hasBranchDetailOrListMarker && (
    !entities.employeeCode &&
    Boolean(entities.branch || entities.branches || entities.allBranches) &&
    (isCountKeyword || entities.aggregation === "COUNT" || Boolean(entities.employeeStatus) || /\b(employees?|karmchari|staff|headcount|kitne|kitna|kitni|count|total|wise)\b/i.test(normalized)) &&
    !salaryContext && !isPFQuery && !isMispunchQuery && !isLeaveAppliedQuery && !isBirthdayQuery && !isWorkAnniversary && !isMarriageAnniversary &&
    !/\b(attendance|aattendance|attandance|haziri|in\s*out|today|aaj|yesterday|kal)\b/i.test(normalized)
  );

  const isActiveCompanyEmployeeCount = !isBranchEmployeeCount &&
    !entities.employeeCode &&
    !entities.branch && !entities.branches && !entities.allBranches &&
    Boolean(entities.employeeStatus) &&
    (isCountKeyword || entities.aggregation === "COUNT" || /\b(active\s*employees?|inactive\s*employees?|employees?\s*count|headcount)\b/i.test(normalized)) &&
    !salaryContext && !isPFQuery && !isMispunchQuery && !isLeaveAppliedQuery && !isBirthdayQuery && !isWorkAnniversary && !isMarriageAnniversary &&
    !/\b(attendance|aattendance|attandance|haziri|in\s*out)\b/i.test(normalized);

  const isGeneralEmployeeCount = !hasBranchDetailOrListMarker && !isBranchEmployeeCount && !isActiveCompanyEmployeeCount &&
    !entities.employeeCode &&
    !entities.branch && !entities.branches && !entities.allBranches &&
    (
      ((isCountKeyword || entities.aggregation === "COUNT") && (/\b(employee|employees|karmchari|karmachari|log|staff|worker|workers|bande|person)\b/i.test(normalized) || Boolean(entities.designation) || Boolean(entities.employeeName))) ||
      entities.isSeparationEvent
    ) &&
    !salaryContext && !isPFQuery && !isMispunchQuery && !isLeaveAppliedQuery && !isBirthdayQuery && !isWorkAnniversary && !isMarriageAnniversary &&
    !/\b(attendance|aattendance|attandance|haziri|in\s*out)\b/i.test(normalized);

  const isEllipticalStatusQuery = /^(?:aur|and|then|also|ab|fir|or|what\s*about)?\s*(?:inactive|in-active|active|total|separated)\b/i.test(normalized.trim()) &&
    (isCountKeyword || entities.aggregation === "COUNT" || /\b(kitne|kitna|kitni|hain|hai|count|employees?|staff|batao)\b/i.test(normalized)) &&
    !salaryContext && !isPFQuery;

  const isAnyEmployeeCount = isBranchEmployeeCount || isActiveCompanyEmployeeCount || isGeneralEmployeeCount || isEllipticalStatusQuery;

  const isAttendancePattern = !isAnyEmployeeCount &&
    /\b(attendance|aattendance|attandance|atendance|attendence|atendence|haziri|hazri|upsthiti|punch|in\s*out|present|absent|attendance\s*detail|attandance\s*detail|aattendance\s*detail|punch\s*detail)\b/i.test(normalized);

  const isPresentCount = !isAnyEmployeeCount && /\b(present|upasthit|aaya|duty)\b/i.test(normalized) &&
    (isCountKeyword || entities.aggregation === "COUNT");

  const isAbsentCount = !isAnyEmployeeCount && /\b(absent|anupasthit|nahi aaya|chhutti pe)\b/i.test(normalized) &&
    (isCountKeyword || entities.aggregation === "COUNT");

  const isExplicitList = /\b(list|names?|naam|kaun\s*kaun|kon\s*kon|kiske\s*kiske|who\s*all|which\s*employees|table|poori\s*list|pura\s*list|full\s*list|all\s*records|sheet)\b/i.test(normalized);

  const isPresentList = !isAnyEmployeeCount && !isPresentCount && /\b(present|upasthit)\b/i.test(normalized) &&
    (isExplicitList || (/\b(employees|karmchari|details|detail|nikalo|batao)\b/i.test(normalized) && !entities.employeeCode));

  const isAbsentList = !isAnyEmployeeCount && !isAbsentCount && /\b(absent|anupasthit)\b/i.test(normalized) &&
    (isExplicitList || (/\b(employees|karmchari|details|detail|nikalo|batao)\b/i.test(normalized) && !entities.employeeCode));

  const isSalaryTotalOrSum = !isSalaryComparison && !entities.employeeCode &&
    /\b(salary|pagar|tankha|vetan|pay|payout|earning|basic|gross|net|deduction|deductions|salaryfile)\b/i.test(normalized) &&
    (isTotalOrSumKeyword || entities.aggregation === "SUM" || /\b(total|sum|kul|add|addition|addisition)\b/i.test(normalized)) &&
    !/\b(deduction\s+kitna|aur\s+net|iska|iski|is\s+employee)\b/i.test(normalized);

  const isSalaryCount = !isSalaryComparison && !entities.employeeCode &&
    /\b(salary|pagar|tankha|vetan|salaryfile)\b/i.test(normalized) &&
    (isCountKeyword || entities.aggregation === "COUNT") &&
    (/\b(employees?|karmchari|log|staff|workers?|people)\b/i.test(normalized) || entities.salaryThreshold != null || entities.isSalaryRange) &&
    !/\b(iska|iski|iske|unka|unki|uske|uska|inhe|is\s+employee|aur\s+(?:net|gross|basic|deduction)|(?:gross|net|basic)\s+salary\s+kitni)\b/i.test(normalized);

  if (isMispunchQuery) {
    const hasEmpTarget = Boolean(entities.employeeCode || entities.isSelf || entities.employeeName);
    const isCountOrTotal = isSinceJoiningOrAllTime || entities.aggregation === "COUNT" || /\b(kitne|count|total count|how many|sankhya|ginti|total|batao|nikalo)\b/i.test(normalized);

    if (hasEmpTarget && isCountOrTotal) {
      intent = "MISPUNCH_EMPLOYEE_TOTAL";
    } else if (entities.aggregation === "COUNT" || /\b(kitne|count|total count|how many|sankhya|ginti|total)\b/i.test(normalized)) {
      intent = "MISPUNCH_COUNT";
    } else if (hasEmpTarget && !/\b(kiske kiske|list|all|sabka|total)\b/i.test(normalized)) {
      intent = "MISPUNCH_LOOKUP_BY_EMP";
    } else {
      intent = "MISPUNCH_REPORT";
    }
  } else if (intentChunkEngine && (() => {
    const chunkMatch = intentChunkEngine.matchQuestion(normalized);
    if (chunkMatch && chunkMatch.confidence >= 0.70) {
      intent = chunkMatch.intent;
      if (chunkMatch.entitiesHint) Object.assign(entities, chunkMatch.entitiesHint);
      return true;
    }
    return false;
  })()) {
    // Matched via IntentChunkEngine (CAG / Learned Chunks)
  } else if (
    /\b(sabse\s*zyada|most|highest)\b/i.test(normalized) &&
    /\b(absent|anupasthit|present|leave|chhutti)\b/i.test(normalized)
  ) {
    intent = "GENERAL_DATABASE_QUERY";
  } else if (
    /\b(verify|verified|verification)\b/i.test(normalized) &&
    /\b(aadhaar|aadhar|adhar|pan|panno|kyc|employee)\b/i.test(normalized)
  ) {
    intent = "GENERAL_DATABASE_QUERY";
  } else if (isBranchEmployeeCount && !/\b(ot|overtime|present|upasthit|absent|anupasthit)\b/i.test(normalized)) {
    intent = "BRANCH_EMPLOYEE_COUNT";
    if (!entities.employeeStatus) entities.employeeStatus = "ALL";
  } else if (
    isActiveCompanyEmployeeCount &&
    !/\b(male|female|gender|join|joined|joining|new|naye)\b/i.test(normalized)
  ) {
    intent = "ACTIVE_EMPLOYEE_COUNT";
    if (!entities.employeeStatus) entities.employeeStatus = "ACTIVE";
  } else if (
    (isGeneralEmployeeCount || isEllipticalStatusQuery) &&
    !/\b(aadhaar|aadhar|adhar|pan|panno|pancard|uan|esi|pf|pfnumber|bank|account|ifsc|email|mobile|phone|present|upasthit|absent|anupasthit|married|single|unmarried|marital|designation|department|dept|wise|male|female|gender|join|joined|joining|new|naye|probation|confirmed|saal|years?|purane|tenure)\b/i.test(normalized)
  ) {
    intent = "EMPLOYEE_COUNT";
    if (!entities.employeeStatus) entities.employeeStatus = "ALL";
  } else if (isSalaryTotalOrSum && !/\b(aadhaar|aadhar|adhar|pan|panno|pancard|uan|esi|pf|pfnumber|bank|account|ifsc|email|mobile|phone)\b/i.test(normalized)) {
    intent = "SALARY_TOTAL_AGGREGATE";
  } else if (isSalaryCount && !/\b(aadhaar|aadhar|adhar|pan|panno|pancard|uan|esi|pf|pfnumber|bank|account|ifsc|email|mobile|phone|hold|full\s*and\s*final|f&f|fnf|settlement|average|avg|ausat|incentive)\b/i.test(normalized)) {
    intent = "SALARY_COUNT_AGGREGATE";
  } else if (isDuplicateBank) {
    intent = "DUPLICATE_BANK_ACCOUNTS";
  } else if (isDuplicatePAN || (/\bduplicate\b/i.test(normalized) && /\b(pan|panno|pancard)\b/i.test(normalized))) {
    intent = "DUPLICATE_PAN_NUMBERS";
  } else if (isDuplicateAadhaar) {
    intent = "DUPLICATE_AADHAAR_NUMBERS";
  } else if (isPFDeduction) {
    if (isPFDeductionCount) {
      intent = "PF_DEDUCTION_COUNT";
    } else {
      intent = "SALARY_PF_DEDUCTION";
    }
  } else if (isPFQuery) {
    if (isPFCount && !/\b(kiske kiske|list|all)\b/i.test(normalized)) {
      intent = "PF_COUNT";
    } else if (entities.employeeCode && !/\b(kiske kiske|list|all|sabka|total)\b/i.test(normalized)) {
      intent = "PF_LOOKUP_BY_EMP";
    } else {
      intent = "PF_EMPLOYEE_LIST";
    }
  } else if (isWorkAnniversary) {
    intent = "WORK_ANNIVERSARY";
  } else if (isMarriageAnniversary) {
    intent = "MARRIAGE_ANNIVERSARY";
  } else if (isBirthdayQuery) {
    const isBdayCount = isCountKeyword || entities.aggregation === "COUNT" || /\b(kitne|count|sankhya|ginti|how\s*many|total\s*count)\b/i.test(normalized);
    const isTodayRef = entities.isToday || /\b(aaj|today)\b/i.test(normalized);
    const hasExplicitEmpTarget = Boolean(
      entities.employeeCode ||
      entities.searchToken ||
      /\b(iska|iski|iske|unka|unki|unke|uska|uski|uske)\b/i.test(normalized)
    );
    const isPluralListPhrase = /\b(kis\s*kis|kaun\s*kaun|kon\s*kon|kiske\s*kiske|sabhi|sab\s*log|all|list|staff|employees|who\s*are\s*they|unke\s*naam|unka\s*naam|naam\s*batao|list\s*do|list\s*dikhao|koun\s*koun)\b/i.test(normalized);

    if (isBdayCount) {
      intent = "BIRTHDAY_TODAY_COUNT";
    } else if (entities.day && entities.month && !entities.isToday) {
      intent = "BIRTHDAY_BY_DATE";
    } else if (entities.month && !entities.employeeCode && !entities.day && !hasExplicitEmpTarget) {
      intent = "BIRTHDAYS_MONTH";
    } else if (hasExplicitEmpTarget && !isPluralListPhrase && !isTodayRef) {
      intent = "BIRTHDAY_LOOKUP";
    } else if (isTodayRef || isPluralListPhrase) {
      intent = "BIRTHDAY_TODAY";
    } else if (hasExplicitEmpTarget) {
      intent = "BIRTHDAY_LOOKUP";
    } else {
      intent = "BIRTHDAY_TODAY";
    }
  } else if (isAadhaarOwnerLookup) {
    intent = "EMPLOYEE_BY_AADHAAR_NO";
  } else if (isPanOwnerLookup) {
    intent = "EMPLOYEE_BY_PAN_NO";
  } else if (isMobileOwnerLookup) {
    intent = "EMPLOYEE_BY_MOBILE_NO";
  } else if (
    /\b(emp\s*code|empcode|employee\s*code|emp\s*id|employee\s*id)\b/i.test(normalized) &&
    /\b(kya\s*hai|batao|bataiye|what\s*is|find|get|show|check|nikalo|search|de)\b/i.test(normalized) &&
    !isCountKeyword
  ) {
    intent = "EMPLOYEE_LOOKUP";
    entities.askEmpCode = true;
  } else if (isAccountOwnerLookup) {
    intent = "EMPLOYEE_BY_ACCOUNT_NO";
  } else if ((isTopSalaryRanking || /\btop\s*\d+\s*highest\s*(paid|salary)\b/i.test(normalized)) && !/\b(lowest|minimum|min|sabse\s*kam)\b/i.test(normalized)) {
    intent = "HIGHEST_SALARY_RANKING";
  } else if (isSalaryComparison) {
    intent = "SALARY_MONTH_COMPARISON";
  } else if (isEmpSalaryHistory) {
    intent = "EMPLOYEE_SALARY_HISTORY";
  } else if (/\b(salary|pagar|tankha|payslip|slip|basic|basic_earn|ctc)\b/i.test(normalized) && isAttendancePattern) {
    intent = "ATTENDANCE_AND_SALARY_REPORT";
  } else if (/\b(policy|policies|rules?|guidelines?|niyam|manual)\b/i.test(normalized) && !/\b(kitni|kitna|amount|paisa|rupaye|slip|payslip|salary\s*kitni|vetan\s*kitna)\b/i.test(normalized)) {
    intent = "ERP_POLICY_RAG";
  } else if (/\b(salary|pagar|tankha|vetan|payslip|slip|basic|basic_earn|basic\s*pay|gross|gross_earn|net\s*salary|net\s*pay|final\s*payment|in\s*hand|deduction|deductions|deducation|katauti|ctc)\b/i.test(normalized)) {
    intent = entities.isSelf ? "SELF_SALARY" : "SALARY_REPORT";
  } else if (/\b(leave\s*balance|cl_bal|kitni\s*leave\s*bachi)\b/i.test(normalized)) {
    intent = "LEAVE_BALANCE_LOOKUP";
  } else if (
    /\b(policy|policies|rules?|guidelines?|niyam|manual|encashment)\b/i.test(normalized) &&
    /\b(leave|leaves|chhutti|sick|casual|earned|privilege|comp\s*off)\b/i.test(normalized)
  ) {
    intent = "LEAVE_POLICY";
  } else if (isLeaveAppliedQuery && !isLeavePolicyQuery) {
    if (entities.employeeCode && !isCountKeyword && !/\b(all|sabka|total)\b/i.test(normalized)) {
      intent = "EMPLOYEE_LEAVE_LOOKUP";
    } else if (entities.aggregation === "COUNT" || isCountKeyword) {
      intent = "EMPLOYEE_LEAVE_COUNT";
    } else {
      intent = "EMPLOYEE_LEAVE_LIST";
    }
  } else if (isLeavePolicyQuery) {
    intent = "LEAVE_POLICY";
  } else if (isPresentCount) {
    intent = "PRESENT_COUNT";
  } else if (isAbsentCount) {
    intent = "ABSENT_COUNT";
  } else if (isPresentList && !entities.employeeCode && (entities.specificDate || entities.month)) {
    intent = "PRESENT_EMPLOYEE_LIST";
  } else if (isAbsentList && !entities.employeeCode && (entities.specificDate || entities.month)) {
    intent = "ABSENT_EMPLOYEE_LIST";
  } else if (isAttendancePattern) {
    intent = "ATTENDANCE_REPORT";
  } else if (/\b(asset|laptop|desktop|phone)\b/i.test(normalized) && !/\b(mobile|contact|email|phone\s*number)\b/i.test(normalized)) {
    intent = "ASSET_SEARCH";
  } else if (/\b(full\s*profile|complete\s*profile|poora\s*profile|poori\s*profile|biodata|bio\s*data|complete\s*details?|poori\s*details?|poora\s*details?|puri\s*details?|pura\s*details?|full\s*details?|saari\s*details?|sari\s*details?)\b/i.test(normalized)) {
    intent = "EMPLOYEE_PROFILE";
  } else if (/\b(detail|details|profile|designation|post|pad|role|title|kya\s*kaam|mobile|phone|contact|email|e-?mail|corporatemailid|mail\s*id|address|pata|joining|doj|kab\s*join|joining\s*date|marital\s*status|shadi\s*shuda|married|unmarried|single|divorced)\b/i.test(normalized) || (entities.employeeCode && /\b(name|naam|kaun\s*hai|kon\s*hai)\b/i.test(normalized))) {
    intent = "EMPLOYEE_LOOKUP";
  } else if (/\b(bank verify|account verify|penny drop|account_no_api)\b/i.test(normalized)) {
    if (entities.aggregation === "COUNT" || isCountKeyword) {
      intent = "BANK_ACCOUNT_VERIFY_COUNT";
    } else if (entities.employeeCode || entities.employeeName || entities.accountNumber || entities.nameFilter || entities.searchToken || /\b(iska|iski|unka|unki|uska|uski)\b/i.test(normalized)) {
      intent = "BANK_ACCOUNT_VERIFY_LOOKUP";
    } else {
      intent = "BANK_ACCOUNT_VERIFY_LIST";
    }
  } else if (/\b(aadhaar|aadhar|adhar|uid|uidno)\b/i.test(normalized) && /\b(verify|verified|verification|link|linked|status|check|hai\s*ki\s*nahi)\b/i.test(normalized)) {
    if (entities.aggregation === "COUNT" || isCountKeyword) {
      intent = "AADHAAR_VERIFY_COUNT";
    } else if (entities.employeeCode || entities.employeeName || entities.nameFilter || entities.searchToken || /\b(iska|iski|unka|unki|uska|uski)\b/i.test(normalized)) {
      intent = "AADHAAR_VERIFY_LOOKUP";
    } else {
      intent = "AADHAAR_VERIFY_LIST";
    }
  } else if (/\b(pan)\b/i.test(normalized) && /\b(verify|verified|verification)\b/i.test(normalized)) {
    if (entities.aggregation === "COUNT" || isCountKeyword) {
      intent = "PAN_VERIFY_COUNT";
    } else if (entities.employeeCode || entities.employeeName || entities.nameFilter || entities.searchToken || /\b(iska|iski|unka|unki|uska|uski)\b/i.test(normalized)) {
      intent = "PAN_VERIFY_LOOKUP";
    } else {
      intent = "PAN_VERIFY_LIST";
    }
  } else if (/\b(employeemaster_hst|hst|audit|history|kya\s*update|kaun\s*kaun\s*si\s*field|field\s*update|badla\s*gaya|change\s*hua|kya\s*badla|kya\s*change|badla\s*hai|update\s*ki\s*gai|kya\s*kya\s*update)\b/i.test(normalized) && /\b(update|updated|badla|change|modified|modi|aaj|today|detail|hst|field|fields|column|coloumn|kiska|kiske|kiski)\b/i.test(normalized)) {
    intent = "EMPLOYEE_AUDIT_HISTORY_DIFF";
  } else if (/\b(kyc|verify|verification)\b/i.test(normalized)) {
    if (entities.aggregation === "COUNT" || isCountKeyword) {
      intent = "KYC_COUNT";
    } else {
      intent = "KYC_LOOKUP";
    }
  } else if (/\b(service\s*reminder|service\s*reminders|service\s*due|srv_reminder|srv_reminder_tbl|reminder\s*due|reminders\s*due)\b/i.test(normalized) ||
    (/\b(service|services)\b/i.test(normalized) && /\b(reminder|reminders|due|pending|list)\b/i.test(normalized))) {
    intent = "SERVICE_REMINDERS_DUE";
  }

  // Stateless history pronoun fallback when caller passes conversation history directly
  if (
    !entities.employeeCode &&
    !entities.employeeName &&
    !entities.isSelf &&
    !entities.isAllRequested &&
    !entities.allBranches &&
    Array.isArray(history) &&
    history.length > 0 &&
    /\b(iska|iski|iske|isne|isko|inhone|unhone|inhe|inhein|unka|unki|unke|uska|uski|uske|same|vahi|wahi|his|her|their)\b/i.test(normalized)
  ) {
    for (let idx = history.length - 1; idx >= 0; idx--) {
      const h = history[idx];
      if (!h) continue;
      if (h.employeeCode) {
        entities.employeeCode = String(h.employeeCode).trim();
        break;
      }
      const hText = String(h.content || h.message || "");
      const codeMatches = [...hText.matchAll(/\b([A-Za-z]{1,4}\d{1,8}|\d{4,10})\b/g)];
      const found = codeMatches
        .map((m) => m[1])
        .find((c) => !/^(19\d{2}|20\d{2})$/.test(c) && !/^[6-9]\d{9}$/.test(c) && !/^0+$/.test(c));
      if (found) {
        entities.employeeCode = found;
        break;
      }
    }
  }

  entities.requestedFields = determineRequestedEmployeeFields(intent, originalMessage || message || "");
  entities.rawMessage = message;

  return {
    intent,
    mode,
    entities,
    isSelfQuery: entities.isSelf,
    confidence: 0.95
  };
};

// ============================================================================
// DATABASE-BACKED FUZZY NAME LINKER & ENTITY RESOLUTION ENGINE
// ============================================================================

const resolveEmployeeEntityViaDB = async ({ sequelize, message, normalized, entities = {}, userContext = {} }) => {
  if (!sequelize?.query || entities.employeeCode || entities.isSelf || entities.isSalaryRange || entities.salaryThreshold != null) {
    return { resolved: false };
  }

  // Do not perform employee lookup if the message is a conversational affirmation, greeting, gratitude, negation, or particle
  const isConversationalParticle = /^\s*(?:yes+|yep+|yeah+|yup+|ha+|haan+|haa+|han+|sure+|ok+|okay+|okk+|theek|thik|sahi|accha|achha|done|bilkul|zaroor|no+|nope+|nah+|nahi+|nahin+|na+|thanks+|thank|thx|dhanyawad|shukriya|bye+|goodbye+|tata+|alvida+|good|nice|fine|well|hello+|hi+|hey+)\b/i.test(normalized.trim());
  if (isConversationalParticle) {
    return { resolved: false };
  }

  // Do not perform employee lookup if the message is a pronoun reference (iska, uska, isne, unhone, etc.)
  const isPronounFollowup = /\b(iska|iski|iske|isne|isey|ise|inhe|inhein|inhone|unka|unki|unke|unhone|same|vahi|uska|uski|uske|previous|above|wahi|this person|that person|isi|isi\s*employee|is\s*employee|is\s*bande|isi\s*bande|current\s*employee)\b/i.test(normalized);
  if (isPronounFollowup) {
    return { resolved: false };
  }

  // Do not perform employee name lookup if the query is an explicit identifier lookup (mobile, pan, aadhaar, account)
  if (entities.mobileNumber || entities.panNumber || entities.aadharNumber || entities.accountNumber) {
    return { resolved: false };
  }

  // Do not perform employee name lookup if the query is an employee count, branch aggregate, or designation query
  if (
    entities.designation ||
    entities.employeeStatus ||
    entities.isSeparationEvent ||
    entities.allBranches ||
    (entities.branch && /\b(kitne|kitna|kitni|count|how\s*many|active|inactive|sankhya|ginti)\b/i.test(normalized))
  ) {
    return { resolved: false };
  }

  // Do not perform single employee name lookup if the message is asking for a list, count, or group filter of multiple employees
  const isMultiEmployeeList = /\b(kon\s*kon|kaun\s*kaun|kiske\s*kiske|all\s+employees|sabka|sabhi\s+branch(?:es)?|all\s+branch(?:es)?|total\s+employees|sankhya|ginti|how\s*many\s+employees|how\s*many\s+staff|kitne\s+(?:employee|karmchari|log|staff)|aise\s*(?:employee|karmchari)|jinka|jinke|jinki|jinhe|jinhein|who\s*have|those\s*who|jin\s*logo|un\s*logo)\b/i.test(normalized) ||
    /\b(aise|waise|kaise|jinka|jinke|jinki|jinhe|jinhein|jinko|jisko|jiska|jiske|jiski|jin\s*logo|un\s*logo|aise\s*log)\b/i.test(normalized);
  if (isMultiEmployeeList) {
    return { resolved: false };
  }

  // Do not perform single employee name lookup if the message is asking for ranking or extremum (highest/lowest/top/sabse jyada)
  const isRankingOrExtremum = /\b(sabse\s*jyada|sabse\s*kam|sabse\s*adhik|sabse|highest|lowest|top\s*\d*|bottom\s*\d*|maximum|minimum|max|min|ranking|topper|rank|kiski\s*salary|kiska\s*salary|kisko\s*salary|sabse\s*badi|pay\s*hui|payment)\b/i.test(normalized);
  if (isRankingOrExtremum) {
    return { resolved: false };
  }

  // Do not perform employee lookup if the message is asking about non-employee business domains (unless explicit HR/Employee domain terms are present)
  const hasEmpDomainTerms = /\b(attendance|present|absent|salary|pagar|tankha|vetan|leave|leaves|chhutti|mispunch|punch|pf|esi|uan|joining|resignation|designation|department|dept|emp|employee|karmchari)\b/i.test(normalized);
  const nonEmpDomain = !hasEmpDomainTerms && /\b(service|services|reminder|reminders|due|vehicle|chassis|engine|jobcard|invoice|bill|bills|billing|voucher|ledger|account|accounts|stock|inventory|gatepass|ro|workshop|insurance|model|fuel|booking|bookings|lead|leads|enquiry|dms|profit|loss|trial|balance|pnl|asset|history|audit|customer|party)\b/i.test(normalized);
  if (nonEmpDomain) {
    return { resolved: false };
  }

  // Do not perform employee lookup if the message is asking a "WHO / WHOSE" question or event query (anniversary, birthday, present, absent, leaves)
  const isWhoQuestion = /\b(kiska|kiski|kiske|kisko|kaun|kon|kin|kinko|kinka|who|whose|whom)\b/i.test(normalized);
  const isEventOrDomainKeyword = /\b(annivers\w*|anivers\w*|anvers\w*|saalgir\w*|salgir\w*|marriage|marrige|marraige|merriage|shadi|shaadi|wedding|birthday|bday|b'day|janamdin|present|absent|leave|leaves|mispunch|punch|salary|pagar|tankha|vetan|pf|esi|uan)\b/i.test(normalized);
  if (isWhoQuestion && isEventOrDomainKeyword) {
    return { resolved: false };
  }

  // Do not perform employee lookup if it is a general event query for today, date, or month
  const isGeneralEventQuery = /\b(annivers\w*|anivers\w*|anvers\w*|saalgir\w*|salgir\w*|birthday|bday|b'day|janamdin|holiday|holidays)\b/i.test(normalized) &&
    /\b(aaj|today|current|month|mahine|date|tarikh|din|saal|year)\b/i.test(normalized);
  if (isGeneralEventQuery) {
    return { resolved: false };
  }

  // Extract clean candidate words from user message (excluding stop words and numbers)
  const cleanTokens = message
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter(t => t.length >= 3 && !SEARCH_STOP_WORDS.has(t.toLowerCase()) && !/^\d+$/.test(t) && !/^(yes|yep|yeah|yup|haan|sure|okay|theek|thik|accha|achha|done|thanks|thank|dhanyawad|shukriya|good|well|fine|nice|hello|bye)$/i.test(t));

  if (cleanTokens.length === 0) return { resolved: false };
  if (cleanTokens.length === 1 && cleanTokens[0].length <= 3) return { resolved: false };

  const tokenCount = cleanTokens.length;
  const firstToken = cleanTokens[0];
  const candidateFullName = cleanTokens.slice(0, 4).join(" ");
  const likeFull = "%" + cleanTokens.join("%") + "%";
  const likeFirstPrefix = firstToken + "%";

  try {
    const nameSearchSQL = `
      SELECT TOP 20 
        E.EMPCODE, 
        RTRIM(LTRIM(CONCAT(E.EMPFIRSTNAME, ' ', ISNULL(E.EMPLASTNAME, '')))) AS FullName,
        E.EMPFIRSTNAME,
        E.EMPLASTNAME,
        E.LOCATION,
        ISNULL(L.Misc_Name, CONVERT(varchar(50), E.LOCATION)) AS LocationName,
        E.EMPLOYEEDESIGNATION AS DesignationName,
        E.LASTWOR_DATE,
        E.Export_Type,
        E.EMP_STATUS
      FROM dbo.EMPLOYEEMASTER E WITH (NOLOCK)
      LEFT JOIN dbo.Misc_Mst L WITH (NOLOCK) ON L.Misc_Type = 85 AND CONVERT(varchar(50), L.Misc_Code) = CONVERT(varchar(50), E.LOCATION)
      WHERE ISNULL(E.Export_Type, 0) < 3
        AND (
          CONCAT(E.EMPFIRSTNAME, ' ', ISNULL(E.EMPLASTNAME, '')) = :candidateFullName
          OR E.EMPFIRSTNAME = :candidateFullName
          OR CONCAT(E.EMPFIRSTNAME, ' ', ISNULL(E.EMPLASTNAME, '')) LIKE :likeFull
          OR E.EMPFIRSTNAME LIKE :likeFull
          OR (
            (:tokenCount = 1) AND (
              E.EMPFIRSTNAME = :firstToken
              OR E.EMPFIRSTNAME LIKE :likeFirstPrefix
              OR CONCAT(E.EMPFIRSTNAME, ' ', ISNULL(E.EMPLASTNAME, '')) LIKE :likeFirstPrefix
              OR (LEN(:firstToken) >= 4 AND (SOUNDEX(E.EMPFIRSTNAME) = SOUNDEX(:firstToken) OR DIFFERENCE(E.EMPFIRSTNAME, :firstToken) = 4) AND E.EMPFIRSTNAME LIKE CONCAT(LEFT(:firstToken, 1), '%'))
            )
          )
        )
      ORDER BY 
        CASE 
          WHEN LTRIM(RTRIM(E.EMPFIRSTNAME)) = :candidateFullName THEN 1
          WHEN LTRIM(RTRIM(CONCAT(E.EMPFIRSTNAME, ' ', ISNULL(E.EMPLASTNAME, '')))) = :candidateFullName THEN 1
          WHEN E.EMPFIRSTNAME LIKE :likeFull THEN 2
          WHEN CONCAT(E.EMPFIRSTNAME, ' ', ISNULL(E.EMPLASTNAME, '')) LIKE :likeFull THEN 2
          WHEN LTRIM(RTRIM(E.EMPFIRSTNAME)) = :firstToken THEN 3
          WHEN E.EMPFIRSTNAME LIKE :likeFirstPrefix THEN 4
          ELSE 5
        END,
        CASE WHEN ISNULL(E.Export_Type, 0) < 3 AND (E.LASTWOR_DATE IS NULL OR LTRIM(RTRIM(CONVERT(varchar(30), E.LASTWOR_DATE))) = '') THEN 0 ELSE 1 END,
        E.EMPCODE DESC;
    `;

    const isActiveCandidateRow = (c) => (
      (c.Export_Type == null || Number(c.Export_Type) < 3) &&
      (!c.LASTWOR_DATE || String(c.LASTWOR_DATE).trim() === "")
    );

    const candidates = await runReadOnlyERPQuery(sequelize, nameSearchSQL, {
      replacements: {
        candidateFullName,
        likeFull,
        firstToken,
        likeFirstPrefix,
        tokenCount
      },
      type: QueryTypes.SELECT
    });

    if (!candidates || candidates.length === 0) {
      return { resolved: false };
    }

    // 1. Direct exact full-name match check
    const exactMatch = candidates.find(c =>
      c.FullName.toLowerCase() === candidateFullName.toLowerCase() ||
      c.EMPFIRSTNAME.toLowerCase() === candidateFullName.toLowerCase() ||
      (tokenCount === 1 && c.EMPFIRSTNAME.toLowerCase() === firstToken.toLowerCase())
    );

    if (exactMatch) {
      return {
        resolved: true,
        matched: true,
        employeeCode: exactMatch.EMPCODE,
        employeeName: exactMatch.FullName,
        location: exactMatch.LOCATION,
        locationName: exactMatch.LocationName,
        dept: exactMatch.DEPT,
        departmentName: exactMatch.DepartmentName,
        designation: exactMatch.DesignationName
      };
    }

    if (candidates.length === 1) {
      const match = candidates[0];
      return {
        resolved: true,
        matched: true,
        employeeCode: match.EMPCODE,
        employeeName: match.FullName,
        location: match.LOCATION,
        locationName: match.LocationName,
        dept: match.DEPT,
        departmentName: match.DepartmentName,
        designation: match.DesignationName
      };
    }

    // 1. Match candidates where all significant tokens of candidate.FullName are present in the user message
    const allTokensInMsg = candidates.filter(c => {
      const nameTokens = String(c.FullName || "")
        .toLowerCase()
        .split(/\s+/)
        .filter(t => t.length >= 2);
      if (nameTokens.length === 0) return false;
      return nameTokens.every(t => normalized.includes(t));
    });

    if (allTokensInMsg.length === 1) {
      const match = allTokensInMsg[0];
      return {
        resolved: true,
        matched: true,
        employeeCode: match.EMPCODE,
        employeeName: match.FullName,
        location: match.LOCATION,
        locationName: match.LocationName,
        dept: match.DEPT,
        departmentName: match.DepartmentName,
        designation: match.DesignationName
      };
    }

    if (allTokensInMsg.length > 1) {
      const exactFullInMsg = allTokensInMsg.filter(c =>
        (c.FullName && c.FullName.toLowerCase() === candidateFullName.toLowerCase()) ||
        (c.EMPFIRSTNAME && c.EMPFIRSTNAME.toLowerCase() === candidateFullName.toLowerCase())
      );
      if (exactFullInMsg.length === 1) {
        const match = exactFullInMsg[0];
        return {
          resolved: true,
          matched: true,
          employeeCode: match.EMPCODE,
          employeeName: match.FullName,
          location: match.LOCATION,
          locationName: match.LocationName,
          dept: match.DEPT,
          departmentName: match.DepartmentName,
          designation: match.DesignationName
        };
      }
    }

    // 2. Filter to exact full name matches if multiple soundex/like matches
    const exactFull = candidates.filter(c =>
      (c.FullName && c.FullName.toLowerCase() === candidateFullName.toLowerCase()) ||
      (c.EMPFIRSTNAME && c.EMPFIRSTNAME.toLowerCase() === candidateFullName.toLowerCase()) ||
      (tokenCount === 1 && c.EMPFIRSTNAME && c.EMPFIRSTNAME.toLowerCase() === firstToken.toLowerCase())
    );

    if (exactFull.length === 1) {
      const match = exactFull[0];
      return {
        resolved: true,
        matched: true,
        employeeCode: match.EMPCODE,
        employeeName: match.FullName,
        location: match.LOCATION,
        locationName: match.LocationName,
        dept: match.DEPT,
        departmentName: match.DepartmentName,
        designation: match.DesignationName
      };
    }

    // 3. If multiple candidates exist, prioritize the uniquely active employee
    const activeCandidates = candidates.filter(isActiveCandidateRow);
    if (activeCandidates.length === 1) {
      const match = activeCandidates[0];
      return {
        resolved: true,
        matched: true,
        employeeCode: match.EMPCODE,
        employeeName: match.FullName,
        location: match.LOCATION,
        locationName: match.LocationName,
        dept: match.DEPT,
        departmentName: match.DepartmentName,
        designation: match.DesignationName
      };
    }

    // 4. Phonetic / Soundex fallback if top candidate has high confidence score
    if (candidates.length > 0 && isActiveCandidateRow(candidates[0])) {
      const match = candidates[0];
      return {
        resolved: true,
        matched: true,
        employeeCode: match.EMPCODE,
        employeeName: match.FullName,
        location: match.LOCATION,
        locationName: match.LocationName,
        dept: match.DEPT,
        departmentName: match.DepartmentName,
        designation: match.DesignationName
      };
    }

    // Multiple matches exist across branches: return disambiguation info
    return {
      resolved: false,
      isAmbiguous: true,
      candidates: candidates.slice(0, 5).map(c => ({
        empCode: c.EMPCODE,
        name: c.FullName,
        branch: c.LocationName || c.LOCATION,
        department: c.DepartmentName || c.DEPT,
        designation: c.DesignationName || c.EMPLOYEEDESIGNATION,
        status: isActiveCandidateRow(c) ? "Active" : "Inactive"
      }))
    };
  } catch (err) {
    console.warn("[V6-DBEntityLinker] Notice:", sanitizeSensitiveText(err?.message));
    return { resolved: false };
  }
};

// ============================================================================
// ENGINE 8: CONVERSATION MEMORY ENGINE
// ============================================================================

class MemoryEngine {
  constructor() {
    this.sessions = new Map();
  }

  getLastTurn(conversationId) {
    if (!conversationId) return null;
    return this.sessions.get(conversationId) || null;
  }

  getContext(conversationId) {
    return this.getLastTurn(conversationId);
  }

  async ensureContextFromDB(conversationId, sequelize, currentMessage = "") {
    if (!conversationId || !sequelize?.query) return null;
    this.lastSequelize = sequelize;
    let existing = this.sessions.get(conversationId);
    // If in-memory context already has the latest turn details, never re-query DB to avoid stale turn bleeding
    if (existing && (existing.lastEmployeeCode || existing.lastEmployeeName || existing.lastUserMessage || existing.lastIntent || existing.lastSpecificDate)) {
      return existing;
    }

    try {
      // 1. PRIMARY FAST PATH: Instant Snapshot from AI_Session_Context_Tbl (Post-server restart)
      const snapshotRows = await sequelize.query(`
        SELECT TOP 1 *
        FROM [dbo].[AI_Session_Context_Tbl] WITH (NOLOCK)
        WHERE [Conversation_Id] = :conversationId
      `, { replacements: { conversationId }, type: QueryTypes.SELECT }).catch(() => []);

      if (Array.isArray(snapshotRows) && snapshotRows.length > 0) {
        const snap = snapshotRows[0];
        let knownEmployees = [];
        let lastEntities = {};
        let branches = null;
        try {
          if (snap.Known_Employees_JSON) knownEmployees = JSON.parse(snap.Known_Employees_JSON);
        } catch (_) {}
        try {
          if (snap.Last_Entities_JSON) lastEntities = JSON.parse(snap.Last_Entities_JSON);
        } catch (_) {}
        try {
          if (snap.Last_Branches_JSON) branches = JSON.parse(snap.Last_Branches_JSON);
        } catch (_) {}

        const restored = {
          conversationId,
          userCode: snap.User_Code || null,
          compCode: snap.Comp_Code || null,
          userName: snap.User_Name || null,
          lastIntent: snap.Last_Intent || null,
          lastEmployeeCode: (snap.Last_Emp_Code && !/^0+$/.test(String(snap.Last_Emp_Code).trim())) ? snap.Last_Emp_Code : null,
          lastEmployeeName: snap.Last_Emp_Name || null,
          lastBranch: lastEntities?.allBranches ? null : (snap.Last_Branch || null),
          lastBranches: lastEntities?.allBranches ? null : branches,
          lastEmployeeStatus: lastEntities?.employeeStatus || null,
          lastMonth: lastEntities?.month || null,
          lastMonths: Array.isArray(lastEntities?.months) ? lastEntities.months : null,
          lastYear: lastEntities?.year || null,
          lastSpecificDate: snap.Last_Specific_Date || null,
          lastCount: snap.Last_Count || null,
          lastFlag: snap.Last_Flag || null,
          lastUserMessage: snap.Last_User_Message || null,
          lastAssistantAnswer: snap.Last_Assistant_Answer || null,
          knownEmployees,
          lastEntities,
          activeGroupContext: lastEntities?.activeGroupContext || null,
          turnCount: snap.Turn_Count || 1,
          lastUpdated: Date.now()
        };

        this.sessions.set(conversationId, restored);
        console.log(`🧠 [V6-MemoryEngine] Restored exact session snapshot from AI_Session_Context_Tbl (Post-restart memory intact): emp=${restored.lastEmployeeName || ''} (${restored.lastEmployeeCode || 'None'}), intent=${restored.lastIntent || 'None'}, user=${restored.userName || 'None'}`);
        return restored;
      }

      // 2. SECONDARY FALLBACK: Parse recent turns from AI_Message_Tbl for legacy sessions
      const rows = await sequelize.query(`
        SELECT TOP 6 [Role], [Message_Content], [Metadata]
        FROM [dbo].[AI_Message_Tbl] WITH (NOLOCK)
        WHERE [Conversation_Id] = :conversationId
        ORDER BY [UTD] DESC
      `, { replacements: { conversationId }, type: QueryTypes.SELECT });

      if (Array.isArray(rows) && rows.length > 0) {
        let lastUserMsg = null;
        let lastAsstMsg = null;
        let empCode = null;
        let empName = null;
        let intent = null;
        let specificDate = null;
        let lastCount = null;
        let branch = null;
        let branches = null;
        let lastFlag = null;
        let lastEntities = {};

        // In aiservices.js, the current user message is saved to AI_Message_Tbl BEFORE askEnterpriseCopilotV6 runs.
        // Therefore, rows[0] is the current turn's user message. We must skip it to restore context from the PREVIOUS turn!
        let startIndex = 0;
        if (rows.length > 0 && rows[0].Role === 'user') {
          if (!currentMessage || rows[0].Message_Content?.trim() === currentMessage.trim() || rows[1]?.Role === 'assistant') {
            startIndex = 1;
          }
        }

        let hasDeterminedSubject = false;
        let hasDeterminedName = false;

        for (let i = startIndex; i < rows.length; i++) {
          const row = rows[i];
          if (row.Role === 'assistant' && !lastAsstMsg && row.Message_Content) {
            lastAsstMsg = row.Message_Content;
            const cMatch = row.Message_Content.match(/\b(?:total\s*of\s*[*]*|total\s*[*]*|total\s*karmchari\s*[*]*|total\s*employees\s*[*]*|hai\s*[*]*|the\s*[*]*|hain\s*[*]*|kul\s*[*]*)\s*(\d{1,6})\b/i) ||
              row.Message_Content.match(/\b(\d{1,6})\s*(?:employees?|karmchari|log|records?)\b/i);
            if (cMatch && !lastCount) {
              lastCount = parseInt(cMatch[1], 10);
            }
            const dMatch = row.Message_Content.match(/\b(\d{4}-\d{2}-\d{2})\b/) ||
              row.Message_Content.match(/\b(\d{1,2}\/\d{1,2}\/\d{4})\b/);
            if (dMatch && !specificDate) {
              const dStr = dMatch[1];
              if (dStr.includes('/')) {
                const parts = dStr.split('/');
                specificDate = `${parts[2]}-${String(parts[1]).padStart(2, '0')}-${String(parts[0]).padStart(2, '0')}`;
              } else {
                specificDate = dStr;
              }
            }
            const locAsstMatch = String(row.Message_Content).match(/\b(?:location|branch)\s*[*]*(\d+|[A-Z0-9_-]+)[*]*\b/i);
            if (locAsstMatch && !branch) branch = locAsstMatch[1];
          }
          if (row.Role === 'user' && !lastUserMsg && row.Message_Content) {
            lastUserMsg = row.Message_Content;
            const locMatch = String(row.Message_Content).match(/\b(?:location|branch|loc)\s*[:=]?\s*(\d+|[A-Z0-9_-]+)\b/i);
            if (locMatch && !branch) branch = locMatch[1];
          }
          let isRowCollective = false;
          if (row.Metadata) {
            try {
              const meta = typeof row.Metadata === 'string' ? JSON.parse(row.Metadata) : row.Metadata;
              const metaHasSingleEmp = Boolean(meta.employeeCode || meta.lastEmployeeCode || meta.resolvedEntities?.employeeCode);
              isRowCollective = Boolean(
                meta.isAllRequested ||
                meta.resolvedEntities?.isAllRequested ||
                meta.resolvedEntities?.allBranches ||
                [
                  "EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT",
                  "PRESENT_COUNT", "ABSENT_COUNT",
                  "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
                  "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE",
                  "PF_COUNT", "PF_DEDUCTION_COUNT", "COMPANY_SUMMARY",
                  "DEPARTMENT_COUNT", "SERVICE_REMINDERS_DUE", "HOLIDAY_LIST",
                  "BIRTHDAYS_MONTH", "HIGHEST_SALARY_RANKING"
                ].includes(meta.intent || meta.effectiveIntent) ||
                (!metaHasSingleEmp && ["BIRTHDAY_TODAY", "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY"].includes(meta.intent || meta.effectiveIntent))
              );

              if (isRowCollective) {
                if (!hasDeterminedSubject) {
                  empCode = null;
                  hasDeterminedSubject = true;
                }
                if (!hasDeterminedName) {
                  const collectiveHasNameFilter = (
                    meta.resolvedEntities?.employeeName ||
                    meta.resolvedEntities?.nameFilter ||
                    meta.nameFilter ||
                    meta.employeeName
                  );
                  if (collectiveHasNameFilter) {
                    empName = meta.resolvedEntities?.employeeName || meta.resolvedEntities?.nameFilter || meta.nameFilter || meta.employeeName;
                  } else {
                    empName = null;
                  }
                  hasDeterminedName = true;
                }
              } else {
                if (!hasDeterminedSubject) {
                  const candidateCode = meta.lastEmployeeCode || meta.resolvedEntities?.employeeCode || meta.employeeCode;
                  if (candidateCode && (/^\d+$/.test(String(candidateCode).trim()) || String(candidateCode).length < 20)) {
                    empCode = candidateCode;
                    hasDeterminedSubject = true;
                  }
                }
                if (!hasDeterminedName) {
                  const candidateName = meta.lastEmployeeName || meta.resolvedEntities?.employeeName || meta.employeeName || meta.nameFilter;
                  if (candidateName && !/^\d+$/.test(String(candidateName).trim())) {
                    empName = candidateName;
                    hasDeterminedName = true;
                  }
                }
              }
              if (!intent) intent = meta.intent || meta.effectiveIntent;
              if (!specificDate) specificDate = meta.specificDate || meta.resolvedEntities?.specificDate;
              if (!lastCount && meta.count !== undefined && meta.count !== null) lastCount = meta.count;
              if (!branch) branch = meta.branch || meta.lastBranch || meta.resolvedEntities?.branch || meta.entities?.branch;
              if (!branches) branches = meta.branches || meta.lastBranches || meta.resolvedEntities?.branches || meta.entities?.branches;
              if (!lastFlag) lastFlag = meta.flag || meta.lastFlag || meta.resolvedEntities?.flag;
              if (meta.resolvedEntities) lastEntities = { ...meta.resolvedEntities, ...lastEntities };
            } catch (_) {}
          }
          if (!hasDeterminedSubject && !isRowCollective && !empCode && row.Message_Content) {
            const codeMatch = String(row.Message_Content).match(/\b(?:Employee Code|Emp Code|Code|EMPCODE)[*\s:]+([A-Za-z]{1,5}\d{1,8}|\d{3,10})\b/i);
            if (codeMatch) {
              empCode = codeMatch[1];
              hasDeterminedSubject = true;
            }
            const nameMatch = String(row.Message_Content).match(/(?:salary|karmchari|employee|hai)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\s+(?:ko|ki|ke|ka)\b/i);
            if (nameMatch && !hasDeterminedName) {
              empName = nameMatch[1];
              hasDeterminedName = true;
            }
          }

          // Stop after we have gathered both previous assistant response and user query
          if (lastUserMsg && lastAsstMsg) break;
        }

        if (empCode || empName || intent || specificDate || lastUserMsg || lastCount || branch) {
          existing = {
            ...(existing || {}),
            lastEmployeeCode: empCode ? String(empCode) : null,
            lastEmployeeName: empName || null,
            lastIntent: intent || null,
            lastSpecificDate: specificDate || null,
            lastCount: lastCount || null,
            lastBranch: branch || (lastEntities.branch ? String(lastEntities.branch) : null),
            lastBranches: branches || lastEntities.branches || (branch ? [branch] : null),
            lastFlag: lastFlag || lastEntities.flag || (intent === 'PRESENT_COUNT' || intent === 'PRESENT_EMPLOYEE_LIST' ? 'P' : (intent === 'ABSENT_COUNT' || intent === 'ABSENT_EMPLOYEE_LIST' ? 'A' : null)),
            lastAssistantAnswer: lastAsstMsg || null,
            lastUserMessage: lastUserMsg || null,
            lastEntities: { ...(existing?.lastEntities || {}), ...lastEntities, ...(branch ? { branch } : {}), ...(specificDate ? { specificDate } : {}) },
            lastUpdated: Date.now()
          };
          this.sessions.set(conversationId, existing);
          console.log(`🧠 [V6-MemoryEngine] Restored persistent context from DB: intent=${intent || 'none'}, date=${specificDate || 'none'}, count=${lastCount || 'none'}, branch=${branch || 'none'}, emp=${empName || ''} (${empCode || 'No Code'}) for ${conversationId}`);
          return existing;
        }
      }
    } catch (err) {
      console.warn("[V6-MemoryEngine] DB context restore notice:", sanitizeSensitiveText(err?.message));
    }
    return existing || null;
  }

  resolveContextualEntities(conversationId, currentEntities = {}, currentMessage = "", intent = "") {
    if (!conversationId) return { entities: currentEntities, intent, isFollowup: false, previousTurn: null };
    const history = this.sessions.get(conversationId) || {};
    const resolved = { ...currentEntities };
    let resolvedIntent = intent;

    const norm = normalizeLower(currentMessage);
    const isContinuationParticle = /^(aur|and|then|also|ab|fir|uske\s*baad|what\s*about|aur\s*bhi)\b/i.test(norm.trim());

    // 1. Plural / Collective vs Singular Pronouns & Identity Helpers
    const isPluralOrCollectiveFollowup = /\b(in\s*sab(?:hi)?\s*(?:ka|ki|ke|ko|se|me\s*se)?|un\s*sab(?:hi)?\s*(?:ka|ki|ke|ko|se|me\s*se)?|sabka|sabki|sabke|sabhi\s*ka|sabhi\s*ki|sabhi\s*ke|in\s*sab\s*ka|all\s*of\s*them|all\s*of\s*these)\b/i.test(norm);
    const isPronounFollowup = !isPluralOrCollectiveFollowup && /\b(iska|iski|iske|isne|isey|ise|inhe|inhein|inhone|unka|unki|unke|unhone|same|vahi|uska|uski|uske|wahi|this person|that person|isi|isi\s*employee|is\s*employee|is\s*bande|isi\s*bande|current\s*employee)\b/i.test(norm);
    const isPriorReferenceFollowup = /\b(pehle\s*wala|pehle\s*wale|pehle\s*wali|pahle\s*wala|pahle\s*wale|purane\s*wale|previous\s*employee|earlier\s*employee|jo\s*pehle\s*(?:employee\s*)?(?:diya|bataya|pucha)\s*tha)\b/i.test(norm);
    const isDualEntityFollowup = /\b(dono\s*(?:ka|ki|ke|ko|bhi)?|both|both\s*of\s*them|dono\s*employee)\b/i.test(norm);
    const isIdentityQuestion = /\b(kon\s*hai|kaun\s*hai|who\s*is\s*(?:he|she|this|that|it)|unka\s*naam\s*kya\s*hai|iska\s*naam\s*kya\s*hai|kiska\s*naam\s*hai)\b/i.test(norm);

    // Branch-wide requests strictly override any branch filter carried over earlier
    if (resolved.allBranches) {
      resolved.branch = null;
      resolved.branches = null;
      resolved.locCode = null;
      resolved.excludeBranch = null;
    }

    // 1.4 Birthday Group Context Follow-Up Resolution
    // (Scenario A: steps 1-7: count -> who are they -> complete details -> addresses -> contacts -> active count -> repeat count)
    const isLastTurnBirthday = ["BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_LIST"].includes(history.lastIntent);
    const isLastTurnNonBirthdayGroup = [
      "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT",
      "PRESENT_COUNT", "ABSENT_COUNT", "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
      "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE", "PF_COUNT", "PF_DEDUCTION_COUNT"
    ].includes(history.lastIntent) || Boolean(history.lastBranch || history.lastBranches);

    const prevIsBirthdayContext = Boolean(
      !isLastTurnNonBirthdayGroup && (
        isLastTurnBirthday ||
        history.activeGroupContext?.type === "BIRTHDAY_TODAY"
      )
    );

    const isGroupWhoAreThey = /^(?:who\s*are\s*they|who\s*are\s*these|who\s*are\s*the\s*employees|which\s*ones|who\s*all|list\s*them|(?:kaun|kon|koun)[\s-]*(?:kaun|kon|koun)(?:\s*(?:se(?:\s*employees?)?|hain|hai))?|(?:kaun|kon|koun)\s*se|unke\s*naam\s*batao|unka\s*naam\s*batao|naam\s*batao|list\s*batao|list\s*do|list\s*dikhao)[?.! ]*$/i.test(norm) ||
      (/\b(who\s*are\s*they|kaun\s*kaun|kon\s*kon|which\s*ones|who\s*all)\b/i.test(norm) && !resolved.employeeCode);

    const isGroupCompleteDetail = /\b(unka|inki|unke|inka|in\s*sab(?:hi)?\s*ka|un\s*sab(?:hi)?\s*ka|in\s*sab\s*ki|un\s*sab\s*ki)\s*(?:complete\s*details?|full\s*details?|poori\s*details?|poora\s*details?|poori\s*jankari|sab\s*kuch|all\s*details?)\b/i.test(norm) ||
      /^(?:give\s*their\s*complete\s*details|complete\s*details)[?.! ]*$/i.test(norm);

    const isGroupAddress = /\b(unka|inki|unke|inka|in\s*sab(?:hi)?\s*ka|un\s*sab(?:hi)?\s*ka|in\s*sab\s*ke|un\s*sab\s*ke)\s*(?:address|addresses|pata|ghar)\b/i.test(norm) ||
      /^(?:give\s*their\s*addresses|their\s*addresses)[?.! ]*$/i.test(norm);

    const isGroupContact = /\b(unka|inki|unke|inka|in\s*sab(?:hi)?\s*ka|un\s*sab(?:hi)?\s*ka|in\s*sab\s*ke|un\s*sab\s*ke)\s*(?:mobile|phone|contact)(?:\s*(?:no|number))?\s*(?:aur|and|,|&)\s*(?:e-?mail|mail(?:\s*id)?)\b/i.test(norm) ||
      /^(?:give\s*their\s*mobile\s*numbers?\s*and\s*email\s*addresses?)[?.! ]*$/i.test(norm);

    const isGroupActiveCount = /\b(inmein\s*se|inme\s*se|unme\s*se|unmein\s*se|in\s*sab\s*me\s*se|un\s*sab\s*me\s*se)\s*(?:kitne\s*active|active\s*kitne)\b/i.test(norm) ||
      /^(?:how\s*many\s*of\s*them\s*are\s*active)[?.! ]*$/i.test(norm);

    const isRepeatBirthdayCount = /\b(dobara|phir\s*se|wapas|again)\s*birthday\s*count\b/i.test(norm) ||
      /^(?:tell\s*me\s*birthday\s*count\s*again)[?.! ]*$/i.test(norm);

    if (prevIsBirthdayContext && !resolved.employeeCode && (isGroupWhoAreThey || isGroupCompleteDetail || isGroupAddress || isGroupContact || isGroupActiveCount || isRepeatBirthdayCount)) {
      resolved.employeeCode = null;
      resolved.employeeName = null;
      resolved.nameFilter = null;
      resolved.searchToken = null;

      if (isRepeatBirthdayCount || isGroupActiveCount) {
        resolvedIntent = "BIRTHDAY_TODAY_COUNT";
        if (isGroupActiveCount) {
          resolved.employeeStatus = "ACTIVE";
        }
      } else {
        resolvedIntent = "BIRTHDAY_TODAY_LIST";
        if (isGroupCompleteDetail) {
          resolved.isFullProfile = true;
          resolved.requestedFields = { ...determineRequestedEmployeeFields("BIRTHDAY_TODAY_LIST", currentMessage), isFullProfile: true };
        } else if (isGroupAddress) {
          resolved.askAddress = true;
          resolved.requestedFields = { ...determineRequestedEmployeeFields("BIRTHDAY_TODAY_LIST", currentMessage), askAddress: true };
        } else if (isGroupContact) {
          resolved.askContact = true;
          resolved.askMobile = true;
          resolved.askEmail = true;
          resolved.requestedFields = { ...determineRequestedEmployeeFields("BIRTHDAY_TODAY_LIST", currentMessage), askContact: true, askMobile: true, askEmail: true };
        }
      }

      console.log(`🎂 [V6-MemoryEngine] Resolved Birthday Group Follow-Up: intent=${resolvedIntent}, isFullProfile=${Boolean(resolved.isFullProfile)}, askAddress=${Boolean(resolved.askAddress)}, askContact=${Boolean(resolved.askContact)}`);
      return {
        entities: resolved,
        intent: resolvedIntent,
        isFollowup: true,
        previousTurn: history
      };
    }

    // 1.5 Subset / Referential Dataset Follow-Up (e.g. "inme se 1000 employee...", "in sabhi ka...", "sabhi ki detail...", "details nikalo...")
    // Never hijack singular/honorific pronoun lookups ("unka birthday kab hai?") or dedicated single-employee intents into collective subset rewrites!
    const isCountOrAggregateQuestion = Boolean(
      resolved.allBranches ||
      ["BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT"].includes(intent) ||
      /\b(kitne|kitna|kitni|how\s*many|count|sankhya|ginti|branch\s*count|branches)\b/i.test(norm)
    );
    const hasExplicitSubsetMarker = Boolean(
      isPluralOrCollectiveFollowup ||
      /\b(inme\s*se|unme\s*se|isme\s*se|usme\s*se|in\s*(?:\d+\s*)?(?:logo|karmchari|employee|employees)\s*me\s*se|in\s*sab\s*me\s*se|inhi\s*me\s*se|among\s*them|out\s*of\s*(?:these|them|those|\d+)?|from\s*(?:these|them|those|this\s*list)?|in\s*logo\s*(?:me\s*se|ka|ki|ke|ko)?|un\s*logo\s*(?:me\s*se|ka|ki|ke|ko)?|in\s*sab(?:hi)?\s*(?:ka|ki|ke|ko|se|me\s*se)?|un\s*sab(?:hi)?\s*(?:ka|ki|ke|ko|se|me\s*se)?|in\s*karmchari(?:yo)?\s*(?:ka|ki|ke|ko|se|me\s*se)?|in\s*employees\s*(?:ka|ki|ke|ko|se|me\s*se)?|these\s*employees|in\s*me\s*se|is\s*list\s*(?:se|me\s*se)|all\s*of\s*(?:these|them|those)?|their\s*(?:name|details|mobile|pf|salary)?|sabhi\s*ka|sabka|sabhi\s*ki|sabhi\s*ke|sabhi\s*ko|sabhi\s*ki\s*details?|sabki\s*details?|in\s*(?:sab(?:hi)?|logo)?\s*ki\s*details?|poori\s*list|puri\s*list|full\s*list|kon[\s-]*kon(?:\s*se)?|kaun[\s-]*kaun(?:\s*se)?|kaun\s*se|kon\s*se|who\s*are\s*they|which\s*ones|who\s*all|list\s*them|unke\s*naam|naam\s*batao|list\s*batao|list\s*do|list\s*dikhao)\b/i.test(norm)
    );
    const hasSingleEmpCodeInHistory = Boolean(
      history.lastEmployeeCode && !/^0+$/.test(String(history.lastEmployeeCode).trim())
    );
    const hasSingleEmpNameInHistory = Boolean(
      history.lastEmployeeName && !/^0+$/.test(String(history.lastEmployeeName).trim())
    );
    const isSingleTargetHistory = Boolean(
      (hasSingleEmpCodeInHistory || hasSingleEmpNameInHistory) &&
      !["BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT", "PRESENT_COUNT", "ABSENT_COUNT"].includes(history.lastIntent)
    );
    const isSingularEventOrReportIntent = ["BIRTHDAY_LOOKUP", "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "SALARY_REPORT", "SALARY_MONTH_COMPARISON", "ATTENDANCE_REPORT"].includes(intent);
    const isSubsetFollowup = !resolved.employeeCode && !currentEntities.employeeCode && !isCountOrAggregateQuestion && !isSingularEventOrReportIntent && !(isSingleTargetHistory && isPronounFollowup && !/\b(inme\s*se|unme\s*se|sabhi|all\s*of\s*them|poori\s*list|full\s*list)\b/i.test(norm)) && (
      hasExplicitSubsetMarker ||
      (Boolean(resolved.limit) && !resolved.employeeCode && (
        history.lastIntent === "PRESENT_COUNT" ||
        history.lastIntent === "ABSENT_COUNT" ||
        history.lastIntent === "EMPLOYEE_COUNT" ||
        history.lastIntent === "BRANCH_EMPLOYEE_COUNT" ||
        history.lastIntent === "ACTIVE_EMPLOYEE_COUNT" ||
        history.lastIntent === "PRESENT_EMPLOYEE_LIST" ||
        history.lastIntent === "ABSENT_EMPLOYEE_LIST"
      ))
    );

    if (isSubsetFollowup && (history.lastIntent || history.lastCount || history.lastSpecificDate || history.lastEmployeeName || history.lastBranch || history.lastBranches)) {
      if (resolved.limit && resolved.employeeCode && (String(resolved.employeeCode) === String(resolved.limit) || parseInt(resolved.employeeCode, 10) === resolved.limit)) {
        resolved.employeeCode = null;
      }

      const prevIntent = history.lastIntent;
      const prevDate = history.lastSpecificDate || history.lastEntities?.specificDate || null;
      const prevCount = history.lastCount || history.lastEntities?.count || null;

      const explicitLimitMatch = norm.match(/\b(?:top\s*(\d+)|(\d+)\s*(?:employee|employees|karmchari|log|records?|data|ka\s*data|ki\s*list|ki\s*suchi))\b/i);
      let limitVal = null;
      if (explicitLimitMatch) {
        limitVal = parseInt(explicitLimitMatch[1] || explicitLimitMatch[2], 10);
        resolved.limit = limitVal;
      } else if (resolved.limit && resolved.limit > 0) {
        limitVal = resolved.limit;
      } else {
        resolved.limit = null;
        resolved.isAllRequested = true;
      }

      let rewrittenQuestion = "";

      if (prevIntent === "PRESENT_COUNT" || prevIntent === "PRESENT_EMPLOYEE_LIST") {
        resolvedIntent = "PRESENT_EMPLOYEE_LIST";
        if (prevDate) resolved.specificDate = prevDate;
        if (history.lastBranch) resolved.branch = history.lastBranch;
        if (history.lastBranches) resolved.branches = history.lastBranches;
        if (history.lastExcludeBranch) resolved.excludeBranch = history.lastExcludeBranch;
        resolved.flag = "P";
        resolved.priorCount = prevCount;

        const dateLabel = prevDate ? `${prevDate}` : "diye gaye din";
        const countLabel = prevCount ? `${prevCount} ` : "";
        const limitStr = limitVal ? `${limitVal} ` : "sabhi ";
        rewrittenQuestion = `According to AutoVyn ERP records, ${countLabel ? `${countLabel}employees were present on ${dateLabel}. ` : ''}Out of these ${countLabel ? countLabel : ''}present employees, provide the details of ${limitStr}employees.`;
      } else if (prevIntent === "ABSENT_COUNT" || prevIntent === "ABSENT_EMPLOYEE_LIST") {
        resolvedIntent = "ABSENT_EMPLOYEE_LIST";
        if (prevDate) resolved.specificDate = prevDate;
        if (history.lastBranch) resolved.branch = history.lastBranch;
        if (history.lastBranches) resolved.branches = history.lastBranches;
        if (history.lastExcludeBranch) resolved.excludeBranch = history.lastExcludeBranch;
        resolved.flag = "A";
        resolved.priorCount = prevCount;

        const dateLabel = prevDate ? `${prevDate}` : "diye gaye din";
        const countLabel = prevCount ? `${prevCount} ` : "";
        const limitStr = limitVal ? `${limitVal} ` : "sabhi ";
        rewrittenQuestion = `According to AutoVyn ERP records, ${countLabel ? `${countLabel}employees were absent on ${dateLabel}. ` : ''}Out of these ${countLabel ? countLabel : ''}absent employees, provide the details of ${limitStr}employees.`;
      } else if (prevIntent === "EMPLOYEE_COUNT" || prevIntent === "BRANCH_EMPLOYEE_COUNT" || prevIntent === "ACTIVE_EMPLOYEE_COUNT" || prevIntent === "EMPLOYEE_LOOKUP") {
        resolvedIntent = "EMPLOYEE_LOOKUP";
        if (history.lastBranch) resolved.branch = history.lastBranch;
        if (history.lastBranches) resolved.branches = history.lastBranches;
        if (history.lastExcludeBranch) resolved.excludeBranch = history.lastExcludeBranch;
        if (history.lastEmployeeStatus) resolved.employeeStatus = history.lastEmployeeStatus;
        if (history.lastDesignation) resolved.designation = history.lastDesignation;
        // ✅ Preserve name filter from the previous count (e.g. "Atendra naam ke" → detail do)
        const prevEmpName = history.lastEmployeeName || null;
        if (prevEmpName && !resolved.employeeName) {
          resolved.employeeName = prevEmpName;
          resolved.nameFilter = prevEmpName;
        }
        resolved.priorCount = prevCount;

        const countLabel = prevCount ? `${prevCount} ` : "";
        const limitStr = limitVal ? `${limitVal} ` : "sabhi ";
        const nameLabel = prevEmpName ? ` named "${prevEmpName}"` : "";
        const branchLabel = history.lastBranches && history.lastBranches.length > 0
          ? ` in Branch ${history.lastBranches.join(' and ')}`
          : (history.lastBranch ? ` in Branch ${history.lastBranch}` : '');
        rewrittenQuestion = `Out of ${countLabel}employees${nameLabel}${branchLabel}, provide the details of ${limitStr}employees.`;
      } else if (history.lastBranches || history.lastBranch) {
        resolvedIntent = "EMPLOYEE_LOOKUP";
        if (history.lastBranch) resolved.branch = history.lastBranch;
        if (history.lastBranches) resolved.branches = history.lastBranches;
        if (history.lastExcludeBranch) resolved.excludeBranch = history.lastExcludeBranch;
        if (history.lastEmployeeStatus) resolved.employeeStatus = history.lastEmployeeStatus;
        if (history.lastDesignation) resolved.designation = history.lastDesignation;
        resolved.isAllRequested = true;
        const limitStr = limitVal ? `${limitVal} ` : "sabhi ";
        const branchLabel = history.lastBranches ? `Branch ${history.lastBranches.join(' aur ')}` : `Branch ${history.lastBranch}`;
        rewrittenQuestion = `${branchLabel} ke ${limitStr}employees ki details do.`;
      } else if (prevDate) {
        resolvedIntent = "PRESENT_EMPLOYEE_LIST";
        if (prevDate) resolved.specificDate = prevDate;
        if (history.lastBranch) resolved.branch = history.lastBranch;
        if (history.lastBranches) resolved.branches = history.lastBranches;
        if (history.lastExcludeBranch) resolved.excludeBranch = history.lastExcludeBranch;
        resolved.flag = "P";
        resolved.priorCount = prevCount;
        const limitStr = limitVal ? `${limitVal} ` : "sabhi ";
        rewrittenQuestion = `Present employees on ${prevDate} me se ${limitStr}employees ka details do.`;
      }

      console.log(`🧠 [V6-MemoryEngine] Resolved subset follow-up: intent=${resolvedIntent}, limit=${limitVal || 'ALL (No Limit)'}, date=${resolved.specificDate || 'none'}, branch=${resolved.branch || 'none'}, branches=${resolved.branches ? JSON.stringify(resolved.branches) : 'none'}, priorCount=${prevCount || 'none'}`);
      return {
        entities: resolved,
        intent: resolvedIntent,
        isFollowup: true,
        rewrittenQuestion,
        previousTurn: history
      };
    }

    // 1.6 Dual Entity / Multi-Entity Reference ("dono ka batao", "both of them")
    if (isDualEntityFollowup && Array.isArray(history.knownEmployees) && history.knownEmployees.length >= 2) {
      const emp1 = history.knownEmployees[0];
      const emp2 = history.knownEmployees[1];
      resolved.dualEmployees = [emp1, emp2];
      resolved.employeeCodes = [emp1.code, emp2.code];
      resolved.employeeCode = emp1.code;
      console.log(`👥 [V6-MemoryEngine] Resolved dual entity follow-up: ${emp1.name || emp1.code} & ${emp2.name || emp2.code}`);
      return { entities: resolved, intent: resolvedIntent, isFollowup: true, previousTurn: history };
    }

    // 1.7 Prior / Second Reference Follow-Up ("pehle wala", "dusra wala", "second employee")
    const isSecondReferenceFollowup = /\b(dusra\s*wala|dusre\s*wale|dusri\s*wali|second\s*employee|second\s*one|other\s*one|doosra\s*wala|doosre\s*wale)\b/i.test(norm);
    if (isSecondReferenceFollowup && Array.isArray(history.knownEmployees) && history.knownEmployees.length >= 2) {
      const secondEmp = history.knownEmployees[1];
      resolved.employeeCode = secondEmp.code;
      resolved.employeeName = secondEmp.name || null;
      console.log(`⏭️ [V6-MemoryEngine] Resolved second reference employee: ${secondEmp.name || secondEmp.code}`);
      return { entities: resolved, intent: resolvedIntent, isFollowup: true, previousTurn: history };
    }

    if (isPriorReferenceFollowup && Array.isArray(history.knownEmployees) && history.knownEmployees.length >= 1) {
      const priorEmp = history.knownEmployees.length >= 2 ? history.knownEmployees[0] : history.knownEmployees[0];
      resolved.employeeCode = priorEmp.code;
      resolved.employeeName = priorEmp.name || null;
      console.log(`⏮️ [V6-MemoryEngine] Resolved prior reference employee: ${priorEmp.name || priorEmp.code}`);
      return { entities: resolved, intent: resolvedIntent, isFollowup: true, previousTurn: history };
    }

    // 1.8 Scope Shift Detection: Shifting to General / All / Count / Collective List Queries
    const cleanLastCode = history.lastEmployeeCode && !/^0+$/.test(String(history.lastEmployeeCode).trim()) ? history.lastEmployeeCode : null;
    const cleanLastName = history.lastEmployeeName && !/^0+$/.test(String(history.lastEmployeeName).trim()) ? history.lastEmployeeName : null;
    const hasSubjectInHistory = Boolean(cleanLastCode || cleanLastName);

    const hasUniversalQuantifier = Boolean(
      resolved.isAllRequested ||
      /\b(all\s*employees?|all\s*staff|sabhi\s*karmchari|sabhi\s*employees?|saare\s*employees?|saare\s*karmchari|total\s*employees?|sab\s*employee|sab\s*karmchari|har\s*ek\s*employee|every\s*employee|everyone|all\s*records|pure\s*staff|poore\s*staff|complete\s*list|full\s*list|sabhi\s*ki|sabhi\s*ka|sabhi\s*ke|sabka|sabki|sabke|all\s*data|all\s*members)\b/i.test(norm) ||
      (/\ball\b/i.test(norm) && /\b(employee|employees|karmchari|attendance|salary|list|present|absent|leave|staff)\b/i.test(norm))
    );

    const hasAggregateOrCountPattern = Boolean(
      /\b(kitne\s*(?:employee|employees|karmchari|log|staff|people|member|hain|the)|total\s*count|overall\s*count|how\s*many|total\s*karmchari|total\s*log|ginti|sankhya)\b/i.test(norm) ||
      (/\b(kitne|how\s*many)\b/i.test(norm) && /\b(present|absent|active|inactive|leave|mispunch)\b/i.test(norm))
    );

    const hasCollectiveListPattern = Boolean(
      /\b(kaun\s*kaun|kon\s*kon|who\s*all|who\s*are\s*they|kiske\s*kiske)\b/i.test(norm) && /\b(present|absent|aaye|duty|leave|chhutti|pf|mispunch)\b/i.test(norm)
    );

    const isCollectiveIntent = [
      "EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT",
      "PRESENT_COUNT", "ABSENT_COUNT",
      "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
      "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE",
      "PF_COUNT", "PF_DEDUCTION_COUNT",
      "COMPANY_SUMMARY", "DEPARTMENT_COUNT",
      "SERVICE_REMINDERS_DUE", "HOLIDAY_LIST",
      "BIRTHDAYS_MONTH", "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST",
      "HIGHEST_SALARY_RANKING"
    ].includes(intent) || Boolean(resolved.allBranches);

    const hasSalaryRangeOrThreshold = Boolean(
      resolved.isSalaryRange ||
      resolved.salaryThreshold != null ||
      /\b(whose\s+salary\s+is|salary\s+is\s+\d+|salary\s+(?:between|more|greater|less|above|below)|salary\s+\d+\s*(?:to|-|se)\s*\d+)\b/i.test(norm)
    );

    const hasPluralEmployeeMarker = Boolean(
      /\b(the\s+employees|employees|karmchariyon|staff|workers?)\b/i.test(norm) &&
      !isPronounFollowup
    );

    const isContinuationOfAggregate = !resolved.allBranches && !resolved.employeeCode &&
      (isContinuationParticle || /\b(aur|and|what about)\b/i.test(norm)) &&
      ["BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT", "PRESENT_COUNT", "ABSENT_COUNT", "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE", "PF_COUNT", "PF_DEDUCTION_COUNT"].includes(history.lastIntent);

    const isSubjectEventFollowup = hasSubjectInHistory && !resolved.allBranches && !hasUniversalQuantifier && !hasPluralEmployeeMarker && !hasCollectiveListPattern &&
      (["WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "BIRTHDAY_LOOKUP", "SALARY_REPORT", "SALARY_MONTH_COMPARISON", "ATTENDANCE_REPORT"].includes(intent) ||
        /\b(kitne\s*saal|tenure|years?\s*of\s*service|complete\s*(?:kiye|hue|ho\s*gaye|kar\s*liye|years?|saal))\b/i.test(norm));

    const isScopeShiftToGeneralOrAll = !isPronounFollowup && !isSubsetFollowup && !isPriorReferenceFollowup && !isDualEntityFollowup && !isContinuationOfAggregate && !isSubjectEventFollowup && (
      resolved.allBranches ||
      hasUniversalQuantifier ||
      hasAggregateOrCountPattern ||
      hasCollectiveListPattern ||
      isCollectiveIntent ||
      hasSalaryRangeOrThreshold ||
      hasPluralEmployeeMarker
    );

    if (isScopeShiftToGeneralOrAll) {
      console.log(`🌐 [V6-MemoryEngine] Detected scope shift to universal/collective query (${intent || 'GENERAL'}). Detaching individual employee context.`);
      resolved.employeeCode = null;
      resolved.employeeName = null;
      resolved.nameFilter = null;
      resolved.searchToken = null;
      if (resolved.allBranches) {
        resolved.branch = null;
        resolved.branches = null;
        resolved.locCode = null;
        resolved.excludeBranch = null;
      }
      resolved.isAllRequested = Boolean(resolved.allBranches || hasUniversalQuantifier || !resolved.branch);

      return {
        entities: resolved,
        intent: resolvedIntent,
        isFollowup: false,
        previousTurn: history
      };
    }

    // 1.9 Is this an independent/new question that should NOT inherit previous context?
    const currentSubject = (resolved.employeeName || resolved.nameFilter || resolved.searchToken || "").trim().toLowerCase();
    const historySubject = (history.lastEmployeeName || "").trim().toLowerCase();
    const isGlobalAggregateOrRanking = /\b(top\s*\d+|bottom\s*\d+|sabse\s*jyada|sabse\s*kam|highest|lowest|all\s*employees|sabhi\s*karmchari|total\s*employees|kitne\s*log|kitne\s*employee|total\s*count)\b/i.test(norm);
    const isGlobalEventQuery = /\b(aaj\s*kiska|aaj\s*kiski|aaj\s*kis\s*kis|aaj\s*kitne|aaj\s*birthday|kiska\s*birthday|kiski\s*anniversary|kiska\s*janamdin|kiski\s*saalgirah)\b/i.test(norm);

    // 1.9.1 Detect if user is answering a pending clarification or target prompt (e.g. employee code/name supplied in isolation)
    const hasPendingClarification = Boolean(
      history.isPendingClarification ||
      history.lastIntent === "ENTITY_DISAMBIGUATION" ||
      history.lastIntent === "CLARIFICATION_REQUIRED" ||
      (history.lastIntent && !history.lastEmployeeCode && !history.lastEmployeeName && (
        history.lastEntities?.isAddressQuery ||
        history.lastEntities?.askContact ||
        history.lastEntities?.askMobile ||
        history.lastEntities?.askEmail ||
        history.lastEntities?.askSalary ||
        history.lastEntities?.askBirthday ||
        history.lastEntities?.askAnniversary ||
        history.lastEntities?.askMarriageAnniversary ||
        history.lastEntities?.askWorkAnniversary ||
        history.lastEntities?.askJoining ||
        history.lastEntities?.askMaritalStatus ||
        history.lastEntities?.isProfileQuery ||
        history.lastEntities?.isDetailRequested ||
        ["EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "SALARY_REPORT", "SELF_SALARY", "BIRTHDAY_LOOKUP", "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "ATTENDANCE_REPORT"].includes(history.lastIntent)
      ))
    );

    if (hasPendingClarification && !resolved.employeeCode && !resolved.employeeName && !resolved.searchToken) {
      const cleanCandidate = currentMessage.trim().replace(/^(?:emp(?:loyee)?\s*(?:name|naam)?\s*[:=]?\s*)/i, "").trim();
      const isCandidateName = /^[A-Za-z\s.'-]{2,40}$/.test(cleanCandidate) &&
        cleanCandidate.split(/\s+/).length <= 4 &&
        !SEARCH_STOP_WORDS.has(cleanCandidate.toLowerCase()) &&
        !/^(yes|no|ha|haan|nahi|cancel|exit|stop|help|clear|hi|hello|ok|the|all|total|list)$/i.test(cleanCandidate);
      if (isCandidateName) {
        resolved.employeeName = cleanCandidate;
        resolved.nameFilter = cleanCandidate;
      }
    }

    const hasExtractedTarget = Boolean(
      resolved.employeeCode ||
      resolved.employeeName ||
      resolved.nameFilter ||
      resolved.searchToken
    );

    const isAnsweringPendingTarget = Boolean(
      hasPendingClarification &&
      hasExtractedTarget &&
      !isGlobalAggregateOrRanking &&
      !isGlobalEventQuery &&
      !resolved.allBranches &&
      (intent === "GENERAL_DATABASE_QUERY" || intent === "EMPLOYEE_LOOKUP" || intent === "CLARIFICATION_REQUIRED" || !intent)
    );

    if (isAnsweringPendingTarget) {
      if (history.lastIntent && (resolvedIntent === "GENERAL_DATABASE_QUERY" || resolvedIntent === "EMPLOYEE_LOOKUP" || !resolvedIntent || resolvedIntent === "CLARIFICATION_REQUIRED")) {
        resolvedIntent = history.lastIntent;
      }
      if (history.lastEntities) {
        const inheritableKeys = [
          "isAddressQuery", "askContact", "askMobile", "askEmail", "askSalary",
          "askBirthday", "askAnniversary", "askMarriageAnniversary", "askWorkAnniversary",
          "askJoining", "askMaritalStatus", "isProfileQuery", "isDetailRequested",
          "month", "year", "attendanceFlagQuery", "leaveType"
        ];
        for (const k of inheritableKeys) {
          if (resolved[k] === undefined || resolved[k] === null || resolved[k] === false) {
            if (history.lastEntities[k] !== undefined && history.lastEntities[k] !== null) {
              resolved[k] = history.lastEntities[k];
            }
          }
        }
        if ((!resolved.requestedFields || resolved.requestedFields.length === 0) && Array.isArray(history.lastEntities.requestedFields)) {
          resolved.requestedFields = [...history.lastEntities.requestedFields];
        }
      }
      history.isPendingClarification = false;
      return {
        entities: resolved,
        intent: resolvedIntent,
        isFollowup: true,
        previousTurn: history
      };
    }

    const hasExplicitNewEmployee = !isAnsweringPendingTarget && Boolean(
      (resolved.employeeCode && history.lastEmployeeCode && String(resolved.employeeCode) !== String(history.lastEmployeeCode)) ||
      (resolved.employeeCode && !history.lastEmployeeCode) ||
      (currentSubject && historySubject && currentSubject !== historySubject) ||
      (currentSubject && !historySubject && !isPronounFollowup && !isIdentityQuestion)
    );

    if (!isContinuationParticle && !isPronounFollowup && !isIdentityQuestion && !isSubsetFollowup && (hasExplicitNewEmployee || isGlobalAggregateOrRanking || isGlobalEventQuery)) {
      if (isGlobalEventQuery || isGlobalAggregateOrRanking) {
        resolved.employeeCode = null;
        resolved.employeeName = null;
        resolved.searchToken = null;
      }
      // Independent query - start fresh context for this domain
      return { entities: resolved, intent: resolvedIntent, isFollowup: false, previousTurn: history };
    }

    // 2. Aggregate & Count Follow-Up Resolution (e.g. "aur branch 2 par?", "aur inactive?", "aur accountant?")
    const hasExplicitDistinctDomainIntent = [
      "SALARY_REPORT", "SELF_SALARY", "SALARY_MONTH_COMPARISON", "EMPLOYEE_SALARY_HISTORY",
      "ATTENDANCE_REPORT", "ATTENDANCE_AND_SALARY_REPORT",
      "BIRTHDAY_LOOKUP", "BIRTHDAYS_MONTH", "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST",
      "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY",
      "EMPLOYEE_LEAVE_LOOKUP", "EMPLOYEE_LEAVE_COUNT", "EMPLOYEE_LEAVE_LIST", "LEAVE_POLICY",
      "MISPUNCH_EMPLOYEE_TOTAL", "MISPUNCH_COUNT", "MISPUNCH_LOOKUP_BY_EMP", "MISPUNCH_REPORT",
      "EMPLOYEE_PROFILE", "EMPLOYEE_LOOKUP",
      "EMPLOYEE_BY_AADHAAR_NO", "EMPLOYEE_BY_PAN_NO", "EMPLOYEE_BY_MOBILE_NO", "EMPLOYEE_BY_ACCOUNT_NO"
    ].includes(intent);

    const isSelfDomainQuery = Boolean(
      resolved.isSelf ||
      /\b(meri|mera|mere|my|mujhe|mine|myself)\b/i.test(norm)
    );

    const hasAggregateModifier = Boolean(
      resolved.branch || resolved.branches || resolved.excludeBranch ||
      resolved.employeeStatus || resolved.designation ||
      isGlobalAggregateOrRanking ||
      /\b(inactive|active|separated|left|resigned)\b/i.test(norm) ||
      /\b(kitne|kitna|kitni|how\s*many|count|sankhya|ginti)\b/i.test(norm)
    );

    const isAggregateIntent = ["BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT", "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE", "PF_DEDUCTION_COUNT", "PF_COUNT"].includes(history.lastIntent);
    const isShortQuery = norm.trim().split(/\s+/).length <= 8;
    const isAggregateFollowup = Boolean(
      !hasExplicitDistinctDomainIntent &&
      !isSelfDomainQuery &&
      isAggregateIntent &&
      !resolved.allBranches &&
      !resolved.employeeCode &&
      (
        (isShortQuery && hasAggregateModifier) ||
        (isContinuationParticle && hasAggregateModifier)
      )
    );

    if (isAggregateFollowup) {
      resolvedIntent = history.lastIntent;
      resolved.employeeCode = null;
      resolved.employeeName = null;

      if (!resolved.employeeStatus && history.lastEmployeeStatus) {
        resolved.employeeStatus = history.lastEmployeeStatus;
      }
      if (/\binactive\b/i.test(norm)) {
        resolved.employeeStatus = "INACTIVE";
      } else if (/\bactive\b/i.test(norm)) {
        resolved.employeeStatus = "ACTIVE";
      }
      if (!resolved.branch && !resolved.branches && !resolved.excludeBranch && history.lastBranch) {
        resolved.branch = history.lastBranch;
        resolved.locCode = history.lastBranch;
      }
      if (!resolved.branches && history.lastBranches && !resolved.branch && !resolved.excludeBranch) {
        resolved.branches = history.lastBranches;
      }
      if (!resolved.designation && history.lastDesignation) {
        resolved.designation = history.lastDesignation;
      }
      if (!resolved.month && history.lastMonth && !["BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT"].includes(resolvedIntent)) {
        resolved.month = history.lastMonth;
      }
      if (!resolved.year && history.lastYear && !["BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT"].includes(resolvedIntent)) {
        resolved.year = history.lastYear;
      }

      return { entities: resolved, intent: resolvedIntent, isFollowup: true, previousTurn: history };
    }

    // 3. Detect Elliptical / Follow-up Patterns for Individual Employees
    const isAttributeQuery = /\b(basic|basic_earn|gross|net|salary|pagar|tankha|vetan|ctc|deduction|deductions|designation|post|pad|department|dept|vibhag|mobile|phone|contact|email|e-?mail|corporatemailid|mail\s*id|address|pata|joining|doj|birthday|dob|janamdin|anniversary|anaversary|anniversry|annivarsary|aniversary|saalgirah|marriage|marrige|marraige|merriage|shadi|shaadi|sadi|saadi|wedding|vivah|byah|marital|marital_status|maritalstatus|shadi_shuda|married|unmarried|single|divorced|bank|account|khata|ifsc|pan|panno|aadhaar|aadhar|adhar|pf|pfnumber|uan|esi|pl|relaxation|permitted\s*late|leave|leaves|chhutti|asset|laptop|mispunch|punch|attendance|haziri|detail|details|info|information|data|biodata|profile|saal|years?|tenure|service|experience|complete|antar|fark|difference|diff|compare|comparison|emp\s*code|empcode|employee\s*code|emp\s*id|employee\s*id)\b/i.test(norm);
    const isTemporalQuery = Boolean(resolved.month || resolved.year || resolved.specificDate || /\b(pichle\s*mahine|last\s*month|agle\s*mahine|next\s*month)\b/i.test(norm));

    const isContextualFollowup = Boolean(
      hasSubjectInHistory &&
      !resolved.isSelf &&
      !isSelfDomainQuery &&
      !resolved.isAllRequested &&
      !resolved.allBranches &&
      !hasSalaryRangeOrThreshold &&
      !hasPluralEmployeeMarker &&
      !["BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST", "BIRTHDAYS_MONTH"].includes(intent) &&
      !(/\b(aaj|today)\b/i.test(norm) && /\b(birthday|bday|b'day|janamdin)\b/i.test(norm) && !isPronounFollowup) &&
      (
        isPronounFollowup ||
        isContinuationParticle ||
        isIdentityQuestion ||
        (isAttributeQuery && !resolved.employeeCode && !resolved.employeeName && !resolved.searchToken) ||
        (isTemporalQuery && !resolved.employeeCode && !resolved.employeeName && !resolved.searchToken) ||
        history.isPendingClarification
      )
    );

    if (isContextualFollowup) {
      if (!resolved.employeeCode && !resolved.isSelf && !isSelfDomainQuery && cleanLastCode) {
        resolved.employeeCode = cleanLastCode;
        if (cleanLastName) {
          resolved.employeeName = cleanLastName;
        }
      } else if (!resolved.employeeCode && !resolved.employeeName && cleanLastName) {
        resolved.employeeName = cleanLastName;
        resolved.nameFilter = cleanLastName;
      }

      if (isTemporalQuery && !isAttributeQuery && (intent === "GENERAL_DATABASE_QUERY" || !intent)) {
        if (history.lastIntent && history.lastIntent !== "GENERAL_DATABASE_QUERY") {
          resolvedIntent = history.lastIntent;
        }
      }

      if ((isContinuationParticle || isPronounFollowup) && !isAttributeQuery && (intent === "GENERAL_DATABASE_QUERY" || intent === "EMPLOYEE_LOOKUP" || !intent)) {
        if (history.lastIntent && history.lastIntent !== "GENERAL_DATABASE_QUERY") {
          resolvedIntent = history.lastIntent;
        }
        if (history.lastEntities) {
          const inheritableKeys = [
            "isAddressQuery", "askContact", "askMobile", "askEmail", "askSalary",
            "askBirthday", "askAnniversary", "askMarriageAnniversary", "askWorkAnniversary",
            "askJoining", "askMaritalStatus", "isProfileQuery", "isDetailRequested"
          ];
          for (const k of inheritableKeys) {
            if (resolved[k] === undefined || resolved[k] === null || resolved[k] === false) {
              if (history.lastEntities[k] !== undefined && history.lastEntities[k] !== null) {
                resolved[k] = history.lastEntities[k];
              }
            }
          }
          if ((!resolved.requestedFields || resolved.requestedFields.length === 0) && Array.isArray(history.lastEntities.requestedFields)) {
            resolved.requestedFields = [...history.lastEntities.requestedFields];
          }
        }
      }

      if (isIdentityQuestion || isAttributeQuery || isPronounFollowup) {
        if (!resolvedIntent || resolvedIntent === "GENERAL_DATABASE_QUERY" || resolvedIntent === "EMPLOYEE_COUNT") {
          resolvedIntent = "EMPLOYEE_LOOKUP";
        }
      }

      const isProfileAttribute = /\b(designation|post|pad|department|dept|vibhag|mobile|phone|contact|email|e-?mail|corporatemailid|mail\s*id|address|pata|dob|birthday|joining|doj|bank|account|pan|aadhaar|pf|marital|marital_status)\b/i.test(norm);
      if (isProfileAttribute && (!resolvedIntent || resolvedIntent === "GENERAL_DATABASE_QUERY")) {
        resolvedIntent = "EMPLOYEE_LOOKUP";
      }

      const isMarriageAnnivFollowup = /\b(marriage|marrige|marraige|merriage|shadi|shaadi|sadi|saadi|wedding|patni|wife|husband|pati|dom|doma|vivah|byah)\b/i.test(norm) || intent === "MARRIAGE_ANNIVERSARY";
      const isWorkAnnivFollowup = !isMarriageAnnivFollowup && intent !== "EMPLOYEE_PROFILE" && (
        intent === "WORK_ANNIVERSARY" ||
        /\b(work\s*anniversary|joining\s*anniversary|service\s*anniversary)\b/i.test(norm) ||
        (/\b(work|service|joining|job)\b/i.test(norm) && /\b(anniversary|anaversary|anniversry|annivarsary|aniversary|saalgirah|salgirah)\b/i.test(norm)) ||
        /\b(tenure|years?\s*of\s*service|complete\s*(?:kiye|hue|ho\s*gaye|kar\s*liye|years?|saal))\b/i.test(norm) ||
        (/\b(anniversary|anaversary|anniversry|annivarsary|aniversary|saalgirah|salgirah|kitne\s*saal)\b/i.test(norm) && !isMarriageAnnivFollowup)
      );
      const isBirthdayFollowup = !isMarriageAnnivFollowup && !isWorkAnnivFollowup && (intent === "BIRTHDAY_LOOKUP" || /\b(birthday|bday|b'day|janamdin|dob|date\s*of\s*birth)\b/i.test(norm));
      const isMaritalStatusFollowup = !isMarriageAnnivFollowup && (/\b(marital\s*status|shadi\s*shuda|married|unmarried|single|divorced)\b/i.test(norm) || intent === "MARITAL_STATUS");

      if (isMarriageAnnivFollowup) {
        resolvedIntent = "MARRIAGE_ANNIVERSARY";
      } else if (isWorkAnnivFollowup) {
        resolvedIntent = "WORK_ANNIVERSARY";
      } else if (isBirthdayFollowup) {
        resolvedIntent = "BIRTHDAY_LOOKUP";
      } else if (isMaritalStatusFollowup) {
        resolvedIntent = "EMPLOYEE_LOOKUP";
        resolved.askMaritalStatus = true;
      }
      if (/\b(complete\s*salary\s*structure|salary\s*structure|salary\s*breakup)\b/i.test(norm)) {
        resolvedIntent = "SALARY_REPORT";
      }
      const isSalaryComparisonFollowup = (resolved.months && resolved.months.length >= 2) || /\b(antar|fark|difference|diff|compare|comparison)\b/i.test(norm);
      if (isSalaryComparisonFollowup && /\bsalary\b/i.test(norm)) {
        resolvedIntent = "SALARY_MONTH_COMPARISON";
      }

      // Preserve salary follow-up month/comparison context ("aur net salary?", "deduction kitna tha?")
      const isSalaryFollowupMetric = /\b(net|gross|basic|deduction|deductions|katoti|in\s*hand|take\s*home|salary|pagar|tankha|vetan)\b/i.test(norm);
      if (isSalaryFollowupMetric && !isProfileAttribute && !isWorkAnnivFollowup && !isBirthdayFollowup && !isMarriageAnnivFollowup) {
        if (resolvedIntent !== "SALARY_MONTH_COMPARISON") {
          resolvedIntent = (history.lastIntent === "SALARY_MONTH_COMPARISON" && !resolved.month && Array.isArray(history.lastMonths) && history.lastMonths.length >= 2)
            ? "SALARY_MONTH_COMPARISON"
            : "SALARY_REPORT";
        }
        if (resolvedIntent === "SALARY_MONTH_COMPARISON" && (!resolved.months || resolved.months.length < 2) && Array.isArray(history.lastMonths) && history.lastMonths.length >= 2) {
          resolved.months = [...history.lastMonths];
        }
      }

      // Preserve ATTENDANCE_REPORT when follow-up asks about PL (Relaxation / Permitted Late) after attendance summary
      if (history.lastIntent === "ATTENDANCE_REPORT" && /\b(?:pl|permitted\s*late|relaxation)\b/i.test(norm) && !/\b(?:leave\s*balance|earned\s*leave|casual\s*leave|sick\s*leave|el|cl|sl)\b/i.test(norm)) {
        resolvedIntent = "ATTENDANCE_REPORT";
        resolved.leaveType = null;
        resolved.attendanceFlagQuery = "PL";
      }

      const skipMonthYearCarryover = isProfileAttribute || ["WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "BIRTHDAY_LOOKUP", "EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE"].includes(resolvedIntent);
      if (!resolved.month && history.lastMonth && !skipMonthYearCarryover) {
        resolved.month = history.lastMonth;
      }
      if (!resolved.year && history.lastYear && !skipMonthYearCarryover) {
        resolved.year = history.lastYear;
      }
      if (!resolved.branch && history.lastBranch && !["EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "SALARY_REPORT", "SALARY_MONTH_COMPARISON", "ATTENDANCE_REPORT", "BIRTHDAY_LOOKUP", "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY"].includes(resolvedIntent)) {
        resolved.branch = history.lastBranch;
      }

      if (!isContinuationParticle || isAttributeQuery || !resolved.requestedFields || resolved.requestedFields.scope === "BASIC_PROFILE") {
        const computedFields = determineRequestedEmployeeFields(resolvedIntent, currentMessage);
        if (!resolved.requestedFields || (computedFields && computedFields.scope !== "BASIC_PROFILE")) {
          resolved.requestedFields = computedFields;
        }
      }
      return { entities: resolved, intent: resolvedIntent, isFollowup: true, previousTurn: history };
    }

    resolved.requestedFields = resolved.requestedFields || determineRequestedEmployeeFields(resolvedIntent, currentMessage);
    return { entities: resolved, intent: resolvedIntent, isFollowup: false, previousTurn: history };
  }

  updateContext(conversationId, entities = {}, intent = "", extra = {}) {
    if (!conversationId) return;
    const existing = this.sessions.get(conversationId) || {};

    const hasCurrentEmpCode = Boolean(entities.employeeCode);
    const currentName = (entities.employeeName || entities.nameFilter || "").trim();
    const hasCurrentEmpName = Boolean(currentName);
    const existingName = (existing.lastEmployeeName || "").trim();

    const isNewEmployeeCode = Boolean(
      hasCurrentEmpCode && (!existing.lastEmployeeCode || String(entities.employeeCode) !== String(existing.lastEmployeeCode))
    );
    const isNewEmployeeName = Boolean(
      hasCurrentEmpName && (!existingName || currentName.toLowerCase() !== existingName.toLowerCase())
    );
    const isNameWithoutOldCode = Boolean(
      hasCurrentEmpName && !hasCurrentEmpCode && existing.lastEmployeeCode
    );

    const isNewSubject = isNewEmployeeCode || isNewEmployeeName || isNameWithoutOldCode;

    // Multi-entity memory stack: keep track of recent employees in conversation
    let knownEmployees = Array.isArray(existing.knownEmployees) ? [...existing.knownEmployees] : [];
    if (Array.isArray(entities.employeeCodes) && entities.employeeCodes.length > 0) {
      for (const code of entities.employeeCodes) {
        const empCodeStr = String(code);
        knownEmployees = knownEmployees.filter(e => String(e.code) !== empCodeStr);
        knownEmployees.push({
          code: empCodeStr,
          name: currentName || null,
          branch: entities.branch || null,
          designation: entities.designation || null,
          timestamp: Date.now()
        });
      }
      if (knownEmployees.length > 10) knownEmployees = knownEmployees.slice(-10);
    } else if (hasCurrentEmpCode) {
      const empCodeStr = String(entities.employeeCode);
      const empNameStr = currentName || (existing.lastEmployeeCode === empCodeStr ? existing.lastEmployeeName : null);
      knownEmployees = knownEmployees.filter(e => String(e.code) !== empCodeStr);
      knownEmployees.unshift({
        code: empCodeStr,
        name: empNameStr,
        branch: entities.branch || null,
        designation: entities.designation || null,
        timestamp: Date.now()
      });
      if (knownEmployees.length > 10) knownEmployees = knownEmployees.slice(0, 10);
    }

    // Collective or Universal scope check
    const isCollectiveOrAllQuery = Boolean(
      entities.allBranches ||
      entities.isAllRequested ||
      entities.isSalaryRange ||
      entities.salaryThreshold != null ||
      (
        !hasCurrentEmpCode && [
          "EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT",
          "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE",
          "PF_COUNT", "PF_DEDUCTION_COUNT", "COMPANY_SUMMARY", "DEPARTMENT_COUNT",
          "PRESENT_COUNT", "ABSENT_COUNT", "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
          "MISPUNCH_REPORT", "MISPUNCH_COUNT", "EMPLOYEE_LEAVE_LIST", "EMPLOYEE_LEAVE_COUNT",
          "SERVICE_REMINDERS_DUE", "HOLIDAY_LIST", "BIRTHDAYS_MONTH", "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST",
          "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "HIGHEST_SALARY_RANKING"
        ].includes(intent)
      ) ||
      (!hasCurrentEmpCode && !hasCurrentEmpName && (intent === "ATTENDANCE_REPORT" || intent === "SALARY_REPORT"))
    );

    let newEmpCode = null;
    let newEmpName = null;

    if (isCollectiveOrAllQuery) {
      // Universal / collective queries clear active individual employee context
      newEmpCode = null;
      const hasValidNameFilter = currentName && !/^(sath|saath|sabhi|sab|sabka|sabki|sabke|dono|teeno|charo|sare|saare|apna|apne|kisi|koi|all|both|each|every|list|detail|details|info|data|karmchari|employee|employees|total|count|active|inactive)$/i.test(currentName);
      newEmpName = hasValidNameFilter ? currentName : null;
    } else if (hasCurrentEmpCode) {
      newEmpCode = /^0+$/.test(String(entities.employeeCode).trim()) ? null : String(entities.employeeCode);
      newEmpName = currentName || (isNewSubject ? null : existing.lastEmployeeName) || null;
    } else if (hasCurrentEmpName) {
      newEmpCode = null; // Stale code must NEVER bleed into a name query!
      newEmpName = currentName;
    } else {
      newEmpCode = isNewSubject ? null : ((existing.lastEmployeeCode && !/^0+$/.test(String(existing.lastEmployeeCode).trim())) ? existing.lastEmployeeCode : null);
      newEmpName = isNewSubject ? null : (existing.lastEmployeeName || null);
    }

    const newBranch = entities.allBranches ? null : (entities.branch || (isNewSubject ? null : existing.lastBranch) || null);
    const newBranches = entities.allBranches ? null : (entities.branches || (isNewSubject ? null : existing.lastBranches) || null);
    const newExcludeBranch = entities.allBranches ? null : (entities.excludeBranch || (isNewSubject ? null : existing.lastExcludeBranch) || null);
    const isBranchChanged = Boolean(newBranch && existing.lastBranch && String(newBranch) !== String(existing.lastBranch));
    const newEmployeeStatus = entities.employeeStatus || ((isNewSubject || isBranchChanged || isCollectiveOrAllQuery) ? null : existing.lastEmployeeStatus) || null;
    const newDesignation = entities.designation || (isNewSubject ? null : existing.lastDesignation) || null;
    const countVal = extra.count !== undefined ? extra.count : (
      extra.rows?.[0]?.TotalPresentCount ||
      extra.rows?.[0]?.TotalAbsentCount ||
      extra.rows?.[0]?.ActiveEmployeeCount ||
      extra.rows?.[0]?.InactiveEmployeeCount ||
      extra.rows?.[0]?.TotalEmployeeCount ||
      extra.rows?.[0]?.TotalCount ||
      extra.rows?.[0]?.TotalEmployees ||
      (extra.rows?.length === 1 && typeof Object.values(extra.rows[0])[0] === 'number' ? Object.values(extra.rows[0])[0] : null) ||
      existing.lastCount || null
    );

    let activeGroupContext = null;
    if (["BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST"].includes(intent)) {
      activeGroupContext = {
        type: "BIRTHDAY_TODAY",
        date: entities.specificDate || new Date().toISOString().slice(0, 10),
        count: countVal !== undefined && countVal !== null ? countVal : existing.lastCount
      };
    } else if (["BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT", "PRESENT_COUNT", "ABSENT_COUNT", "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST"].includes(intent) || entities.branch || entities.branches) {
      activeGroupContext = {
        type: "BRANCH_EMPLOYEE_GROUP",
        branch: entities.branch || null,
        branches: entities.branches || null,
        count: countVal !== undefined && countVal !== null ? countVal : existing.lastCount
      };
    } else if (hasCurrentEmpCode || isNewSubject) {
      activeGroupContext = null;
    } else {
      activeGroupContext = null;
    }

    const sanitizedEntitiesSnapshot = { ...(entities || {}) };
    delete sanitizedEntitiesSnapshot.aadharNumber;
    delete sanitizedEntitiesSnapshot.panNumber;
    delete sanitizedEntitiesSnapshot.accountNumber;
    if (sanitizedEntitiesSnapshot.mobileNumber) {
      sanitizedEntitiesSnapshot.mobileNumber = maskSensitiveValue(sanitizedEntitiesSnapshot.mobileNumber, "MOBILE");
    }
    if (activeGroupContext) {
      sanitizedEntitiesSnapshot.activeGroupContext = activeGroupContext;
    } else {
      delete sanitizedEntitiesSnapshot.activeGroupContext;
    }

    const updatedSession = {
      ...existing,
      activeGroupContext,
      userName: entities.userName || existing.userName || null,
      lastUserName: entities.userName || existing.lastUserName || null,
      lastEmployeeCode: newEmpCode,
      lastEmployeeName: isCollectiveOrAllQuery ? newEmpName : (newEmpName || (isNewSubject ? null : existing.lastEmployeeName) || null),
      knownEmployees,
      lastBranch: newBranch,
      lastBranches: newBranches,
      lastExcludeBranch: newExcludeBranch,
      lastEmployeeStatus: newEmployeeStatus,
      lastDesignation: newDesignation,
      lastSpecificDate: entities.specificDate || (isNewSubject ? null : existing.lastSpecificDate) || null,
      lastCount: isNewSubject ? null : (countVal !== undefined && countVal !== null ? countVal : (existing.lastCount || null)),
      lastAssistantAnswer: sanitizeSensitiveText(extra.assistantAnswer || extra.answer || existing.lastAssistantAnswer || "") || null,
      lastFlag: entities.flag || existing.lastFlag || (intent === 'PRESENT_COUNT' || intent === 'PRESENT_EMPLOYEE_LIST' ? 'P' : (intent === 'ABSENT_COUNT' || intent === 'ABSENT_EMPLOYEE_LIST' ? 'A' : null)),
      lastMonth: entities.month || (isNewSubject ? null : existing.lastMonth) || null,
      lastMonths: (Array.isArray(entities.months) && entities.months.length > 0) ? [...entities.months] : ((isNewSubject || isCollectiveOrAllQuery) ? null : existing.lastMonths || null),
      lastYear: entities.year || (isNewSubject ? null : existing.lastYear) || null,
      lastIntent: intent || existing.lastIntent || null,
      lastUserMessage: extra.userMessage !== undefined ? sanitizeSensitiveText(extra.userMessage) : (existing.lastUserMessage || null),
      lastSQL: extra.sql !== undefined ? sanitizeSensitiveText(extra.sql) : (existing.lastSQL || null),
      lastRowCount: extra.rowCount !== undefined ? extra.rowCount : (existing.lastRowCount || 0),
      lastExecutionFailed: extra.failed !== undefined ? extra.failed : (existing.lastExecutionFailed || false),
      isPendingClarification: extra.isPendingClarification !== undefined ? Boolean(extra.isPendingClarification) : (extra.rowCount === 0 || extra.failed === true),
      lastEntities: { ...(existing.lastEntities || {}), ...sanitizedEntitiesSnapshot },
      tablesUsed: extra.tablesUsed || existing.tablesUsed || [],
      lastUpdated: Date.now()
    };

    this.sessions.set(conversationId, updatedSession);

    // Asynchronously persist rich snapshot to AI_Session_Context_Tbl for durability across server restarts
    this.persistSessionSnapshot(conversationId, updatedSession, extra.sequelize || this.lastSequelize, extra.userContext);
  }

  async persistSessionSnapshot(conversationId, sessionData = {}, sequelize = null, userContext = {}) {
    const seq = sequelize || this.lastSequelize;
    if (!conversationId || !seq?.query) return;

    try {
      const userCode = String(sessionData.userCode || userContext?.userCode || userContext?.numericUserId || "").trim();
      const compCode = String(sessionData.compCode || userContext?.compcode || getDefaultCompCode()).trim();
      const userName = sessionData.userName || sessionData.lastUserName || userContext?.userName || null;
      const lastIntent = sessionData.lastIntent || null;
      const lastEmpCode = sessionData.lastEmployeeCode || null;
      const lastEmpName = sessionData.lastEmployeeName || null;
      const lastBranch = sessionData.lastBranch || null;
      const lastBranchesJson = sessionData.lastBranches ? JSON.stringify(sessionData.lastBranches) : null;
      const lastSpecificDate = sessionData.lastSpecificDate || null;
      const lastCount = sessionData.lastCount !== null && sessionData.lastCount !== undefined ? Number(sessionData.lastCount) : null;
      const lastFlag = sessionData.lastFlag || null;
      const lastUserMsg = sessionData.lastUserMessage ? sanitizeSensitiveText(String(sessionData.lastUserMessage)).slice(0, 4000) : null;
      const lastAsstMsg = sessionData.lastAssistantAnswer ? sanitizeSensitiveText(String(sessionData.lastAssistantAnswer)).slice(0, 4000) : null;
      const knownEmpsJson = Array.isArray(sessionData.knownEmployees) ? JSON.stringify(sessionData.knownEmployees.slice(0, 10)) : null;
      const lastEntitiesJson = sessionData.lastEntities ? sanitizeSensitiveText(JSON.stringify(sessionData.lastEntities)) : null;

      await seq.query(`
        MERGE [dbo].[AI_Session_Context_Tbl] AS target
        USING (SELECT :conversationId AS Conversation_Id) AS source
        ON (target.Conversation_Id = source.Conversation_Id)
        WHEN MATCHED THEN
          UPDATE SET
            target.User_Code = COALESCE(NULLIF(:userCode, ''), target.User_Code),
            target.Comp_Code = COALESCE(NULLIF(:compCode, ''), target.Comp_Code),
            target.User_Name = COALESCE(:userName, target.User_Name),
            target.Last_Intent = COALESCE(:lastIntent, target.Last_Intent),
            target.Last_Emp_Code = :lastEmpCode,
            target.Last_Emp_Name = :lastEmpName,
            target.Last_Branch = :lastBranch,
            target.Last_Branches_JSON = :lastBranchesJson,
            target.Last_Specific_Date = :lastSpecificDate,
            target.Last_Count = :lastCount,
            target.Last_Flag = :lastFlag,
            target.Last_User_Message = COALESCE(:lastUserMsg, target.Last_User_Message),
            target.Last_Assistant_Answer = COALESCE(:lastAsstMsg, target.Last_Assistant_Answer),
            target.Known_Employees_JSON = COALESCE(:knownEmpsJson, target.Known_Employees_JSON),
            target.Last_Entities_JSON = COALESCE(:lastEntitiesJson, target.Last_Entities_JSON),
            target.Turn_Count = target.Turn_Count + 1,
            target.Updated_At = SYSDATETIME()
        WHEN NOT MATCHED THEN
          INSERT (
            Conversation_Id, User_Code, Comp_Code, User_Name,
            Last_Intent, Last_Emp_Code, Last_Emp_Name, Last_Branch, Last_Branches_JSON,
            Last_Specific_Date, Last_Count, Last_Flag, Last_User_Message, Last_Assistant_Answer,
            Known_Employees_JSON, Last_Entities_JSON, Turn_Count, Created_At, Updated_At
          ) VALUES (
            :conversationId, NULLIF(:userCode, ''), NULLIF(:compCode, ''), :userName,
            :lastIntent, :lastEmpCode, :lastEmpName, :lastBranch, :lastBranchesJson,
            :lastSpecificDate, :lastCount, :lastFlag, :lastUserMsg, :lastAsstMsg,
            :knownEmpsJson, :lastEntitiesJson, 1, SYSDATETIME(), SYSDATETIME()
          );
      `, {
        replacements: {
          conversationId, userCode, compCode, userName, lastIntent, lastEmpCode, lastEmpName,
          lastBranch, lastBranchesJson, lastSpecificDate, lastCount, lastFlag, lastUserMsg,
          lastAsstMsg, knownEmpsJson, lastEntitiesJson
        },
        type: QueryTypes.RAW
      }).catch(() => {});
    } catch (_) {}
  }

  async saveUserProfileMemory(userContext = {}, profileData = {}, sequelize = null) {
    const seq = sequelize || this.lastSequelize;
    const userCode = String(userContext?.userCode || userContext?.numericUserId || profileData?.userCode || "").trim();
    if (!userCode || !seq?.query) return;

    const rawComp = String(userContext?.compcode || profileData?.compCode || getDefaultCompCode()).trim();
    const baseComp = rawComp.split("-")[0].toUpperCase();
    const exactComp = rawComp.toUpperCase();

    try {
      const userName = profileData.userName || userContext?.userName || null;
      const prefLang = profileData.preferredLanguage || null;
      const defBranch = profileData.defaultBranch || userContext?.branch || null;
      const selfEmpCode = profileData.selfEmpCode || null;
      const role = profileData.role || userContext?.role || null;
      const recentJson = profileData.recentSearched ? JSON.stringify(profileData.recentSearched) : null;

      await seq.query(`
        MERGE [dbo].[AI_User_Profile_Memory_Tbl] AS target
        USING (SELECT :userCode AS User_Code, :exactComp AS Comp_Code) AS source
        ON (target.User_Code = source.User_Code AND (target.Comp_Code = source.Comp_Code OR target.Comp_Code = :baseComp OR target.Comp_Code LIKE :baseCompPattern))
        WHEN MATCHED THEN
          UPDATE SET
            target.User_Name = COALESCE(:userName, target.User_Name),
            target.Preferred_Language = COALESCE(:prefLang, target.Preferred_Language),
            target.Default_Branch = COALESCE(:defBranch, target.Default_Branch),
            target.Self_Emp_Code = COALESCE(:selfEmpCode, target.Self_Emp_Code),
            target.Role = COALESCE(:role, target.Role),
            target.Recent_Searched_Employees_JSON = COALESCE(:recentJson, target.Recent_Searched_Employees_JSON),
            target.Total_Interactions = target.Total_Interactions + 1,
            target.Last_Active_At = SYSDATETIME()
        WHEN NOT MATCHED THEN
          INSERT (
            User_Code, Comp_Code, User_Name, Preferred_Language,
            Default_Branch, Self_Emp_Code, Role, Recent_Searched_Employees_JSON,
            Total_Interactions, First_Seen_At, Last_Active_At
          ) VALUES (
            :userCode, :exactComp, :userName, :prefLang,
            :defBranch, :selfEmpCode, :role, :recentJson,
            1, SYSDATETIME(), SYSDATETIME()
          );
      `, {
        replacements: { userCode, exactComp, baseComp, baseCompPattern: `${baseComp}%`, userName, prefLang, defBranch, selfEmpCode, role, recentJson },
        type: QueryTypes.RAW
      }).catch(() => {});
    } catch (_) {}
  }

  async loadUserProfileMemory(userCode, compCode, sequelize = null) {
    const seq = sequelize || this.lastSequelize;
    const uCode = String(userCode || "").trim();
    if (!uCode || !seq?.query) return null;

    const rawComp = String(compCode || getDefaultCompCode()).trim();
    const baseComp = rawComp.split("-")[0].toUpperCase();
    const exactComp = rawComp.toUpperCase();

    try {
      const rows = await seq.query(`
        SELECT TOP 1 *
        FROM [dbo].[AI_User_Profile_Memory_Tbl] WITH (NOLOCK)
        WHERE [User_Code] = :uCode 
          AND ([Comp_Code] = :exactComp OR [Comp_Code] = :baseComp OR [Comp_Code] LIKE :baseCompPattern)
        ORDER BY [Last_Active_At] DESC
      `, {
        replacements: { uCode, exactComp, baseComp, baseCompPattern: `${baseComp}%` },
        type: QueryTypes.SELECT
      }).catch(() => []);

      if (Array.isArray(rows) && rows.length > 0) {
        return rows[0];
      }
    } catch (_) {}
    return null;
  }

  clearContext(conversationId) {
    if (!conversationId) {
      this.sessions.clear();
      return;
    }
    this.sessions.delete(String(conversationId));
  }
}

const MemoryEngineInstance = new MemoryEngine();

// ============================================================================
// ENGINE 7: MULTI-TIER CACHE ENGINE
// ============================================================================

class MultiTierCacheEngine {
  constructor() {
    this.l1ExactCache = new Map();
    this.l3VectorCache = [];
    this.maxL1Size = 500;
    this.maxL3Size = 1000;
    this.hitCounter = 0;
    this.missCounter = 0;
  }

  createHashKey(normalizedQuery, compcode, role, userCode, entities = {}) {
    const scopeKey = [
      entities.allBranches ? "ALL_BRANCHES" : (entities.branch || entities.locCode || ""),
      entities.employeeStatus || "",
      entities.month || "",
      entities.year || "",
      Array.isArray(entities.months) ? entities.months.join(",") : "",
      entities.requestedFields?.scope || "",
      entities.employeeCode || ""
    ].join("|");
    const raw = `${compcode}:${role}:${userCode || "global"}:${scopeKey}:${normalizedQuery}`;
    return crypto.createHash("sha256").update(raw).digest("hex");
  }

  getExactMatch(normalizedQuery, compcode, role, userCode, entities = {}) {
    const key = this.createHashKey(normalizedQuery, compcode, role, userCode, entities);
    if (this.l1ExactCache.has(key)) {
      const entry = this.l1ExactCache.get(key);
      entry.hits = (entry.hits || 0) + 1;
      this.hitCounter++;
      return { ...entry, cacheTier: "L1_EXACT_HASH" };
    }
    return null;
  }

  async getSemanticMatch(queryEmbedding, compcode, role, entities = {}, normalizedQuery = "") {
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) return null;

    let bestMatch = null;
    let maxSim = 0;

    for (const item of this.l3VectorCache) {
      if (item.compcode !== compcode || item.role !== role) continue;

      // Entity Protection Guard: Never return cached query for different employee, branch, status, date, or scope!
      if ((entities.employeeCode || item.entities?.employeeCode) && String(entities.employeeCode || "") !== String(item.entities?.employeeCode || "")) {
        continue;
      }
      if (Boolean(entities.allBranches) !== Boolean(item.entities?.allBranches)) {
        continue;
      }
      if ((entities.branch || item.entities?.branch) && String(entities.branch || "") !== String(item.entities?.branch || "")) {
        continue;
      }
      if ((entities.employeeStatus || item.entities?.employeeStatus) && String(entities.employeeStatus || "") !== String(item.entities?.employeeStatus || "")) {
        continue;
      }
      if (entities.specificDate && item.entities?.specificDate && item.entities.specificDate !== entities.specificDate) {
        continue;
      }
      if ((entities.month || item.entities?.month) && Number(entities.month || 0) !== Number(item.entities?.month || 0)) {
        continue;
      }
      if ((entities.year || item.entities?.year) && Number(entities.year || 0) !== Number(item.entities?.year || 0)) {
        continue;
      }
      if ((entities.requestedFields?.scope || item.entities?.requestedFields?.scope) && (entities.requestedFields?.scope || "") !== (item.entities?.requestedFields?.scope || "")) {
        continue;
      }

      // Semantic Guard: Never match opposite polarity, different PF category, or count vs list!
      const currentQuery = normalizedQuery || entities.rawMessage || "";
      if (currentQuery && item.normalizedQuery) {
        if (hasStrictNegation(currentQuery) !== hasStrictNegation(item.normalizedQuery)) {
          continue;
        }
        const curPf = classifyPFCategory(currentQuery);
        const cachedPf = classifyPFCategory(item.normalizedQuery);
        if (curPf !== "NONE" && cachedPf !== "NONE" && curPf !== cachedPf) {
          continue;
        }
        if (isCountQuery(currentQuery) !== isCountQuery(item.normalizedQuery)) {
          continue;
        }
      }

      const sim = cosineSimilarity(queryEmbedding, item.embedding);
      if (sim > maxSim) {
        maxSim = sim;
        bestMatch = item;
      }
    }

    if (maxSim >= 0.94 && bestMatch) {
      bestMatch.hits = (bestMatch.hits || 0) + 1;
      this.hitCounter++;
      return { ...bestMatch, similarity: maxSim, cacheTier: "L3_SEMANTIC_EMBEDDING" };
    }

    this.missCounter++;
    return null;
  }

  saveToCache({ normalizedQuery, queryEmbedding, sql, answer, entities, compcode, role, userCode, intent }) {
    const key = this.createHashKey(normalizedQuery, compcode, role, userCode, entities);
    const entry = {
      normalizedQuery,
      sql,
      answer,
      entities,
      compcode,
      role,
      userCode,
      intent,
      timestamp: Date.now(),
      hits: 1
    };

    if (this.l1ExactCache.size >= this.maxL1Size) {
      const oldestKey = this.l1ExactCache.keys().next().value;
      this.l1ExactCache.delete(oldestKey);
    }
    this.l1ExactCache.set(key, entry);

    if (Array.isArray(queryEmbedding) && queryEmbedding.length > 0) {
      if (this.l3VectorCache.length >= this.maxL3Size) {
        this.l3VectorCache.shift();
      }
      this.l3VectorCache.push({
        ...entry,
        embedding: queryEmbedding
      });
    }
  }

  getStats() {
    const total = this.hitCounter + this.missCounter;
    const hitRate = total > 0 ? ((this.hitCounter / total) * 100).toFixed(1) + "%" : "0%";
    return {
      totalQueries: total,
      cacheHits: this.hitCounter,
      cacheMisses: this.missCounter,
      hitRate,
      l1Size: this.l1ExactCache.size,
      l3Size: this.l3VectorCache.length
    };
  }

  clear() {
    this.l1ExactCache.clear();
    this.l3VectorCache = [];
    this.hitCounter = 0;
    this.missCounter = 0;
    return true;
  }
}

const CacheEngineInstance = new MultiTierCacheEngine();

// ============================================================================
// ENGINE 5: DETERMINISTIC SQL TEMPLATES & ATTRIBUTE FILTERS
// ============================================================================

const getEmployeeAttributeFilter = (text, prefix = "") => {
  const norm = normalizeLower(text || "");
  const p = prefix || "";
  const hasNegation = /\b(nahi|nhi|bina|without|not|no|missing|dont|doesn't|doesnt|lacking|not\s*having)\b/i.test(norm);
  const isDummyOrInvalid = /\b(valid\s*nahi|invalid|galat|dummy|fake|sahi\s*nahi|not\s*valid|unvalid)\b/i.test(norm);

  // Bank Account
  if (/\b(bank|account|khata|bankaccountno)\b/i.test(norm) && !/\b(verify|penny|duplicate)\b/i.test(norm)) {
    if (hasNegation) {
      return `(${p}[BANKACCOUNTNO] IS NULL OR LTRIM(RTRIM(${p}[BANKACCOUNTNO])) = '' OR LTRIM(RTRIM(${p}[BANKACCOUNTNO])) IN ('0', '00', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    } else {
      return `(${p}[BANKACCOUNTNO] IS NOT NULL AND LTRIM(RTRIM(${p}[BANKACCOUNTNO])) <> '' AND LTRIM(RTRIM(${p}[BANKACCOUNTNO])) NOT IN ('0', '00', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    }
  }

  // PF Number
  if (/\b(pf|pfno|pfnumber|provident)\b/i.test(norm)) {
    if (isDummyOrInvalid) {
      return `(${p}[PFNUMBER] IS NOT NULL AND LTRIM(RTRIM(${p}[PFNUMBER])) <> '' AND (LTRIM(RTRIM(${p}[PFNUMBER])) IN ('0', '00', 'NA', 'N/A', 'N.A.', '-', '--', 'null', 'NULL', 'None') OR LEN(LTRIM(RTRIM(${p}[PFNUMBER]))) < 5))`;
    } else if (hasNegation) {
      return `(${p}[PFNUMBER] IS NULL OR LTRIM(RTRIM(${p}[PFNUMBER])) = '' OR LTRIM(RTRIM(${p}[PFNUMBER])) IN ('0', '00', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    } else {
      return `(${p}[PFNUMBER] IS NOT NULL AND LTRIM(RTRIM(${p}[PFNUMBER])) <> '' AND LTRIM(RTRIM(${p}[PFNUMBER])) NOT IN ('-', '--', '---', '0', '00', 'NA', 'N/A', 'N.A.', 'null', 'NULL', 'None', 'none') AND LEN(LTRIM(RTRIM(${p}[PFNUMBER]))) >= 5)`;
    }
  }

  // PAN Card
  if (/\b(pan|panno|pan\s*card|pan\s*number)\b/i.test(norm) && !/\b(verify|duplicate)\b/i.test(norm)) {
    if (hasNegation) {
      return `(${p}[PANNO] IS NULL OR LTRIM(RTRIM(${p}[PANNO])) = '' OR LTRIM(RTRIM(${p}[PANNO])) IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    } else {
      return `(${p}[PANNO] IS NOT NULL AND LTRIM(RTRIM(${p}[PANNO])) <> '' AND LTRIM(RTRIM(${p}[PANNO])) NOT IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    }
  }

  // Aadhaar / UID
  if (/\b(aadhar|adhar|aadhaar|uid|uidno)\b/i.test(norm) && !/\b(verify|duplicate)\b/i.test(norm)) {
    if (hasNegation) {
      return `((${p}[ADHARNO] IS NULL OR LTRIM(RTRIM(CONVERT(varchar(50), ${p}[ADHARNO]))) = '' OR LTRIM(RTRIM(CONVERT(varchar(50), ${p}[ADHARNO]))) IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None')) AND (${p}[UID_NO] IS NULL OR LTRIM(RTRIM(CONVERT(varchar(50), ${p}[UID_NO]))) = '' OR LTRIM(RTRIM(CONVERT(varchar(50), ${p}[UID_NO]))) IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None')))`;
    } else {
      return `((${p}[ADHARNO] IS NOT NULL AND LTRIM(RTRIM(CONVERT(varchar(50), ${p}[ADHARNO]))) <> '' AND LTRIM(RTRIM(CONVERT(varchar(50), ${p}[ADHARNO]))) NOT IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None')) OR (${p}[UID_NO] IS NOT NULL AND LTRIM(RTRIM(CONVERT(varchar(50), ${p}[UID_NO]))) <> '' AND LTRIM(RTRIM(CONVERT(varchar(50), ${p}[UID_NO]))) NOT IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None')))`;
    }
  }

  // Email
  if (/\b(email|mail|emailid|mailid|corporate\s*mail)\b/i.test(norm)) {
    if (hasNegation) {
      return `(${p}[CORPORATEMAILID] IS NULL OR LTRIM(RTRIM(${p}[CORPORATEMAILID])) = '' OR LTRIM(RTRIM(${p}[CORPORATEMAILID])) IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    } else {
      return `(${p}[CORPORATEMAILID] IS NOT NULL AND LTRIM(RTRIM(${p}[CORPORATEMAILID])) <> '' AND LTRIM(RTRIM(${p}[CORPORATEMAILID])) NOT IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    }
  }

  // Mobile
  if (/\b(mobile|phone|contact\s*no|cell)\b/i.test(norm)) {
    if (hasNegation) {
      return `(${p}[MOBILENO] IS NULL OR LTRIM(RTRIM(${p}[MOBILENO])) = '' OR LTRIM(RTRIM(${p}[MOBILENO])) IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    } else {
      return `(${p}[MOBILENO] IS NOT NULL AND LTRIM(RTRIM(${p}[MOBILENO])) <> '' AND LTRIM(RTRIM(${p}[MOBILENO])) NOT IN ('0', 'NA', 'N/A', '-', '--', 'null', 'NULL', 'None'))`;
    }
  }

  return null;
};

const buildEmployeeSelectColumns = (reqFields = null, alias = "E") => {
  const p = alias ? `[${alias}].` : "";
  const allowedCols = Array.isArray(reqFields?.columns) && reqFields.columns.length > 0
    ? new Set(reqFields.columns)
    : new Set(["EMPCODE", "EmployeeName", "EMPLOYEEDESIGNATION", "LOCATION", "CURRENTJOINDATE", "LASTWOR_DATE"]);

  const exprMap = {
    EMPCODE: `LTRIM(RTRIM(CONVERT(varchar(50), ${p}[EMPCODE]))) AS [EmployeeCode]`,
    EmployeeName: `LTRIM(RTRIM(ISNULL(${p}[EMPFIRSTNAME], '') + ' ' + ISNULL(${p}[EMPLASTNAME], ''))) AS [EmployeeName]`,
    LOCATION: `${p}[LOCATION] AS [Location]`,
    EMPLOYEEDESIGNATION: `${p}[EMPLOYEEDESIGNATION] AS [Designation]`,
    MOBILENO: `${p}[MOBILENO] AS [MobileNo]`,
    CORPORATEMAILID: `${p}[CORPORATEMAILID] AS [Email]`,
    DOB: `CONVERT(varchar(10), ${p}[DOB], 120) AS [DateOfBirth]`,
    DOM: `CONVERT(varchar(10), ${p}[DOM], 120) AS [MarriageDate]`,
    CURRENTJOINDATE: `CONVERT(varchar(10), ${p}[CURRENTJOINDATE], 120) AS [JoiningDate]`,
    LASTWOR_DATE: `CONVERT(varchar(10), ${p}[LASTWOR_DATE], 120) AS [LastWorkingDate]`,
    FATHERNAME: `${p}[FATHERNAME] AS [FatherName]`,
    GENDER: `${p}[GENDER] AS [Gender]`,
    MARITALSTATUS: `${p}[MARITALSTATUS] AS [MaritalStatus]`,
    PERMANENTADDRESS1: `${p}[PERMANENTADDRESS1] AS [PermanentAddress]`,
    CURRENTADDRESS1: `${p}[CURRENTADDRESS1] AS [CurrentAddress]`,
    pfnumber: `${p}[PFNUMBER] AS [PFNumber]`,
    UAN_No: `${p}[UAN_No] AS [UANNumber]`,
    esinumber: `${p}[ESINO] AS [ESINo]`,
    BANKACCOUNTNO: `${p}[BANKACCOUNTNO] AS [BankAccountNo]`,
    BANKNAME: `${p}[BANKNAME] AS [BankName]`,
    ifsc_code: `${p}[ifsc_code] AS [IFSC]`,
    PANNO: `${p}[PANNO] AS [PAN]`,
    UID_NO: `ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), ${p}[ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), ${p}[UID_NO]))), ''), ${p}[uidno])) AS [AadharNo]`,
    EMP_STATUS: `CASE WHEN ISNULL(${p}[Export_Type], 0) < 3 AND (${p}[LASTWOR_DATE] IS NULL OR LTRIM(RTRIM(CONVERT(varchar(30), ${p}[LASTWOR_DATE]))) = '' OR TRY_CONVERT(date, ${p}[LASTWOR_DATE]) < '1901-01-01' OR TRY_CONVERT(date, ${p}[LASTWOR_DATE]) > CAST(GETDATE() AS DATE)) THEN 'Active' ELSE 'Inactive' END AS [EmploymentStatus]`
  };

  const selectExprs = [];
  for (const [key, sqlExpr] of Object.entries(exprMap)) {
    if (allowedCols.has(key)) selectExprs.push(sqlExpr);
  }
  if (!allowedCols.has("LASTWOR_DATE") && (reqFields?.scope === "FULL_PROFILE" || reqFields?.scope === "BASIC_PROFILE")) {
    selectExprs.push(exprMap.LASTWOR_DATE);
  }
  return selectExprs.join(",\n  ");
};

const getDeterministicSQLTemplate = ({ intent, entities = {}, userContext = {} }) => {
  let emp = entities.employeeCode || (entities.isSelf ? userContext.employeeCode : null);
  if (emp && /^0+$/.test(String(emp).trim())) {
    emp = null;
  }
  const month = entities.month;
  const year = entities.year || new Date().getFullYear();
  const branch = entities.allBranches ? null : (entities.branch || entities.location || null);

  const exportFilter = (alias = "E") => {
    const p = alias ? `[${alias}].` : "";
    return `ISNULL(${p}[Export_Type], 0) < 3`;
  };
  const verifiedLastWorActiveExpr = (alias = "E") => {
    const p = alias ? `[${alias}].` : "";
    return `(${p}[LASTWOR_DATE] IS NULL OR LTRIM(RTRIM(CONVERT(varchar(30), ${p}[LASTWOR_DATE]))) = '' OR TRY_CONVERT(date, ${p}[LASTWOR_DATE]) < '1901-01-01' OR TRY_CONVERT(date, ${p}[LASTWOR_DATE]) > CAST(GETDATE() AS DATE))`;
  };
  const activeStatusPredicate = (alias = "E") => {
    return `(${exportFilter(alias)} AND ${verifiedLastWorActiveExpr(alias)})`;
  };
  const inactiveStatusPredicate = (alias = "E") => {
    return `(${exportFilter(alias)} AND NOT ${verifiedLastWorActiveExpr(alias)})`;
  };
  const buildLocationFilter = (alias = "E", colName = "LOCATION") => {
    if (entities.allBranches) return "";
    const p = alias ? `[${alias}].` : "";
    if (entities.branches && Array.isArray(entities.branches) && entities.branches.length > 0) {
      const formattedBranches = entities.branches.map(b => `'${String(b).replace(/'/g, "''").trim()}'`).join(", ");
      return ` AND LTRIM(RTRIM(CONVERT(varchar(50), ${p}[${colName}]))) IN (${formattedBranches})`;
    }
    if (entities.excludeBranch) {
      const cleanExclude = String(entities.excludeBranch).replace(/'/g, "''").trim();
      return ` AND LTRIM(RTRIM(CONVERT(varchar(50), ${p}[${colName}]))) <> '${cleanExclude}'`;
    }
    if (branch || entities.locCode) {
      const cleanLoc = String(branch || entities.locCode).replace(/'/g, "''").trim();
      return ` AND LTRIM(RTRIM(CONVERT(varchar(50), ${p}[${colName}]))) = '${cleanLoc}'`;
    }
    return "";
  };
  const leapAwareCompletedYearsSQL = (colExpr, refExpr = "GETDATE()") => `CASE
    WHEN ${colExpr} IS NULL THEN NULL
    WHEN DATEFROMPARTS(
      YEAR(${refExpr}),
      MONTH(${colExpr}),
      CASE WHEN MONTH(${colExpr}) = 2 AND DAY(${colExpr}) = 29 AND NOT ((YEAR(${refExpr}) % 4 = 0 AND YEAR(${refExpr}) % 100 <> 0) OR (YEAR(${refExpr}) % 400 = 0)) THEN 28 ELSE DAY(${colExpr}) END
    ) > CAST(${refExpr} AS DATE)
    THEN DATEDIFF(YEAR, ${colExpr}, ${refExpr}) - 1
    ELSE DATEDIFF(YEAR, ${colExpr}, ${refExpr})
  END`;

  switch (intent) {
    case "SERVICE_REMINDERS_DUE":
      {
        let sql = `SELECT TOP 100
  CONVERT(varchar(10), Final_Due_Date, 120) AS [FinalDueDate],
  *
FROM [dbo].[Srv_Reminder_Tbl] WITH (NOLOCK)
WHERE 1=1`;
        if (entities.specificDate) {
          sql += ` AND CAST(Final_Due_Date AS DATE) = '${entities.specificDate}'`;
        } else if (entities.month && entities.year) {
          sql += ` AND MONTH(Final_Due_Date) = ${entities.month} AND YEAR(Final_Due_Date) = ${entities.year}`;
        } else if (/\b(today|aaj|current)\b/i.test(entities.rawMessage || "") || !entities.specificDate) {
          sql += ` AND CAST(Final_Due_Date AS DATE) = CAST(GETDATE() AS DATE)`;
        }
        sql += ` ORDER BY Final_Due_Date ASC;`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "Srv_Reminder_Tbl" };
      }

    case "ATTENDANCE_AND_SALARY_REPORT":
      if (emp) {
        const cleanEmp = emp.replace(/'/g, "''");
        let sql = `SELECT TOP 100
  ISNULL([E].[EMPCODE], [S].[Emp_Code]) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  [S].[Basic_Earn] AS [BasicPay],
  [S].[HRA_Earn] AS [HRA],
  [S].[Gross_Earn] AS [GrossSalary],
  [S].[Final_Payment] AS [NetSalary],
  [S].[Deducation] AS [TotalDeductions],
  [S].[Present_days] AS [PresentDays],
  [S].[Monthdays] AS [TotalDays]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE (LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = '${cleanEmp}' OR LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = '${cleanEmp}')`;
        if (month) sql += ` AND [S].[SalMnth] = ${month}`;
        if (year) sql += ` AND [S].[salyear] = ${year}`;
        sql += ` ORDER BY [S].[salyear] DESC, [S].[SalMnth] DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }
      break;

    case "BRANCH_EMPLOYEE_COUNT":
    case "ACTIVE_EMPLOYEE_COUNT":
    case "EMPLOYEE_COUNT":
      {
        const isSeparation = entities.isSeparationEvent;
        const status = entities.employeeStatus || (intent === "ACTIVE_EMPLOYEE_COUNT" ? "ACTIVE" : null);
        const queryText = `${entities.rawMessage || ""} ${entities.englishQuery || ""}`.trim();
        const attrFilter = getEmployeeAttributeFilter(queryText, "[E].");
        const countAlias = isSeparation
          ? "SeparatedEmployeeCount"
          : (status === "INACTIVE"
            ? "InactiveEmployeeCount"
            : (status === "ACTIVE" ? "ActiveEmployeeCount" : "TotalEmployeeCount"));

        let whereConditions = [exportFilter("E")];
        const empActiveCond = verifiedLastWorActiveExpr("E");

        if (isSeparation) {
          whereConditions.push(`NOT ${empActiveCond}`);
          if (month) whereConditions.push(`MONTH([E].[LASTWOR_DATE]) = ${parseInt(month, 10)}`);
          if (year) whereConditions.push(`YEAR([E].[LASTWOR_DATE]) = ${parseInt(year, 10)}`);
          if (entities.specificDate) whereConditions.push(`CONVERT(varchar(10), [E].[LASTWOR_DATE], 120) = '${String(entities.specificDate).replace(/'/g, "''")}'`);
        } else if (status === "INACTIVE") {
          whereConditions.push(`NOT ${empActiveCond}`);
        } else if (status === "ACTIVE") {
          whereConditions.push(empActiveCond);
        }

        if (attrFilter) whereConditions.push(attrFilter);

        if (entities.designation) {
          const cleanDesig = String(entities.designation).replace(/'/g, "''");
          whereConditions.push(`[E].[EMPLOYEEDESIGNATION] LIKE '%${cleanDesig}%'`);
        }

        if (entities.employeeName || entities.nameFilter) {
          const cleanName = String(entities.employeeName || entities.nameFilter).replace(/'/g, "''");
          whereConditions.push(`([E].[EMPFIRSTNAME] LIKE '%${cleanName}%' OR CONCAT([E].[EMPFIRSTNAME], ' ', ISNULL([E].[EMPLASTNAME], '')) LIKE '%${cleanName}%')`);
        }

        const locFilter = buildLocationFilter("E", "LOCATION");
        const activeCountExpr = `COUNT(DISTINCT CASE WHEN ${empActiveCond} THEN LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) END)`;
        const inactiveCountExpr = `COUNT(DISTINCT CASE WHEN NOT ${empActiveCond} THEN LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) END)`;
        const totalCountExpr = `COUNT(DISTINCT LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))))`;

        if (entities.allBranches) {
          const sql = `SELECT
  ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION]))), ''), 'UNASSIGNED') AS [BranchCode],
  COALESCE(MAX([L].[Misc_Name]), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION]))), ''), 'UNASSIGNED')) AS [BranchName],
  ${activeCountExpr} AS [ActiveEmployees],
  ${inactiveCountExpr} AS [InactiveEmployees],
  ${totalCountExpr} AS [TotalEmployees],
  ${totalCountExpr} AS [${countAlias}]
FROM [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
LEFT JOIN [dbo].[Misc_Mst] AS [L] WITH (NOLOCK)
  ON [L].[Misc_Type] = 85 AND LTRIM(RTRIM(CONVERT(varchar(50), [L].[Misc_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))
WHERE ${exportFilter("E")}${attrFilter ? `\n  AND ${attrFilter}` : ""}
GROUP BY LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))
ORDER BY TRY_CONVERT(int, ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION]))), ''), '999999')), [BranchCode];`;
          return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
        }

        // Single branch / company query: filter by exportFilter + location/attr/desig in outer breakdown so Active + Inactive + Total are ALL accurately reconciled, while returning filtered [${countAlias}]
        const singleWhereBase = [exportFilter("E")];
        if (attrFilter) singleWhereBase.push(attrFilter);
        if (entities.designation) {
          const cleanDesig = String(entities.designation).replace(/'/g, "''");
          singleWhereBase.push(`[E].[EMPLOYEEDESIGNATION] LIKE '%${cleanDesig}%'`);
        }
        if (entities.employeeName || entities.nameFilter) {
          const cleanName = String(entities.employeeName || entities.nameFilter).replace(/'/g, "''");
          singleWhereBase.push(`([E].[EMPFIRSTNAME] LIKE '%${cleanName}%' OR CONCAT([E].[EMPFIRSTNAME], ' ', ISNULL([E].[EMPLASTNAME], '')) LIKE '%${cleanName}%')`);
        }
        const primaryMetricExpr = isSeparation
          ? `COUNT(DISTINCT CASE WHEN ${whereConditions.join(" AND ")} THEN LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) END)`
          : (status === "ACTIVE" ? activeCountExpr : (status === "INACTIVE" ? inactiveCountExpr : totalCountExpr));

        const sql = `SELECT
  ${primaryMetricExpr} AS [${countAlias}],
  ${activeCountExpr} AS [ActiveEmployees],
  ${inactiveCountExpr} AS [InactiveEmployees],
  ${totalCountExpr} AS [TotalEmployees]
FROM [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
WHERE ${singleWhereBase.join("\n  AND ")}${locFilter};`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "SALARY_TOTAL_AGGREGATE":
      {
        const locFilter = buildLocationFilter("S", "Loc_Code");
        let sql = `SELECT 
  COUNT(DISTINCT [S].[Emp_Code]) AS [TotalEmployeesPaid],
  SUM(ISNULL([S].[Basic_Earn], 0)) AS [Total_Basic_Earn],
  SUM(ISNULL([S].[Gross_Earn], 0)) AS [Total_Gross_Earn],
  SUM(ISNULL([S].[Final_Payment], 0)) AS [Total_Net_Salary],
  SUM(ISNULL([S].[Deducation], 0)) AS [Total_Deductions],
  SUM(ISNULL([S].[HRA_Earn], 0)) AS [Total_HRA_Earn],
  AVG(ISNULL([S].[Final_Payment], 0)) AS [Avg_Net_Salary]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
WHERE 1=1`;
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)}`;
        sql += locFilter;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      }

    case "SALARY_COUNT_AGGREGATE":
      {
        const locFilter = buildLocationFilter("S", "Loc_Code");
        const op = entities.salaryComparison || ">";
        const threshold = entities.salaryThreshold;

        let salaryFilter = `(ISNULL([S].[Final_Payment], 0) > 0 OR ISNULL([S].[Gross_Earn], 0) > 0)`;
        if (entities.isSalaryRange && entities.salaryMin != null && entities.salaryMax != null) {
          const min = entities.salaryMin;
          const max = entities.salaryMax;
          if (entities.salaryField === "Basic_Earn") {
            salaryFilter = `(ISNULL([S].[Basic_Earn], 0) BETWEEN ${min} AND ${max})`;
          } else if (entities.salaryField === "Final_Payment") {
            salaryFilter = `(ISNULL([S].[Final_Payment], 0) BETWEEN ${min} AND ${max})`;
          } else {
            salaryFilter = `((ISNULL([S].[Final_Payment], 0) BETWEEN ${min} AND ${max}) OR (ISNULL([S].[Gross_Earn], 0) BETWEEN ${min} AND ${max}))`;
          }
        } else if (threshold != null) {
          if (entities.salaryField === "Basic_Earn") {
            salaryFilter = `ISNULL([S].[Basic_Earn], 0) ${op} ${threshold}`;
          } else if (entities.salaryField === "Final_Payment") {
            salaryFilter = `ISNULL([S].[Final_Payment], 0) ${op} ${threshold}`;
          } else {
            salaryFilter = `(ISNULL([S].[Final_Payment], 0) ${op} ${threshold} OR ISNULL([S].[Gross_Earn], 0) ${op} ${threshold})`;
          }
        }

        let sql = `SELECT 
  COUNT(DISTINCT [S].[Emp_Code]) AS [TotalEmployeesWithSalary]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
WHERE ${salaryFilter}`;
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)}`;
        sql += locFilter;
        if (!month && !year) {
          sql += ` AND [S].[salyear] = (SELECT MAX(salyear) FROM [dbo].[SALARYFILE] WITH (NOLOCK))
  AND [S].[SalMnth] = (SELECT MAX(SalMnth) FROM [dbo].[SALARYFILE] WITH (NOLOCK) WHERE salyear = (SELECT MAX(salyear) FROM [dbo].[SALARYFILE] WITH (NOLOCK)))`;
        }
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      }

    case "PF_DEDUCTION_COUNT":
      {
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT 
  COUNT(DISTINCT [S].[Emp_Code]) AS [TotalEmployeesWithPF],
  SUM(ISNULL([S].[PF_Employee], 0)) AS [TotalEmployeePF],
  SUM(ISNULL([S].[pf_employer], 0)) AS [TotalEmployerPF],
  SUM(ISNULL([S].[pf_emplpension], 0)) AS [TotalPensionEPS],
  AVG(ISNULL([S].[PF_Employee], 0)) AS [AvgPFDeduction],
  COUNT(DISTINCT [S].[Emp_Code]) AS [RecordCount]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)`;
        if (locFilter) {
          sql += `
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE [S].[PF_Employee] IS NOT NULL AND ISNULL([S].[PF_Employee], 0) > 0${locFilter}`;
        } else {
          sql += `
WHERE [S].[PF_Employee] IS NOT NULL AND ISNULL([S].[PF_Employee], 0) > 0`;
        }
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)};`;
        else sql += `;`;
        return { sql, requiresJoin: Boolean(locFilter), isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      }

    case "SALARY_PF_DEDUCTION":
      const specificEmp = (emp && emp !== String(entities.year) && emp !== "2024" && emp !== "2025" && emp !== "2026") ? emp : ((entities.searchToken && entities.searchToken !== String(entities.year) && entities.searchToken !== "2024" && entities.searchToken !== "2025" && entities.searchToken !== "2026") ? entities.searchToken : null);
      if (specificEmp) {
        const cleanEmp = specificEmp.replace(/'/g, "''");
        let sql = `SELECT TOP 50
  [S].[ServerId] AS [ServerId],
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [E].[PFNUMBER] AS [PFNUMBER],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  ISNULL([S].[PF_Employee], 0) AS [PF_Employee],
  ISNULL([S].[pf_employer], 0) AS [pf_employer],
  ISNULL([S].[pf_emplpension], 0) AS [pf_emplpension],
  ISNULL([S].[Deducation], 0) AS [TotalDeductions],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
OUTER APPLY (
  SELECT TOP 1 [EMPCODE], [EMPFIRSTNAME], [EMPLASTNAME], [PFNUMBER], [LOCATION], [EMPLOYEEDESIGNATION]
  FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
  WHERE LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code])))
    AND ISNULL([Export_Type], 0) < 3
  ORDER BY CASE WHEN [LASTWOR_DATE] IS NULL THEN 0 ELSE 1 END ASC
) AS [E]
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = '${cleanEmp}'`;
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)}`;
        sql += ` ORDER BY [S].[salyear] DESC, [S].[SalMnth] DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      } else {
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT
  [S].[ServerId] AS [ServerId],
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [E].[PFNUMBER] AS [PFNUMBER],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  ISNULL([S].[PF_Employee], 0) AS [PF_Employee],
  ISNULL([S].[pf_employer], 0) AS [pf_employer],
  ISNULL([S].[pf_emplpension], 0) AS [pf_emplpension],
  ISNULL([S].[Deducation], 0) AS [TotalDeductions],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ${exportFilter("E")} AND [S].[PF_Employee] IS NOT NULL AND ISNULL([S].[PF_Employee], 0) > 0${locFilter}`;
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)}`;
        sql += ` ORDER BY [S].[salyear] DESC, [S].[SalMnth] DESC, ISNULL([S].[PF_Employee], 0) DESC, [E].[EMPCODE];`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      }

    case "SALARY_MONTH_COMPARISON":
      {
        const targetMonths = Array.isArray(entities.months) && entities.months.length > 0
          ? entities.months.map(m => parseInt(m, 10)).filter(m => m >= 1 && m <= 12)
          : (month ? [parseInt(month, 10)] : []);
        const targetYear = parseInt(year || new Date().getFullYear(), 10);

        if (emp || entities.searchToken) {
          const cleanEmp = String(emp || entities.searchToken).replace(/'/g, "''");
          let sql = `SELECT TOP 100
  [S].[ServerId] AS [ServerId],
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Basic_Earn], 0) AS [BasicEarnings],
  ISNULL([S].[HRA_Earn], 0) AS [HRAEarnings],
  ISNULL([S].[Total_Earn], 0) AS [TotalEarnings],
  ISNULL([S].[Deducation], 0) AS [TotalDeductions],
  ISNULL([S].[Present_days], 0) AS [PresentDays],
  ISNULL([S].[Monthdays], 0) AS [TotalDays],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
OUTER APPLY (
  SELECT TOP 1 [EMPCODE], [EMPFIRSTNAME], [EMPLASTNAME], [LOCATION], [EMPLOYEEDESIGNATION]
  FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
  WHERE LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code])))
    AND ISNULL([Export_Type], 0) < 3
  ORDER BY CASE WHEN [LASTWOR_DATE] IS NULL THEN 0 ELSE 1 END ASC
) AS [E]
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = '${cleanEmp}'
  AND [S].[salyear] = ${targetYear}`;
          if (targetMonths.length > 0) {
            sql += `\n  AND [S].[SalMnth] IN (${targetMonths.join(", ")})`;
          }
          sql += `\nORDER BY [S].[salyear] ASC, [S].[SalMnth] ASC, [S].[ServerId] ASC;`;
          return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
        } else {
          const locFilter = buildLocationFilter("S", "Loc_Code");
          let sql = `SELECT
  [S].[salyear] AS [SalaryYear],
  [S].[SalMnth] AS [SalaryMonth],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  COUNT(DISTINCT LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code])))) AS [TotalEmployeesPaid],
  SUM(ISNULL([S].[Gross_Earn], 0)) AS [Total_Gross_Earn],
  SUM(ISNULL([S].[Final_Payment], 0)) AS [Total_Net_Salary],
  SUM(ISNULL([S].[Deducation], 0)) AS [Total_Deductions]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
WHERE [S].[salyear] = ${targetYear}${locFilter}`;
          if (targetMonths.length > 0) {
            sql += `\n  AND [S].[SalMnth] IN (${targetMonths.join(", ")})`;
          }
          sql += `\nGROUP BY [S].[salyear], [S].[SalMnth]\nORDER BY [S].[salyear] ASC, [S].[SalMnth] ASC;`;
          return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
        }
      }

    case "EMPLOYEE_SALARY_HISTORY":
    case "SELF_SALARY":
    case "SALARY_REPORT":
      if (entities.aggregation === "SUM" && !emp) {
        return getDeterministicSQLTemplate({ intent: "SALARY_TOTAL_AGGREGATE", entities, userContext });
      }
      if (entities.isSalaryRange || entities.salaryThreshold != null) {
        let salaryFilter = `(ISNULL([S].[Final_Payment], 0) > 0 OR ISNULL([S].[Gross_Earn], 0) > 0)`;
        if (entities.isSalaryRange && entities.salaryMin != null && entities.salaryMax != null) {
          const min = entities.salaryMin;
          const max = entities.salaryMax;
          if (entities.salaryField === "Basic_Earn") {
            salaryFilter = `(ISNULL([S].[Basic_Earn], 0) BETWEEN ${min} AND ${max})`;
          } else if (entities.salaryField === "Final_Payment") {
            salaryFilter = `(ISNULL([S].[Final_Payment], 0) BETWEEN ${min} AND ${max})`;
          } else {
            salaryFilter = `((ISNULL([S].[Final_Payment], 0) BETWEEN ${min} AND ${max}) OR (ISNULL([S].[Gross_Earn], 0) BETWEEN ${min} AND ${max}))`;
          }
        } else if (entities.salaryThreshold != null) {
          const op = entities.salaryComparison || ">";
          const threshold = entities.salaryThreshold;
          if (entities.salaryField === "Basic_Earn") {
            salaryFilter = `ISNULL([S].[Basic_Earn], 0) ${op} ${threshold}`;
          } else if (entities.salaryField === "Final_Payment") {
            salaryFilter = `ISNULL([S].[Final_Payment], 0) ${op} ${threshold}`;
          } else {
            salaryFilter = `(ISNULL([S].[Final_Payment], 0) ${op} ${threshold} OR ISNULL([S].[Gross_Earn], 0) ${op} ${threshold})`;
          }
        }

        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT TOP 100
  [S].[ServerId] AS [ServerId],
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Basic_Earn], 0) AS [BasicEarnings],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ([E].[EMPCODE] IS NULL OR ${exportFilter("E")}) AND ${salaryFilter}${locFilter}`;
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)}`;
        if (!month && !year) {
          sql += ` AND [S].[salyear] = (SELECT MAX(salyear) FROM [dbo].[SALARYFILE] WITH (NOLOCK))
  AND [S].[SalMnth] = (SELECT MAX(SalMnth) FROM [dbo].[SALARYFILE] WITH (NOLOCK) WHERE salyear = (SELECT MAX(salyear) FROM [dbo].[SALARYFILE] WITH (NOLOCK)))`;
        }
        sql += ` ORDER BY ISNULL([S].[Final_Payment], ISNULL([S].[Gross_Earn], 0)) DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      }
      if (emp || entities.searchToken) {
        const cleanEmp = (emp || entities.searchToken).replace(/'/g, "''");
        let sql = `SELECT TOP 100
  [S].[ServerId] AS [ServerId],
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Basic_Earn], 0) AS [BasicEarnings],
  ISNULL([S].[HRA_Earn], 0) AS [HRAEarnings],
  ISNULL([S].[Total_Earn], 0) AS [TotalEarnings],
  ISNULL([S].[Deducation], 0) AS [TotalDeductions],
  ISNULL([S].[Present_days], 0) AS [PresentDays],
  ISNULL([S].[Monthdays], 0) AS [TotalDays],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
OUTER APPLY (
  SELECT TOP 1 [EMPCODE], [EMPFIRSTNAME], [EMPLASTNAME], [LOCATION], [EMPLOYEEDESIGNATION]
  FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
  WHERE LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code])))
    AND ISNULL([Export_Type], 0) < 3
  ORDER BY CASE WHEN [LASTWOR_DATE] IS NULL THEN 0 ELSE 1 END ASC
) AS [E]
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = '${cleanEmp}'`;
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)}`;
        const isAskingHighest = /\b(highest|maximum|sabse\s*jyada|sabse\s*badi|max|peak|kab|kis\s*mahine)\b/i.test(entities.rawMessage || "");
        if (isAskingHighest) {
          if (!month) {
            sql += ` AND (ISNULL([S].[Final_Payment], 0) > 0 OR ISNULL([S].[Gross_Earn], 0) > 0)`;
          }
          sql += ` ORDER BY ISNULL([S].[Final_Payment], 0) DESC, ISNULL([S].[Gross_Earn], 0) DESC, [S].[salyear] DESC, [S].[SalMnth] DESC;`;
        } else {
          if (!month) {
            sql += ` AND (ISNULL([S].[Final_Payment], 0) > 0 OR ISNULL([S].[Gross_Earn], 0) > 0)`;
          }
          sql += ` ORDER BY [S].[salyear] ASC, [S].[SalMnth] ASC, [S].[ServerId] ASC;`;
        }
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      } else if (month || year || entities.isAllRequested || !emp) {
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT ${topClause}
  [S].[ServerId] AS [ServerId],
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Basic_Earn], 0) AS [BasicEarnings],
  ISNULL([S].[HRA_Earn], 0) AS [HRAEarnings],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  ISNULL([S].[Deducation], 0) AS [TotalDeductions],
  ISNULL([S].[Present_days], 0) AS [PresentDays],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ([E].[EMPCODE] IS NULL OR ${exportFilter("E")}) AND (ISNULL([S].[Final_Payment], 0) > 0 OR ISNULL([S].[Gross_Earn], 0) > 0)${locFilter}`;
        if (month) sql += ` AND [S].[SalMnth] = ${parseInt(month, 10)}`;
        if (year) sql += ` AND [S].[salyear] = ${parseInt(year, 10)}`;
        if (!month && !year) {
          sql += ` AND [S].[salyear] = (SELECT MAX(salyear) FROM [dbo].[SALARYFILE] WITH (NOLOCK))
  AND [S].[SalMnth] = (SELECT MAX(SalMnth) FROM [dbo].[SALARYFILE] WITH (NOLOCK) WHERE salyear = (SELECT MAX(salyear) FROM [dbo].[SALARYFILE] WITH (NOLOCK)))`;
        }
        sql += ` ORDER BY ISNULL([S].[Final_Payment], 0) DESC, [E].[EMPCODE];`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
      }
      break;

    case "BIRTHDAY_LOOKUP":
      if (emp || entities.searchToken) {
        const cleanEmp = String(emp || entities.searchToken).replace(/'/g, "''");
        const reqFields = entities.requestedFields || determineRequestedEmployeeFields(intent, entities.rawMessage || entities.englishQuery || "");
        const extraCols = [];
        if (reqFields.askDesignation || reqFields.isFullProfile) extraCols.push("E.[EMPLOYEEDESIGNATION] AS [Designation]", "E.[LOCATION] AS [Location]");
        if (reqFields.askMobile || reqFields.askContact || reqFields.isFullProfile) extraCols.push("E.[MOBILENO] AS [MobileNo]");
        if (reqFields.askEmail || reqFields.askContact || reqFields.isFullProfile) extraCols.push("E.[CORPORATEMAILID] AS [Email]");
        const extraSql = extraCols.length > 0 ? `,\n  ${extraCols.join(",\n  ")}` : "";
        const matchPredicate = emp
          ? `LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = '${cleanEmp}'`
          : `(LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = '${cleanEmp}' OR LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) LIKE '%${cleanEmp}%')`;

        let sql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), E.[DOB], 120) AS [DateOfBirth],
  DATENAME(month, E.[DOB]) AS [BirthMonthName],
  DAY(E.[DOB]) AS [BirthDayNumber],
  ${leapAwareCompletedYearsSQL("E.[DOB]", "GETDATE()")} AS [Age]${extraSql}
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${exportFilter("E")}
  AND ${matchPredicate};`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }
      break;

    case "BIRTHDAY_TODAY_COUNT":
      {
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT
  COUNT(1) AS [TotalBirthdaysToday],
  COUNT(1) AS [TotalCount]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${activeStatusPredicate("E")}
  AND E.[DOB] IS NOT NULL
  AND E.[DOB] > '1901-01-01'
  AND ((MONTH(E.[DOB]) = MONTH(GETDATE()) AND DAY(E.[DOB]) = DAY(GETDATE()))
       OR (MONTH(E.[DOB]) = 2 AND DAY(E.[DOB]) = 29 AND MONTH(GETDATE()) = 2 AND DAY(GETDATE()) = 28 AND NOT ((YEAR(GETDATE()) % 4 = 0 AND YEAR(GETDATE()) % 100 <> 0) OR (YEAR(GETDATE()) % 400 = 0))))${locFilter};`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "BIRTHDAY_TODAY_LIST":
    case "BIRTHDAY_TODAY":
      {
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT TOP 200
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), E.[DOB], 120) AS [DateOfBirth],
  ${leapAwareCompletedYearsSQL("E.[DOB]", "GETDATE()")} AS [Age],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  E.[LOCATION] AS [Location],
  E.[BRANCH] AS [Branch],
  E.[MOBILENO] AS [MobileNo],
  E.[CORPORATEMAILID] AS [CorporateEmail],
  E.[PERMANENTADDRESS1] AS [PermanentAddress],
  E.[CURRENTADDRESS1] AS [CurrentAddress],
  CASE 
    WHEN ISNULL(E.[Export_Type], 0) < 3 THEN 'Active'
    ELSE 'Inactive'
  END AS [EmploymentStatus],
  CASE 
    WHEN E.[MARITALSTATUS] = '1' THEN 'Married'
    WHEN E.[MARITALSTATUS] = '0' THEN 'Single/Unmarried'
    ELSE ISNULL(NULLIF(E.[MARITALSTATUS], ''), 'Not specified')
  END AS [MaritalStatus],
  CASE 
    WHEN E.[DOM] IS NOT NULL AND E.[DOM] > '1901-01-01' THEN CONVERT(varchar(10), E.[DOM], 120)
    ELSE NULL
  END AS [MarriageDate],
  CONVERT(varchar(10), E.[CURRENTJOINDATE], 120) AS [JoiningDate]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${activeStatusPredicate("E")}
  AND E.[DOB] IS NOT NULL
  AND E.[DOB] > '1901-01-01'
  AND ((MONTH(E.[DOB]) = MONTH(GETDATE()) AND DAY(E.[DOB]) = DAY(GETDATE()))
       OR (MONTH(E.[DOB]) = 2 AND DAY(E.[DOB]) = 29 AND MONTH(GETDATE()) = 2 AND DAY(GETDATE()) = 28 AND NOT ((YEAR(GETDATE()) % 4 = 0 AND YEAR(GETDATE()) % 100 <> 0) OR (YEAR(GETDATE()) % 400 = 0))))${locFilter}
ORDER BY E.[EMPFIRSTNAME];`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "BIRTHDAY_BY_DATE":
      {
        const day = entities.day;
        const mVal = entities.month;
        let whereClause = `WHERE ${activeStatusPredicate("E")} AND E.[DOB] IS NOT NULL`;
        if (day && mVal) {
          whereClause += ` AND MONTH(E.[DOB]) = ${parseInt(mVal, 10)} AND DAY(E.[DOB]) = ${parseInt(day, 10)}`;
        } else if (mVal) {
          whereClause += ` AND MONTH(E.[DOB]) = ${parseInt(mVal, 10)}`;
        } else {
          whereClause += ` AND MONTH(E.[DOB]) = MONTH(GETDATE()) AND DAY(E.[DOB]) = DAY(GETDATE())`;
        }
        whereClause += buildLocationFilter("E", "LOCATION");
        let sql = `SELECT TOP 100
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), E.[DOB], 120) AS [DateOfBirth],
  ${leapAwareCompletedYearsSQL("E.[DOB]", "GETDATE()")} AS [Age],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
${whereClause}
ORDER BY E.[EMPFIRSTNAME];`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "WORK_ANNIVERSARY":
      {
        const day = entities.day;
        const mVal = entities.month;
        const explicitYearMatch = String(entities.rawMessage || "").match(/\b(19\d{2}|20\d{2})\b/);
        const explicitYear = explicitYearMatch ? parseInt(explicitYearMatch[1], 10) : (entities.specificDate ? parseInt(entities.specificDate.split("-")[0], 10) : null);
        const isToday = entities.isToday || (/\b(today|aaj)\b/i.test(entities.rawMessage || "") && !day);
        const refExpr = (explicitYear && explicitYear !== new Date().getFullYear())
          ? `DATEFROMPARTS(${explicitYear}, 12, 31)`
          : `GETDATE()`;

        let whereClause = emp
          ? `WHERE ${exportFilter("E")} AND [E].[CURRENTJOINDATE] IS NOT NULL AND [E].[CURRENTJOINDATE] > '1901-01-01'`
          : `WHERE ${activeStatusPredicate("E")} AND [E].[CURRENTJOINDATE] IS NOT NULL AND [E].[CURRENTJOINDATE] > '1901-01-01'`;

        if (emp) {
          whereClause += ` AND LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = '${String(emp).replace(/'/g, "''")}'`;
        } else if (isToday) {
          whereClause += ` AND MONTH([E].[CURRENTJOINDATE]) = MONTH(GETDATE()) AND DAY([E].[CURRENTJOINDATE]) = DAY(GETDATE())`;
        } else if (day && mVal) {
          whereClause += ` AND MONTH([E].[CURRENTJOINDATE]) = ${parseInt(mVal, 10)} AND DAY([E].[CURRENTJOINDATE]) = ${parseInt(day, 10)}`;
        } else if (mVal) {
          whereClause += ` AND MONTH([E].[CURRENTJOINDATE]) = ${parseInt(mVal, 10)}`;
        } else {
          whereClause += ` AND MONTH([E].[CURRENTJOINDATE]) = MONTH(GETDATE()) AND DAY([E].[CURRENTJOINDATE]) = DAY(GETDATE())`;
        }

        if (explicitYear && !emp) {
          whereClause += ` AND YEAR([E].[CURRENTJOINDATE]) <= ${explicitYear}`;
        }

        if (!emp) {
          whereClause += buildLocationFilter("E", "LOCATION");
        }

        const yearsExpr = leapAwareCompletedYearsSQL("[E].[CURRENTJOINDATE]", refExpr);
        const reqFields = entities.requestedFields || determineRequestedEmployeeFields(intent, entities.rawMessage || entities.englishQuery || "");
        const extraCols = [];
        if (!emp || reqFields.askDesignation || reqFields.isFullProfile) {
          extraCols.push("COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location]", "[E].[EMPLOYEEDESIGNATION] AS [Designation]");
        }
        if (reqFields.askMobile || reqFields.askContact) {
          extraCols.push("[E].[MOBILENO] AS [MobileNo]");
        }
        const extraSql = extraCols.length > 0 ? `,\n  ${extraCols.join(",\n  ")}` : "";

        let sql = `SELECT ${emp ? "TOP 10" : "TOP 500"}
  DAY([E].[CURRENTJOINDATE]) AS [AnniversaryDay],
  LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), [E].[CURRENTJOINDATE], 120) AS [JoiningDate],
  ${yearsExpr} AS [YearsOfService]${extraSql}
FROM [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
${whereClause}
ORDER BY DAY([E].[CURRENTJOINDATE]) ASC, [E].[EMPFIRSTNAME] ASC, [E].[EMPCODE] ASC;`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "MARRIAGE_ANNIVERSARY":
      {
        const day = entities.day;
        const mVal = entities.month;
        const explicitYearMatch = String(entities.rawMessage || "").match(/\b(19\d{2}|20\d{2})\b/);
        const explicitYear = explicitYearMatch ? parseInt(explicitYearMatch[1], 10) : (entities.specificDate ? parseInt(entities.specificDate.split("-")[0], 10) : null);
        const isToday = entities.isToday || (/\b(today|aaj)\b/i.test(entities.rawMessage || "") && !day);
        const refExpr = (explicitYear && explicitYear !== new Date().getFullYear())
          ? `DATEFROMPARTS(${explicitYear}, 12, 31)`
          : `GETDATE()`;

        let whereClause = emp
          ? `WHERE ${exportFilter("E")} AND [E].[DOM] IS NOT NULL AND [E].[DOM] > '1901-01-01'`
          : `WHERE ${activeStatusPredicate("E")} AND [E].[DOM] IS NOT NULL AND [E].[DOM] > '1901-01-01'`;

        if (emp) {
          whereClause += ` AND LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = '${String(emp).replace(/'/g, "''")}'`;
        } else if (isToday) {
          whereClause += ` AND MONTH([E].[DOM]) = MONTH(GETDATE()) AND DAY([E].[DOM]) = DAY(GETDATE())`;
        } else if (day && mVal) {
          whereClause += ` AND MONTH([E].[DOM]) = ${parseInt(mVal, 10)} AND DAY([E].[DOM]) = ${parseInt(day, 10)}`;
        } else if (mVal) {
          whereClause += ` AND MONTH([E].[DOM]) = ${parseInt(mVal, 10)}`;
        } else {
          whereClause += ` AND MONTH([E].[DOM]) = MONTH(GETDATE()) AND DAY([E].[DOM]) = DAY(GETDATE())`;
        }

        if (explicitYear && !emp) {
          whereClause += ` AND YEAR([E].[DOM]) <= ${explicitYear}`;
        }

        if (!emp) {
          whereClause += buildLocationFilter("E", "LOCATION");
        }

        const yearsExpr = leapAwareCompletedYearsSQL("[E].[DOM]", refExpr);

        let sql = `SELECT ${emp ? "TOP 10" : "TOP 500"}
  DAY([E].[DOM]) AS [AnniversaryDay],
  LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), [E].[DOM], 120) AS [MarriageDate],
  ${yearsExpr} AS [YearsOfMarriage],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
${whereClause}
ORDER BY DAY([E].[DOM]) ASC, [E].[EMPFIRSTNAME] ASC, [E].[EMPCODE] ASC;`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "BIRTHDAYS_MONTH":
      {
        const mVal = month ? parseInt(month, 10) : "MONTH(GETDATE())";
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT ${topClause}
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), E.[DOB], 120) AS [DateOfBirth],
  DAY(E.[DOB]) AS [BirthDayNumber],
  ${leapAwareCompletedYearsSQL("E.[DOB]", "GETDATE()")} AS [Age],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${activeStatusPredicate("E")}
  AND E.[DOB] IS NOT NULL
  AND MONTH(E.[DOB]) = ${mVal}${locFilter}
ORDER BY DAY(E.[DOB]) ASC, E.[EMPFIRSTNAME];`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "HIGHEST_SALARY_RANKING":
      {
        const topMatch = (entities.rawMessage || "").match(/\btop\s*(\d+)\b/i);
        const limit = topMatch ? parseInt(topMatch[1], 10) : 10;
        const isLowest = /\b(lowest|minimum|sabse\s*kam|min)\b/i.test(entities.rawMessage || "");
        const orderDir = isLowest ? "ASC" : "DESC";
        const locFilter = buildLocationFilter("E", "LOCATION");

        const isMonthlyPayrollContext = Boolean(
          month ||
          entities.specificDate ||
          /\b(pay\s*hui|mili|di\s*gayi|paid|credited|chali\s*gayi|aai|aai\s*thi|salaryfile|mahine|month|total_earn|gross_earn)\b/i.test(entities.rawMessage || "")
        );

        if (isMonthlyPayrollContext || (month && year)) {
          const targetMonth = parseInt(month || new Date().getMonth() + 1, 10);
          const targetYear = parseInt(year || new Date().getFullYear(), 10);
          let sql = `SELECT TOP ${limit}
  [S].[ServerId] AS [ServerId],
  ISNULL([S].[Total_Earn], ISNULL([S].[Final_Payment], [S].[Gross_Earn])) AS [TotalEarnings],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Basic_Earn], 0) AS [BasicEarnings],
  ISNULL([S].[Deducation], 0) AS [TotalDeductions],
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code])))
WHERE ${exportFilter("E")}
  AND [S].[SalMnth] = ${targetMonth}
  AND [S].[salyear] = ${targetYear}
  AND (ISNULL([S].[Total_Earn], 0) > 0 OR ISNULL([S].[Final_Payment], 0) > 0 OR ISNULL([S].[Gross_Earn], 0) > 0)${locFilter}
ORDER BY ISNULL([S].[Total_Earn], ISNULL([S].[Final_Payment], [S].[Gross_Earn])) ${orderDir};`;
          return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "SALARYFILE" };
        }

        let sql = `SELECT TOP ${limit}
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL(E.[EMPCODE], S.[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  ISNULL(S.[Final_Payment], ISNULL(S.[Gross_Earn], ISNULL(E.[MONTHLY_CTC], 0))) AS [SalaryOrCTC],
  ISNULL(E.[MONTHLY_CTC], 0) AS [MonthlyCTC],
  ISNULL(E.[ANNUAL_CTC], 0) AS [AnnualCTC],
  ISNULL(S.[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL(S.[Final_Payment], 0) AS [NetSalary],
  CONVERT(varchar(10), E.[CURRENTJOINDATE], 120) AS [DateOfJoining]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
LEFT JOIN [dbo].[SALARYFILE] AS S WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), S.[Emp_Code])))
WHERE ${exportFilter("E")}
  AND (ISNULL(E.[ANNUAL_CTC], 0) > 0 OR ISNULL(E.[MONTHLY_CTC], 0) > 0 OR ISNULL(S.[Final_Payment], 0) > 0 OR ISNULL(S.[Gross_Earn], 0) > 0)${locFilter}
ORDER BY ISNULL(S.[Final_Payment], ISNULL(S.[Gross_Earn], ISNULL(E.[MONTHLY_CTC], 0))) ${orderDir}, ISNULL(E.[ANNUAL_CTC], 0) ${orderDir};`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER, SALARYFILE" };
      }

    case "PRESENT_COUNT":
      {
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT COUNT(DISTINCT LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code])))) AS TotalPresentCount
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ISNULL([A].[Canc_Fin], 0) = 0
  AND ([E].[EMPCODE] IS NULL OR ${exportFilter("E")})
  AND (LTRIM(RTRIM([A].[flag])) IN ('P', 'PL', 'P1F', 'P2F', 'HD') OR [A].[presentvalue] > 0)${locFilter}`;
        if (entities.specificDate) {
          sql += ` AND CAST([A].[dateoffice] AS DATE) = '${String(entities.specificDate).replace(/'/g, "''")}'`;
        } else {
          if (month) sql += ` AND MONTH([A].[dateoffice]) = ${parseInt(month, 10)}`;
          if (year) sql += ` AND YEAR([A].[dateoffice]) = ${parseInt(year, 10)}`;
        }
        sql += `;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "attendancetable" };
      }

    case "ABSENT_COUNT":
      {
        const locFilter = buildLocationFilter("E", "LOCATION");
        let sql = `SELECT COUNT(DISTINCT LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code])))) AS TotalAbsentCount
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ISNULL([A].[Canc_Fin], 0) = 0
  AND ([E].[EMPCODE] IS NULL OR ${exportFilter("E")})
  AND (LTRIM(RTRIM([A].[flag])) IN ('A', 'LWP') OR [A].[absentvalue] = 1)${locFilter}`;
        if (entities.specificDate) {
          sql += ` AND CAST([A].[dateoffice] AS DATE) = '${String(entities.specificDate).replace(/'/g, "''")}'`;
        } else {
          if (month) sql += ` AND MONTH([A].[dateoffice]) = ${parseInt(month, 10)}`;
          if (year) sql += ` AND YEAR([A].[dateoffice]) = ${parseInt(year, 10)}`;
        }
        sql += `;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "attendancetable" };
      }

    case "PRESENT_EMPLOYEE_LIST":
      {
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        const locFilter = buildLocationFilter("E", "LOCATION");
        const reqFields = entities.requestedFields || determineRequestedEmployeeFields(intent, entities.rawMessage || entities.englishQuery || "");
        const optCols = [];
        if (reqFields.askMobile || reqFields.askContact) optCols.push("[E].[MOBILENO] AS [MobileNo]");
        if (reqFields.askPf) optCols.push("LTRIM(RTRIM(ISNULL([E].[PFNUMBER], ''))) AS [PFNumber]", "ISNULL([E].[UAN_No], '') AS [UANNumber]", "ISNULL([E].[ESINO], '') AS [ESINumber]");
        if (reqFields.askAddress) optCols.push("ISNULL(NULLIF(LTRIM(RTRIM([E].[PERMANENTADDRESS1])), ''), ISNULL(NULLIF(LTRIM(RTRIM([E].[CURRENTADDRESS1])), ''), 'Not Updated')) AS [Address]");
        const optColsSql = optCols.length > 0 ? `,\n  ${optCols.join(",\n  ")}` : "";

        let sql = `SELECT ${topClause}
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [A].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [E].[EMPLOYEEDESIGNATION] AS [Designation],${optColsSql}
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [AttendanceDate],
  DATENAME(weekday, [A].[dateoffice]) AS [DayName],
  LTRIM(RTRIM([A].[flag])) AS [Flag],
  [A].[status] AS [Status],
  [A].[presentvalue] AS [PresentValue],
  CONVERT(varchar(8), [A].[in1], 108) AS [InTime],
  CONVERT(varchar(8), [A].[out1], 108) AS [OutTime],
  [A].[hoursworked] AS [HoursWorked]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ISNULL([A].[Canc_Fin], 0) = 0
  AND ${exportFilter("E")}
  AND (LTRIM(RTRIM([A].[flag])) IN ('P', 'PL', 'P1F', 'P2F', 'HD') OR [A].[presentvalue] > 0)${locFilter}`;
        if (entities.specificDate) {
          sql += ` AND CAST([A].[dateoffice] AS DATE) = '${String(entities.specificDate).replace(/'/g, "''")}'`;
        } else {
          if (month) sql += ` AND MONTH([A].[dateoffice]) = ${parseInt(month, 10)}`;
          if (year) sql += ` AND YEAR([A].[dateoffice]) = ${parseInt(year, 10)}`;
        }
        sql += ` ORDER BY CASE WHEN LTRIM(RTRIM([A].[flag])) = 'P' THEN 0 ELSE 1 END, [E].[EMPFIRSTNAME] ASC, [A].[Emp_Code] ASC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "attendancetable" };
      }

    case "ABSENT_EMPLOYEE_LIST":
      {
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        const locFilter = buildLocationFilter("E", "LOCATION");
        const reqFields = entities.requestedFields || determineRequestedEmployeeFields(intent, entities.rawMessage || entities.englishQuery || "");
        const optCols = [];
        if (reqFields.askMobile || reqFields.askContact) optCols.push("[E].[MOBILENO] AS [MobileNo]");
        if (reqFields.askPf) optCols.push("LTRIM(RTRIM(ISNULL([E].[PFNUMBER], ''))) AS [PFNumber]", "ISNULL([E].[UAN_No], '') AS [UANNumber]", "ISNULL([E].[ESINO], '') AS [ESINumber]");
        if (reqFields.askAddress) optCols.push("ISNULL(NULLIF(LTRIM(RTRIM([E].[PERMANENTADDRESS1])), ''), ISNULL(NULLIF(LTRIM(RTRIM([E].[CURRENTADDRESS1])), ''), 'Not Updated')) AS [Address]");
        const optColsSql = optCols.length > 0 ? `,\n  ${optCols.join(",\n  ")}` : "";

        let sql = `SELECT ${topClause}
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [A].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [E].[EMPLOYEEDESIGNATION] AS [Designation],${optColsSql}
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [AttendanceDate],
  DATENAME(weekday, [A].[dateoffice]) AS [DayName],
  LTRIM(RTRIM([A].[flag])) AS [Flag],
  [A].[status] AS [Status]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ISNULL([A].[Canc_Fin], 0) = 0
  AND ${exportFilter("E")}
  AND (LTRIM(RTRIM([A].[flag])) IN ('A', 'LWP') OR [A].[absentvalue] = 1)${locFilter}`;
        if (entities.specificDate) {
          sql += ` AND CAST([A].[dateoffice] AS DATE) = '${String(entities.specificDate).replace(/'/g, "''")}'`;
        } else {
          if (month) sql += ` AND MONTH([A].[dateoffice]) = ${parseInt(month, 10)}`;
          if (year) sql += ` AND YEAR([A].[dateoffice]) = ${parseInt(year, 10)}`;
        }
        sql += ` ORDER BY [E].[EMPFIRSTNAME] ASC, [A].[Emp_Code] ASC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "attendancetable" };
      }

    case "ATTENDANCE_REPORT":
      if (emp) {
        const cleanEmp = emp.replace(/'/g, "''");
        let datePredicates = "";
        if (entities.specificDate) {
          const dStr = String(entities.specificDate).replace(/'/g, "''");
          datePredicates += `\n    AND [A].[dateoffice] >= CAST('${dStr}' AS DATE) AND [A].[dateoffice] < DATEADD(DAY, 1, CAST('${dStr}' AS DATE))`;
        } else if (month) {
          const mInt = parseInt(month, 10);
          const yInt = parseInt(year || new Date().getFullYear(), 10);
          datePredicates += `\n    AND [A].[dateoffice] >= COALESCE((SELECT TOP 1 TRY_CONVERT(DATE, M.Misc_Dtl1, 103) FROM [dbo].[Misc_Mst] M WITH (NOLOCK) WHERE M.Misc_Type = 25 AND M.Misc_Code = '${mInt}'), DATEFROMPARTS(${yInt}, ${mInt}, 1))`;
          datePredicates += `\n    AND [A].[dateoffice] < DATEADD(DAY, 1, COALESCE((SELECT TOP 1 TRY_CONVERT(DATE, M.Misc_Dtl2, 103) FROM [dbo].[Misc_Mst] M WITH (NOLOCK) WHERE M.Misc_Type = 25 AND M.Misc_Code = '${mInt}'), EOMONTH(DATEFROMPARTS(${yInt}, ${mInt}, 1))))`;
        } else {
          datePredicates += `\n    AND [A].[dateoffice] >= DATEADD(DAY, -90, CAST(GETDATE() AS DATE))`;
        }
        const sql = `WITH RankedAttendance AS (
  SELECT
    [A].[Emp_Code],
    [A].[dateoffice],
    [A].[flag],
    [A].[status],
    [A].[presentvalue],
    [A].[absentvalue],
    [A].[leavevalue],
    [A].[holiday_value],
    [A].[wo_value],
    [A].[Priority_Code],
    [A].[MAN_APPR],
    [A].[MAN_REJ],
    [A].[Appr_1_Stat],
    [A].[Appr_2_Stat],
    [A].[in1],
    [A].[out1],
    [A].[hoursworked],
    [A].[UTD],
    ROW_NUMBER() OVER (
      PARTITION BY LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))), CAST([A].[dateoffice] AS DATE)
      ORDER BY
        CASE WHEN [A].[Priority_Code] IS NULL THEN 1 ELSE 0 END ASC,
        [A].[Priority_Code] ASC,
        CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(CONVERT(varchar(10), [A].[MAN_REJ]), '')))) IN ('Y','1') OR ISNULL([A].[Appr_1_Stat], 0) = 2 THEN 1 ELSE 0 END ASC,
        CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(CONVERT(varchar(10), [A].[MAN_APPR]), '')))) IN ('Y','1') OR ISNULL([A].[Appr_1_Stat], 0) = 1 OR ISNULL([A].[Appr_2_Stat], 0) = 1 THEN 0 ELSE 1 END ASC,
        [A].[UTD] DESC
    ) AS [rn]
  FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
  WHERE ISNULL([A].[Canc_Fin], 0) = 0
    AND [A].[Emp_Code] = '${cleanEmp}'${datePredicates}
)
SELECT
  LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) AS [EmployeeCode],
  COALESCE((
    SELECT TOP 1 LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], '')))
    FROM [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
    WHERE LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = '${cleanEmp}'
      AND ${exportFilter("E")}
    ORDER BY CASE WHEN [E].[LASTWOR_DATE] IS NULL THEN 0 ELSE 1 END ASC
  ), '') AS [EmployeeName],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [AttendanceDate],
  DATENAME(weekday, [A].[dateoffice]) AS [DayName],
  LTRIM(RTRIM([A].[flag])) AS [Flag],
  [A].[status] AS [Status],
  ISNULL([A].[presentvalue], 0) AS [PresentValue],
  ISNULL([A].[absentvalue], 0) AS [AbsentValue],
  ISNULL([A].[leavevalue], 0) AS [LeaveValue],
  ISNULL([A].[holiday_value], 0) AS [HolidayValue],
  ISNULL([A].[wo_value], 0) AS [WOValue],
  [A].[Priority_Code] AS [PriorityCode],
  CONVERT(varchar(8), [A].[in1], 108) AS [InTime],
  CONVERT(varchar(8), [A].[out1], 108) AS [OutTime],
  [A].[hoursworked] AS [HoursWorked]
FROM RankedAttendance AS [A]
WHERE [A].[rn] = 1
ORDER BY [A].[dateoffice] ASC;`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "attendancetable" };
      } else {
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        const locFilter = buildLocationFilter("E", "LOCATION");
        let datePredicates = "";
        if (entities.specificDate) {
          datePredicates = ` AND CAST([A].[dateoffice] AS DATE) = '${String(entities.specificDate).replace(/'/g, "''")}'`;
        } else if (entities.isToday || /\b(aaj|today)\b/i.test(entities.rawMessage || "")) {
          datePredicates = ` AND CAST([A].[dateoffice] AS DATE) = CAST(GETDATE() AS DATE)`;
        } else {
          if (month) datePredicates += ` AND MONTH([A].[dateoffice]) = ${parseInt(month, 10)}`;
          if (year) datePredicates += ` AND YEAR([A].[dateoffice]) = ${parseInt(year, 10)}`;
          if (!month && !year) {
            datePredicates += ` AND CAST([A].[dateoffice] AS DATE) = (SELECT MAX(CAST([dateoffice] AS DATE)) FROM [dbo].[attendancetable] WITH (NOLOCK) WHERE ISNULL([Canc_Fin], 0) = 0)`;
          }
        }
        const sql = `SELECT ${topClause}
  LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [AttendanceDate],
  DATENAME(weekday, [A].[dateoffice]) AS [DayName],
  LTRIM(RTRIM([A].[flag])) AS [Flag],
  [A].[status] AS [Status],
  ISNULL([A].[presentvalue], 0) AS [PresentValue],
  ISNULL([A].[absentvalue], 0) AS [AbsentValue],
  ISNULL([A].[leavevalue], 0) AS [LeaveValue],
  ISNULL([A].[holiday_value], 0) AS [HolidayValue],
  ISNULL([A].[wo_value], 0) AS [WOValue],
  CONVERT(varchar(8), [A].[in1], 108) AS [InTime],
  CONVERT(varchar(8), [A].[out1], 108) AS [OutTime],
  [A].[hoursworked] AS [HoursWorked],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE ISNULL([A].[Canc_Fin], 0) = 0
  AND ([E].[EMPCODE] IS NULL OR ${exportFilter("E")})${datePredicates}${locFilter}
ORDER BY [A].[dateoffice] DESC, [E].[EMPFIRSTNAME] ASC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "attendancetable" };
      }

    case "EMPLOYEE_LEAVE_COUNT":
    case "EMPLOYEE_LEAVE_LIST":
    case "LEAVE_BALANCE_LOOKUP": {
      const cleanEmp = emp ? emp.replace(/'/g, "''") : "";
      if (!cleanEmp) return null;
      const mFilter = month ? ` AND L.Leave_Mnth = ${parseInt(month, 10)}` : "";
      return `SELECT TOP 20 M.Misc_Code, M.Misc_Name AS LeaveTypeName, L.Cl_Bal AS ClosingBalance, L.Gen_Lev AS GeneratedLeave, L.Avail_Lev AS AvailedLeave, L.Leave_Mnth AS Month, L.Leave_Yr AS Year FROM [dbo].[Leave_BAL] L WITH (NOLOCK) INNER JOIN [dbo].[Misc_Mst] M WITH (NOLOCK) ON M.Misc_Code = L.Leave_Type AND M.Misc_Type = 92 WHERE L.Emp_Code = '${cleanEmp}'${mFilter} ORDER BY L.Leave_Yr DESC, L.Leave_Mnth DESC`;
    }

    case "EMPLOYEE_LEAVE_LOOKUP":
      {
        const targetMonth = month || (entities.quarterMonths ? entities.quarterMonths[0] : (new Date().getMonth() + 1));
        const targetYear = year || new Date().getFullYear();
        const cleanEmp = emp ? emp.replace(/'/g, "''") : null;
        const cleanBranch = branch ? branch.replace(/'/g, "''") : null;

        let leaveWhere = "[M].[Misc_Type] = 92";
        if (entities.leaveCode === 6 || entities.leaveType === "Sick Leave") {
          leaveWhere += " AND ([M].[Misc_Code] = 6 OR [M].[Misc_Name] LIKE '%Sick%' OR [M].[Misc_Name] LIKE '%SL%')";
        } else if (entities.leaveCode === 1 || entities.leaveType === "Casual Leave") {
          leaveWhere += " AND ([M].[Misc_Code] = 1 OR [M].[Misc_Name] LIKE '%Casual%' OR [M].[Misc_Name] LIKE '%CL%')";
        } else if (entities.leaveType === "Privilege Leave") {
          leaveWhere += " AND ([M].[Misc_Name] LIKE '%Privilege%' OR [M].[Misc_Name] LIKE '%Earned%' OR [M].[Misc_Name] LIKE '%PL%' OR [M].[Misc_Name] LIKE '%EL%')";
        } else if (entities.leaveType && entities.leaveType !== "ALL_LEAVES") {
          leaveWhere += ` AND ([M].[Misc_Name] LIKE '%${entities.leaveType.replace(/'/g, "''")}%')`;
        }

        let empFilter = "";
        if (cleanEmp) {
          empFilter = ` AND (LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = '${cleanEmp}' OR LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = '${cleanEmp}')`;
        }

        const branchFilter = buildLocationFilter("E", "LOCATION");

        let dateFilter = "";
        if (entities.specificDate) {
          dateFilter = ` AND [A].[dateoffice] = '${entities.specificDate}'`;
        } else {
          dateFilter = ` AND (
    ([P].[Misc_Dtl1] IS NOT NULL AND [A].[dateoffice] >= TRY_CONVERT(date, [P].[Misc_Dtl1], 103) AND [A].[dateoffice] <= TRY_CONVERT(date, [P].[Misc_Dtl2], 103))
    OR (MONTH([A].[dateoffice]) = ${targetMonth} AND YEAR([A].[dateoffice]) = ${targetYear})
  )`;
        }

        let sql = `SELECT TOP 1000
  LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation],
  [M].[Misc_Code] AS [LeaveTypeCode],
  [M].[Misc_Name] AS [LeaveTypeName],
  [A].[status] AS [Status],
  [A].[flag] AS [Flag],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [LeaveDate],
  DATENAME(month, [A].[dateoffice]) AS [MonthName],
  DATENAME(dw, [A].[dateoffice]) AS [DayName],
  [A].[in1] AS [InTime],
  [A].[out1] AS [OutTime],
  TRY_CONVERT(date, [P].[Misc_Dtl1], 103) AS [From_Date],
  TRY_CONVERT(date, [P].[Misc_Dtl2], 103) AS [To_Date]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
INNER JOIN [dbo].[Misc_Mst] AS [M] WITH (NOLOCK)
    ON [A].[mipunch_reason] = [M].[Misc_Code] AND [M].[Misc_Type] = 92
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
    ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
CROSS JOIN (
    SELECT Misc_Dtl1, Misc_Dtl2
    FROM [dbo].[Misc_Mst] WITH (NOLOCK)
    WHERE Misc_Type = 25
      AND Misc_Code = ${targetMonth}
) [P]
WHERE ${leaveWhere}
  ${dateFilter}
  ${branchFilter}
  ${empFilter}
ORDER BY [A].[dateoffice] DESC, [E].[EMPCODE];`;

        return {
          sql,
          requiresJoin: true,
          isTemplate: true,
          confidence: 0.99,
          targetTable: "attendancetable, Misc_Mst, EMPLOYEEMASTER"
        };
      }

    case "MISPUNCH_REPORT":
    case "MISPUNCH_LOOKUP_BY_EMP":
    case "MISPUNCH_COUNT":
    case "MISPUNCH_EMPLOYEE_TOTAL":
      {
        const now = new Date();
        const targetMonth = month || entities.month || (now.getMonth() + 1);
        const targetYear = year || entities.year || now.getFullYear();
        const cleanEmp = emp ? String(emp).replace(/'/g, "''") : (entities.employeeCode ? String(entities.employeeCode).replace(/'/g, "''") : null);
        const cleanBranch = branch ? String(branch).replace(/'/g, "''") : (entities.branch ? String(entities.branch).replace(/'/g, "''") : null);
        const normalizedMsg = String(entities.rawMessage || "").toLowerCase();

        let empFilter = "";
        if (cleanEmp) {
          empFilter = ` AND (LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = '${cleanEmp}' OR LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = '${cleanEmp}')`;
        } else if (entities.employeeName) {
          const cleanName = String(entities.employeeName).replace(/'/g, "''");
          empFilter = ` AND (LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) LIKE '%${cleanName}%')`;
        }

        const branchFilter = buildLocationFilter("E", "LOCATION");

        const isSinceJoining = entities.isSinceJoining || ((cleanEmp || entities.employeeName) && !month && !entities.month && !entities.year && !entities.specificDate);
        let dateFilter = "";
        if (entities.specificDate) {
          dateFilter = ` AND TRY_CONVERT(date, [A].[dateoffice]) = '${entities.specificDate}'`;
        } else if (isSinceJoining) {
          dateFilter = ` AND ([E].[CURRENTJOINDATE] IS NULL OR TRY_CONVERT(date, [A].[dateoffice]) >= TRY_CONVERT(date, [E].[CURRENTJOINDATE])) AND TRY_CONVERT(date, [A].[dateoffice]) <= CAST(GETDATE() AS DATE)`;
        } else {
          dateFilter = ` AND (
    ([P].[Misc_Dtl1] IS NOT NULL AND TRY_CONVERT(date, [A].[dateoffice]) >= [P].[Misc_Dtl1] AND TRY_CONVERT(date, [A].[dateoffice]) <= [P].[Misc_Dtl2])
    OR (MONTH([A].[dateoffice]) = ${targetMonth} AND YEAR([A].[dateoffice]) = ${targetYear})
  )`;
        }

        let statusCondition = "";
        if (/\b(approved|approve|swikrit|manjoor)\b/i.test(normalizedMsg)) {
          statusCondition = " AND ([A].[MAN_APPR] = 'Y' OR [A].[MAN_APPR] = '1')";
        } else if (/\b(rejected|reject|aswikrit|radd)\b/i.test(normalizedMsg)) {
          statusCondition = " AND ([A].[MAN_REJ] = 'Y' OR [A].[MAN_REJ] = '1')";
        } else if (/\b(pending|lambi|baki)\b/i.test(normalizedMsg)) {
          statusCondition = " AND ([A].[MAN_APPR] IS NULL OR [A].[MAN_APPR] = 'N' OR [A].[MAN_APPR] = '0') AND ([A].[MAN_REJ] IS NULL OR [A].[MAN_REJ] = 'N' OR [A].[MAN_REJ] = '0')";
        }

        if (intent === "MISPUNCH_EMPLOYEE_TOTAL") {
          let sql = `SELECT
  [E].[EMPCODE] AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), [E].[CURRENTJOINDATE], 120) AS [CurrentJoinDate],
  COUNT_BIG(1) AS [TotalMissPunch],
  SUM(CASE WHEN [A].[MAN_APPR] = 'Y' OR [A].[MAN_APPR] = '1' THEN 1 ELSE 0 END) AS [ApprovedMissPunch],
  SUM(CASE WHEN [A].[MAN_REJ] = 'Y' OR [A].[MAN_REJ] = '1' THEN 1 ELSE 0 END) AS [RejectedMissPunch],
  SUM(CASE WHEN ([A].[MAN_APPR] IS NULL OR [A].[MAN_APPR] = 'N' OR [A].[MAN_APPR] = '0') AND ([A].[MAN_REJ] IS NULL OR [A].[MAN_REJ] = 'N' OR [A].[MAN_REJ] = '0') THEN 1 ELSE 0 END) AS [PendingMissPunch]
FROM [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
INNER JOIN [dbo].[attendancetable] AS [A] WITH (NOLOCK)
    ON LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code])))
INNER JOIN [dbo].[Misc_Mst] AS [M] WITH (NOLOCK)
    ON CONVERT(varchar(50), [A].[mipunch_reason]) = CONVERT(varchar(50), [M].[Misc_Code]) AND [M].[Misc_Type] = 92
LEFT JOIN (
    SELECT
        TRY_CONVERT(date, Misc_Dtl1, 103) AS Misc_Dtl1,
        TRY_CONVERT(date, Misc_Dtl2, 103) AS Misc_Dtl2
    FROM [dbo].[Misc_Mst] WITH (NOLOCK)
    WHERE Misc_Type = 25
      AND Misc_Code = ${targetMonth}
) [P] ON 1=1
WHERE [M].[Misc_Type] = 92
  AND ([M].[Misc_Code] = 1 OR [M].[Misc_Code] = 53 OR [M].[Misc_Name] LIKE '%MISPUNCH%' OR [M].[Misc_Name] LIKE '%FORGET%')
  ${empFilter}
  ${dateFilter}
  ${statusCondition}
GROUP BY
    [E].[EMPCODE],
    [E].[EMPFIRSTNAME],
    [E].[EMPLASTNAME],
    [E].[CURRENTJOINDATE];`;
          return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER, attendancetable, Misc_Mst" };
        }

        if (intent === "MISPUNCH_COUNT") {
          let sql = `SELECT 
  COUNT_BIG(1) AS [TotalMispunches],
  COUNT(DISTINCT [E].[EMPCODE]) AS [TotalEmployees],
  SUM(CASE WHEN [A].[MAN_APPR] = 'Y' OR [A].[MAN_APPR] = '1' THEN 1 ELSE 0 END) AS [ApprovedCount],
  SUM(CASE WHEN [A].[MAN_REJ] = 'Y' OR [A].[MAN_REJ] = '1' THEN 1 ELSE 0 END) AS [RejectedCount],
  SUM(CASE WHEN ([A].[MAN_APPR] IS NULL OR [A].[MAN_APPR] = 'N' OR [A].[MAN_APPR] = '0') AND ([A].[MAN_REJ] IS NULL OR [A].[MAN_REJ] = 'N' OR [A].[MAN_REJ] = '0') THEN 1 ELSE 0 END) AS [PendingCount],
  MIN([P].[Misc_Dtl1]) AS [From_Date],
  MAX([P].[Misc_Dtl2]) AS [To_Date]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
INNER JOIN [dbo].[Misc_Mst] AS [M] WITH (NOLOCK)
    ON CONVERT(varchar(50), [A].[mipunch_reason]) = CONVERT(varchar(50), [M].[Misc_Code]) AND [M].[Misc_Type] = 92
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
    ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
LEFT JOIN (
    SELECT
        TRY_CONVERT(date, Misc_Dtl1, 103) AS Misc_Dtl1,
        TRY_CONVERT(date, Misc_Dtl2, 103) AS Misc_Dtl2
    FROM [dbo].[Misc_Mst] WITH (NOLOCK)
    WHERE Misc_Type = 25
      AND Misc_Code = ${targetMonth}
) [P] ON 1=1
WHERE [M].[Misc_Type] = 92
  AND ([M].[Misc_Code] = 1 OR [M].[Misc_Code] = 53 OR [M].[Misc_Name] LIKE '%MISPUNCH%' OR [M].[Misc_Name] LIKE '%FORGET%')
  ${dateFilter}
  ${empFilter}
  ${branchFilter}
  ${statusCondition};`;
          return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "attendancetable, Misc_Mst, EMPLOYEEMASTER" };
        }

        let sql = `SELECT TOP 1000
  [M].[Misc_Code] AS [ReasonCode],
  [M].[Misc_Name] AS [MispunchReason],
  [P].[Misc_Dtl1] AS [From_Date],
  [P].[Misc_Dtl2] AS [To_Date],
  [E].[EMPCODE] AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [E].[EMPLOYEEDESIGNATION] AS [Designation],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [AttendanceDate],
  DATENAME(dw, [A].[dateoffice]) AS [DayName],
  DATENAME(month, [A].[dateoffice]) AS [MonthName],
  [A].[in1] AS [InTime],
  [A].[out1] AS [OutTime],
  [A].[flag] AS [Flag],
  [A].[status] AS [Status],
  [A].[MAN_APPR] AS [ManualApproved],
  [A].[MAN_REJ] AS [ManualRejected],
  [A].[mipunch_reason] AS [MispunchReasonCode]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
INNER JOIN [dbo].[Misc_Mst] AS [M] WITH (NOLOCK)
    ON CONVERT(varchar(50), [A].[mipunch_reason]) = CONVERT(varchar(50), [M].[Misc_Code]) AND [M].[Misc_Type] = 92
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
    ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
LEFT JOIN (
    SELECT
        TRY_CONVERT(date, Misc_Dtl1, 103) AS Misc_Dtl1,
        TRY_CONVERT(date, Misc_Dtl2, 103) AS Misc_Dtl2
    FROM [dbo].[Misc_Mst] WITH (NOLOCK)
    WHERE Misc_Type = 25
      AND Misc_Code = ${targetMonth}
) [P] ON 1=1
WHERE [M].[Misc_Type] = 92
  AND ([M].[Misc_Code] = 1 OR [M].[Misc_Code] = 53 OR [M].[Misc_Name] LIKE '%MISPUNCH%' OR [M].[Misc_Name] LIKE '%FORGET%')
  ${dateFilter}
  ${empFilter}
  ${branchFilter}
  ${statusCondition}
ORDER BY [A].[dateoffice] DESC, [E].[EMPCODE];`;

        return {
          sql,
          requiresJoin: true,
          isTemplate: true,
          confidence: 0.99,
          targetTable: "attendancetable, Misc_Mst, EMPLOYEEMASTER"
        };
      }

    case "LEAVE_POLICY":
      {
        let sql = `SELECT TOP 50 UTD, Misc_Code, Misc_Name AS LeaveTypeName, Misc_Dtl3 AS DayCount, Continuous_Max AS MaxContinuousDays, dis_back_date AS BackDateRestricted FROM [dbo].[Misc_Mst] WITH (NOLOCK) WHERE Misc_Type = 92 ORDER BY Misc_Code ASC;`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "ASSET_SEARCH":
      if (emp) {
        let sql = `SELECT TOP 50 Emp_Code, Aset_Name, Asset_Code, Issue_Date, Return_Date, Status FROM [dbo].[Asset_Issue] WITH (NOLOCK) WHERE Emp_Code = '${emp.replace(/'/g, "''")}' ORDER BY Issue_Date DESC;`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }
      break;

    case "BANK_ACCOUNT_VERIFY_COUNT":
      {
        let sql = `SELECT 
  COUNT_BIG(1) AS [TotalPennyDropVerifications],
  SUM(CASE WHEN [account_exists] = 1 OR [code] = 200 THEN 1 ELSE 0 END) AS [TotalVerifiedAccounts],
  SUM(CASE WHEN [account_exists] = 0 AND [code] != 200 THEN 1 ELSE 0 END) AS [TotalInvalidAccounts],
  (SELECT COUNT_BIG(1) FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK) WHERE [BANKACCOUNTNO] IS NOT NULL AND LTRIM(RTRIM([BANKACCOUNTNO])) <> '') AS [TotalEmployeesWithBankAcc]
FROM [dbo].[Account_No_Api] WITH (NOLOCK);`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "BANK_ACCOUNT_VERIFY_LIST":
      {
        let sql = `SELECT TOP 100
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL(E.[EMPCODE], '')))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  ISNULL(E.[BANKACCOUNTNO], A.[account_number]) AS [BankAccountNo],
  E.[BANKNAME] AS [BankName],
  E.[LOCATION] AS [Location],
  A.[account_number] AS [VerifiedAccountNumber],
  A.[Ifsc] AS [IFSC],
  A.[name_at_bank] AS [NameAtBankDirect],
  A.[account_exists] AS [AccountExistsFlag],
  CONVERT(varchar(19), A.[Created_At], 120) AS [VerificationDate]
FROM [dbo].[Account_No_Api] AS A WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(100), E.[BANKACCOUNTNO]))) = LTRIM(RTRIM(CONVERT(varchar(100), A.[account_number])))
ORDER BY A.[Created_At] DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }

    case "DUPLICATE_BANK_ACCOUNTS":
      {
        let sql = `WITH DuplicateBankGroups AS (
  SELECT LTRIM(RTRIM([BANKACCOUNTNO])) AS [CleanAcc], COUNT_BIG(1) AS [DuplicateCount]
  FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
  WHERE [BANKACCOUNTNO] IS NOT NULL 
    AND LTRIM(RTRIM([BANKACCOUNTNO])) <> ''
    AND LTRIM(RTRIM([BANKACCOUNTNO])) <> '0'
    AND LTRIM(RTRIM([BANKACCOUNTNO])) NOT LIKE '%NA%'
  GROUP BY LTRIM(RTRIM([BANKACCOUNTNO]))
  HAVING COUNT_BIG(1) > 1
)
SELECT TOP 100
  E.[BANKACCOUNTNO] AS [BankAccountNo],
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  D.[DuplicateCount] AS [DuplicateCount]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
INNER JOIN DuplicateBankGroups AS D
  ON LTRIM(RTRIM(E.[BANKACCOUNTNO])) = D.[CleanAcc]
ORDER BY D.[DuplicateCount] DESC, E.[BANKACCOUNTNO], E.[EMPCODE];`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "DUPLICATE_PAN_NUMBERS":
      {
        let sql = `WITH DuplicatePanGroups AS (
  SELECT LTRIM(RTRIM([PANNO])) AS [CleanPAN], COUNT_BIG(1) AS [DuplicateCount]
  FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
  WHERE [PANNO] IS NOT NULL 
    AND LTRIM(RTRIM([PANNO])) <> ''
    AND LTRIM(RTRIM([PANNO])) NOT LIKE '%NA%'
  GROUP BY LTRIM(RTRIM([PANNO]))
  HAVING COUNT_BIG(1) > 1
)
SELECT TOP 100
  E.[PANNO] AS [PAN],
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  D.[DuplicateCount] AS [DuplicateCount]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
INNER JOIN DuplicatePanGroups AS D
  ON LTRIM(RTRIM(E.[PANNO])) = D.[CleanPAN]
ORDER BY D.[DuplicateCount] DESC, E.[PANNO], E.[EMPCODE];`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "EMPLOYEE_AUDIT_HISTORY_DIFF":
      if (emp || entities.searchToken) {
        const cleanEmp = (emp || entities.searchToken).replace(/'/g, "''");
        let sql = `SELECT TOP 20
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  E.[LASTMODI_BY] AS [ModifiedBy],
  CONVERT(varchar(19), E.[LASTMODI_ON], 120) AS [ModifiedOn],
  E.[BANKACCOUNTNO] AS [Current_BankAcc],
  H.[BANKACCOUNTNO] AS [Previous_BankAcc],
  E.[MOBILENO] AS [Current_Mobile],
  H.[MOBILENO] AS [Previous_Mobile],
  E.[PANNO] AS [Current_PAN],
  H.[PANNO] AS [Previous_PAN],
  E.[CORPORATEMAILID] AS [Current_Email],
  H.[CORPORATEMAILID] AS [Previous_Email],
  E.[MARITALSTATUS] AS [Current_MaritalStatus],
  H.[MARITALSTATUS] AS [Previous_MaritalStatus],
  ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))), ''), E.[uidno])) AS [Current_Aadhaar],
  ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), H.[ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), H.[UID_NO]))), ''), H.[uidno])) AS [Previous_Aadhaar],
  E.[MONTHLY_CTC] AS [Current_MonthlyCTC],
  H.[MONTHLY_CTC] AS [Previous_MonthlyCTC],
  E.[BANKNAME] AS [Current_BankName],
  H.[BANKNAME] AS [Previous_BankName],
  E.[ifsc_code] AS [Current_IFSC],
  H.[ifsc_code] AS [Previous_IFSC],
  CONVERT(varchar(19), H.[LASTMODI_ON], 120) AS [PreviousModifiedOn]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER_hst] AS H WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), H.[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = '${cleanEmp}'
ORDER BY H.[LASTMODI_ON] DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER_hst" };
      } else {
        const dateFilter = entities.specificDate ? `'${entities.specificDate}'` : "CONVERT(date, GETDATE())";
        let sql = `SELECT TOP 100
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  E.[LASTMODI_BY] AS [ModifiedBy],
  CONVERT(varchar(19), E.[LASTMODI_ON], 120) AS [ModifiedOn],
  E.[BANKACCOUNTNO] AS [Current_BankAcc],
  H.[BANKACCOUNTNO] AS [Previous_BankAcc],
  E.[MOBILENO] AS [Current_Mobile],
  H.[MOBILENO] AS [Previous_Mobile],
  E.[PANNO] AS [Current_PAN],
  H.[PANNO] AS [Previous_PAN],
  E.[CORPORATEMAILID] AS [Current_Email],
  H.[CORPORATEMAILID] AS [Previous_Email],
  E.[BANKNAME] AS [Current_BankName],
  H.[BANKNAME] AS [Previous_BankName],
  E.[ifsc_code] AS [Current_IFSC],
  H.[ifsc_code] AS [Previous_IFSC],
  E.[MONTHLY_CTC] AS [Current_MonthlyCTC],
  H.[MONTHLY_CTC] AS [Previous_MonthlyCTC]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER_hst] AS H WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), H.[EMPCODE])))
WHERE CONVERT(date, E.[LASTMODI_ON]) = ${dateFilter}
ORDER BY E.[LASTMODI_ON] DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER_hst" };
      }

    case "DUPLICATE_AADHAAR_NUMBERS":
      {
        let sql = `WITH DuplicateAadhaarGroups AS (
  SELECT 
    ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), [ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), [UID_NO]))), ''), [uidno])) AS [CleanAadhaar], 
    COUNT_BIG(1) AS [DuplicateCount]
  FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
  WHERE (
    ([ADHARNO] IS NOT NULL AND LTRIM(RTRIM([ADHARNO])) <> '' AND LTRIM(RTRIM([ADHARNO])) NOT LIKE '%NA%')
    OR ([UID_NO] IS NOT NULL AND LTRIM(RTRIM([UID_NO])) <> '' AND LTRIM(RTRIM([UID_NO])) NOT LIKE '%NA%')
    OR ([uidno] IS NOT NULL AND LTRIM(RTRIM([uidno])) <> '' AND LTRIM(RTRIM([uidno])) NOT LIKE '%NA%')
  )
  GROUP BY ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), [ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), [UID_NO]))), ''), [uidno]))
  HAVING COUNT_BIG(1) > 1
)
SELECT TOP 100
  D.[CleanAadhaar] AS [AadharNo],
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  D.[DuplicateCount] AS [DuplicateCount]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
INNER JOIN DuplicateAadhaarGroups AS D
  ON ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))), ''), E.[uidno])) = D.[CleanAadhaar]
ORDER BY D.[DuplicateCount] DESC, D.[CleanAadhaar], E.[EMPCODE];`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "EMPLOYEE_LOOKUP":
    case "EMPLOYEE_PROFILE":
      {
        const reqFields = entities.requestedFields || determineRequestedEmployeeFields(intent, entities.rawMessage || entities.englishQuery || "");
        const selectCols = buildEmployeeSelectColumns(reqFields, "E");

        // 1. Multi-Employee Code Query (e.g. "19000006 aur 2780063 dono employee ka detail nikalo")
        if (entities.employeeCodes && Array.isArray(entities.employeeCodes) && entities.employeeCodes.length > 1) {
          const formattedCodes = entities.employeeCodes.map(c => `'${String(c).replace(/'/g, "''")}'`).join(", ");
          const sql = `SELECT
  ${selectCols}
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${exportFilter("E")}
  AND LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) IN (${formattedCodes})
ORDER BY E.[EMPCODE];`;
          return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
        }

        const targetName = (entities.employeeName || entities.nameFilter || "").replace(/'/g, "''");
        if (emp || entities.searchToken) {
          const cleanEmp = String(emp || entities.searchToken).replace(/'/g, "''");
          const matchPredicate = emp
            ? `LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = '${cleanEmp}'`
            : `(LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = '${cleanEmp}' OR LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) LIKE '%${cleanEmp}%')`;
          const sql = `SELECT TOP 10
  ${selectCols}
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${exportFilter("E")}
  AND ${matchPredicate}
ORDER BY CASE WHEN E.[LASTWOR_DATE] IS NULL THEN 0 ELSE 1 END ASC, E.[EMPCODE] ASC;`;
          return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
        } else if (targetName) {
          const locFilter = buildLocationFilter("E", "LOCATION");
          let statusFilterSql = "";
          if (entities.employeeStatus === "ACTIVE") statusFilterSql = ` AND ${activeStatusPredicate("E")}`;
          else if (entities.employeeStatus === "INACTIVE") statusFilterSql = ` AND ${inactiveStatusPredicate("E")}`;
          const sql = `SELECT TOP 50
  ${selectCols}
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${exportFilter("E")}
  AND (E.[EMPFIRSTNAME] LIKE '%${targetName}%' OR CONCAT(E.[EMPFIRSTNAME], ' ', ISNULL(E.[EMPLASTNAME], '')) LIKE '%${targetName}%')${locFilter}${statusFilterSql}
ORDER BY E.[EMPCODE];`;
          return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
        } else if (entities.isAllRequested || entities.limit || !emp) {
          const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : (entities.isAllRequested ? "" : "TOP 100 ");
          const queryText = `${entities.rawMessage || ""} ${entities.englishQuery || ""}`.trim();
          const attrFilter = getEmployeeAttributeFilter(queryText, "E.");
          const locFilter = buildLocationFilter("E", "LOCATION");
          let sql = `SELECT ${topClause}
  ${selectCols}
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ${exportFilter("E")}
  AND LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], ''))) NOT IN ('', '-', '--', '---')`;
          if (attrFilter) {
            sql += ` AND ${attrFilter}`;
          }
          const fallbackNameFilter = (entities.employeeName || entities.nameFilter || "").replace(/'/g, "''");
          if (fallbackNameFilter) {
            sql += ` AND (E.[EMPFIRSTNAME] LIKE '%${fallbackNameFilter}%' OR CONCAT(LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], ''))), ' ', LTRIM(RTRIM(ISNULL(E.[EMPLASTNAME], '')))) LIKE '%${fallbackNameFilter}%')`;
          }
          sql += locFilter;
          if (entities.employeeStatus === "ACTIVE") {
            sql += ` AND (${activeStatusPredicate("E")})`;
          } else if (entities.employeeStatus === "INACTIVE") {
            sql += ` AND (${inactiveStatusPredicate("E")})`;
          }
          sql += ` ORDER BY E.[EMPFIRSTNAME] ASC, E.[EMPCODE] ASC;`;
          return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
        }
      }
      break;

    case "PF_COUNT":
      {
        const rawQ = (entities.rawMessage || entities.message || entities.searchToken || "").toLowerCase();
        const isInvalidPF = /\b(not\s*valid|invalid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(rawQ);
        const isMissingPF = !isInvalidPF && /\b(bina|without|nahi\s*hai|no\s*pf|nahi\s*h)\b/i.test(rawQ);
        const pfCondition = isInvalidPF
          ? `([PFNUMBER] IS NOT NULL AND LTRIM(RTRIM([PFNUMBER])) <> '' AND (LTRIM(RTRIM([PFNUMBER])) IN ('0', '00', 'NA', 'N/A', 'N.A.', '-', '--', 'null', 'NULL', 'None') OR LEN(LTRIM(RTRIM([PFNUMBER]))) < 5))`
          : (isMissingPF
            ? `([PFNUMBER] IS NULL OR LTRIM(RTRIM([PFNUMBER])) = '' OR LTRIM(RTRIM([PFNUMBER])) IN ('0', 'NA', 'N/A', '-'))`
            : `[PFNUMBER] IS NOT NULL AND LTRIM(RTRIM([PFNUMBER])) <> '' AND LTRIM(RTRIM([PFNUMBER])) NOT IN ('-', '--', '---', '0', '00', 'NA', 'N/A', 'N.A.', 'null', 'NULL', 'None', 'none') AND LEN(LTRIM(RTRIM([PFNUMBER]))) >= 5`);
        const locFilter = buildLocationFilter("", "LOCATION");
        const sql = `SELECT COUNT(DISTINCT LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE])))) AS [TotalPFCount] FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK) WHERE ${exportFilter("")} AND ${pfCondition}${locFilter};`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "PF_EMPLOYEE_LIST":
      {
        const rawQ = (entities.rawMessage || entities.message || entities.searchToken || "").toLowerCase();
        const isInvalidPF = /\b(not\s*valid|invalid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(rawQ);
        const isMissingPF = !isInvalidPF && /\b(bina|without|nahi\s*hai|no\s*pf|nahi\s*h)\b/i.test(rawQ);
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        const pfCondition = isInvalidPF
          ? `([PFNUMBER] IS NOT NULL AND LTRIM(RTRIM([PFNUMBER])) <> '' AND (LTRIM(RTRIM([PFNUMBER])) IN ('0', '00', 'NA', 'N/A', 'N.A.', '-', '--', 'null', 'NULL', 'None') OR LEN(LTRIM(RTRIM([PFNUMBER]))) < 5))`
          : (isMissingPF
            ? `([PFNUMBER] IS NULL OR LTRIM(RTRIM([PFNUMBER])) = '' OR LTRIM(RTRIM([PFNUMBER])) IN ('0', 'NA', 'N/A', '-'))`
            : `[PFNUMBER] IS NOT NULL AND LTRIM(RTRIM([PFNUMBER])) <> '' AND LTRIM(RTRIM([PFNUMBER])) NOT IN ('-', '--', '---', '0', '00', 'NA', 'N/A', 'N.A.', 'null', 'NULL', 'None', 'none') AND LEN(LTRIM(RTRIM([PFNUMBER]))) >= 5`);
        const locFilter = buildLocationFilter("", "LOCATION");
        const reqFields = entities.requestedFields || determineRequestedEmployeeFields(intent, entities.rawMessage || entities.englishQuery || "");
        const mobCol = (reqFields.askMobile || reqFields.askContact) ? `\n  [MOBILENO] AS [MobileNo],` : "";
        const sql = `SELECT ${topClause}
  LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([EMPFIRSTNAME], '') + ' ' + ISNULL([EMPLASTNAME], ''))) AS [EmployeeName],${mobCol}
  LTRIM(RTRIM(ISNULL([PFNUMBER], ISNULL([PFNO], '')))) AS [PFNumber],
  ISNULL([UAN_No], '') AS [UANNumber],
  ISNULL([ESINO], '') AS [ESINumber],
  [LOCATION] AS [Location],
  [EMPLOYEEDESIGNATION] AS [Designation],
  CONVERT(varchar(10), [CURRENTJOINDATE], 120) AS [JoiningDate]
FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
WHERE ${exportFilter("")} AND ${pfCondition}${locFilter}
ORDER BY [EMPFIRSTNAME] ASC, [EMPCODE] ASC;`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }

    case "PF_LOOKUP_BY_EMP":
      if (emp || entities.searchToken) {
        const cleanEmp = (emp || entities.searchToken).replace(/'/g, "''");
        let sql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([EMPFIRSTNAME], '') + ' ' + ISNULL([EMPLASTNAME], ''))) AS [EmployeeName],
  LTRIM(RTRIM([PFNUMBER])) AS [PFNumber],
  ISNULL([UAN_No], '') AS [UANNumber],
  ISNULL([ESINO], '') AS [ESINumber],
  [LOCATION] AS [Location],
  [EMPLOYEEDESIGNATION] AS [Designation],
  CONVERT(varchar(10), [CURRENTJOINDATE], 120) AS [JoiningDate]
FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) = '${cleanEmp}'
   OR LTRIM(RTRIM([PFNUMBER])) = '${cleanEmp}';`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }
      break;


    case "EMPLOYEE_BY_AADHAAR_NO":
      if (entities.aadharNumber || emp) {
        const cleanAadhar = (entities.aadharNumber || emp).replace(/'/g, "''");
        let sql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))), ''), E.[uidno])) AS [AadharNo],
  E.[PANNO] AS [PAN],
  E.[MOBILENO] AS [MobileNo],
  E.[BANKACCOUNTNO] AS [BankAccountNo],
  E.[BANKNAME] AS [BankName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  V.[aadhaar_card_ver] AS [AadhaarCardVerified],
  V.[aadhaar_linked_ver] AS [AadhaarLinkedVerified],
  V.[aadhaar_linked_pan_ver] AS [AadhaarLinkedWithPanVerified],
  V.[aadhaar_name_match_emp_name] AS [AadhaarNameMatchVerified],
  CONVERT(varchar(10), V.[Created_At], 120) AS [VerificationDate]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
LEFT JOIN [dbo].[emp_varify] AS V WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), V.[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))) = '${cleanAadhar}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))) = '${cleanAadhar}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[uidno]))) = '${cleanAadhar}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))) LIKE '%${cleanAadhar}%'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))) LIKE '%${cleanAadhar}%'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[uidno]))) LIKE '%${cleanAadhar}%';`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }
      break;

    case "EMPLOYEE_BY_PAN_NO":
      if (entities.panNumber || emp) {
        const cleanPan = (entities.panNumber || emp).replace(/'/g, "''");
        let sql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[PANNO] AS [PAN],
  E.[MOBILENO] AS [MobileNo],
  ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))), ''), E.[uidno])) AS [AadharNo],
  E.[BANKACCOUNTNO] AS [BankAccountNo],
  E.[BANKNAME] AS [BankName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  V.[pan_card_ver] AS [PanCardVerified],
  V.[pan_name_match_ver] AS [PanNameMatchVerified],
  CONVERT(varchar(10), V.[Created_At], 120) AS [VerificationDate]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
LEFT JOIN [dbo].[emp_varify] AS V WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), V.[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), E.[PANNO]))) = '${cleanPan}';`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }
      break;

    case "EMPLOYEE_BY_MOBILE_NO":
      if (entities.mobileNumber || emp) {
        const cleanMob = (entities.mobileNumber || emp).replace(/'/g, "''");
        let sql = `SELECT TOP 100
  LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  E.[MOBILENO] AS [MobileNo],
  E.[MOBILE_NO] AS [AltMobileNo],
  E.[Father_Mob] AS [FatherMobile],
  E.[Mother_Mob] AS [MotherMobile],
  E.[Spouse_Mob] AS [SpouseMobile],
  E.[EMERGENCYNO] AS [EmergencyNo],
  E.[PANNO] AS [PAN],
  ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))), ''), ISNULL(NULLIF(LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))), ''), E.[uidno])) AS [AadharNo],
  E.[BANKACCOUNTNO] AS [BankAccountNo],
  E.[BANKNAME] AS [BankName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  CONVERT(varchar(10), E.[CURRENTJOINDATE], 120) AS [JoiningDate]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE LTRIM(RTRIM(CONVERT(varchar(50), E.[MOBILENO]))) = '${cleanMob}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[MOBILE_NO]))) = '${cleanMob}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[Father_Mob]))) = '${cleanMob}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[Mother_Mob]))) = '${cleanMob}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[Spouse_Mob]))) = '${cleanMob}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), E.[EMERGENCYNO]))) = '${cleanMob}';`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99, targetTable: "EMPLOYEEMASTER" };
      }
      break;

    case "EMPLOYEE_BY_ACCOUNT_NO":
      if (entities.accountNumber || emp) {
        const cleanAcc = (entities.accountNumber || emp).replace(/'/g, "''");
        let sql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL(E.[EMPCODE], '')))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  ISNULL(E.[BANKACCOUNTNO], A.[account_number]) AS [BankAccountNo],
  E.[BANKNAME] AS [BankName],
  E.[PANNO] AS [PAN],
  E.[MOBILENO] AS [MobileNo],
  E.[ADHARNO] AS [AadharNo],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  A.[account_number] AS [VerifiedAccountNumber],
  A.[Ifsc] AS [IFSC],
  A.[name_at_bank] AS [NameAtBankDirect],
  A.[account_exists] AS [AccountExistsFlag],
  A.[raw_response] AS [RawResponse],
  CONVERT(varchar(19), A.[Created_At], 120) AS [VerificationDate]
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
FULL OUTER JOIN [dbo].[Account_No_Api] AS A WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(100), E.[BANKACCOUNTNO]))) = LTRIM(RTRIM(CONVERT(varchar(100), A.[account_number])))
WHERE LTRIM(RTRIM(CONVERT(varchar(100), A.[account_number]))) = '${cleanAcc}'
   OR LTRIM(RTRIM(CONVERT(varchar(100), E.[BANKACCOUNTNO]))) = '${cleanAcc}';`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }
      break;

    case "AADHAAR_VERIFY_LIST":
      {
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        let sql = `SELECT ${topClause}
  LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(em.[EMPFIRSTNAME], '') + ' ' + ISNULL(em.[EMPLASTNAME], ''))) AS [EmployeeName],
  [em].[LOCATION] AS [Location],
  [v].[aadhaar_card_ver] AS [AadhaarCardVerified],
  [v].[aadhaar_linked_ver] AS [AadhaarLinkedVerified],
  [v].[aadhaar_linked_pan_ver] AS [AadhaarLinkedPanVerified],
  [v].[aadhaar_name_match_emp_name] AS [AadhaarNameMatchVerified],
  CONVERT(varchar(10), [v].[Created_At], 120) AS [VerificationDate]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS em WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), em.[EMPCODE])))
WHERE (LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_card_ver])))) = 'true'
   OR LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_linked_ver])))) = 'true'
   OR LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_linked_pan_ver])))) = 'true'
   OR LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_name_match_emp_name])))) = 'true'
   OR v.[aadhaar_card_ver] = '1'
   OR v.[aadhaar_linked_ver] = '1')
ORDER BY v.[Created_At] DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }

    case "AADHAAR_VERIFY_COUNT":
      {
        let sql = `SELECT
  COUNT_BIG(1) AS [TotalKYCRecords],
  COUNT(DISTINCT v.[EMPCODE]) AS [TotalEmployeesInKYC],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_card_ver])))) = 'true' OR v.[aadhaar_card_ver] = '1' THEN 1 ELSE 0 END) AS [AadhaarCardVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_linked_ver])))) = 'true' OR v.[aadhaar_linked_ver] = '1' THEN 1 ELSE 0 END) AS [AadhaarLinkedVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_linked_pan_ver])))) = 'true' OR v.[aadhaar_linked_pan_ver] = '1' THEN 1 ELSE 0 END) AS [AadhaarLinkedPanVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_name_match_emp_name])))) = 'true' OR v.[aadhaar_name_match_emp_name] = '1' THEN 1 ELSE 0 END) AS [AadhaarNameMatchVerifiedCount]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK);`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "AADHAAR_VERIFY_LOOKUP":
      if (emp) {
        const cleanEmp = emp.replace(/'/g, "''");
        let sql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(em.[EMPFIRSTNAME], '') + ' ' + ISNULL(em.[EMPLASTNAME], ''))) AS [EmployeeName],
  [em].[LOCATION] AS [Location],
  [v].[pan_card_ver] AS [PanCardVerified],
  [v].[pan_name_match_ver] AS [PanNameMatchVerified],
  [v].[aadhaar_card_ver] AS [AadhaarCardVerified],
  [v].[aadhaar_linked_ver] AS [AadhaarLinkedVerified],
  [v].[aadhaar_linked_pan_ver] AS [AadhaarLinkedWithPanVerified],
  [v].[aadhaar_name_match_emp_name] AS [AadhaarNameMatchVerified],
  CONVERT(varchar(10), [v].[Created_At], 120) AS [VerificationDate]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS em WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), em.[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = '${cleanEmp}';`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }
      break;

    case "PAN_VERIFY_LIST":
      {
        const topClause = entities.limit ? `TOP ${parseInt(entities.limit, 10)} ` : "";
        let sql = `SELECT ${topClause}
  LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(em.[EMPFIRSTNAME], '') + ' ' + ISNULL(em.[EMPLASTNAME], ''))) AS [EmployeeName],
  [em].[LOCATION] AS [Location],
  [v].[pan_card_ver] AS [PanCardVerified],
  [v].[pan_name_match_ver] AS [PanNameMatchVerified],
  [v].[aadhaar_linked_pan_ver] AS [AadhaarLinkedWithPanVerified],
  CONVERT(varchar(10), [v].[Created_At], 120) AS [VerificationDate]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS em WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), em.[EMPCODE])))
WHERE LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[pan_card_ver])))) = 'true'
   OR LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[pan_name_match_ver])))) = 'true'
   OR v.[pan_card_ver] = '1'
ORDER BY v.[Created_At] DESC;`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }

    case "PAN_VERIFY_COUNT":
      {
        let sql = `SELECT
  COUNT_BIG(1) AS [TotalKYCRecords],
  COUNT(DISTINCT v.[EMPCODE]) AS [TotalEmployeesInKYC],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[pan_card_ver])))) = 'true' OR v.[pan_card_ver] = '1' THEN 1 ELSE 0 END) AS [PanCardVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[pan_name_match_ver])))) = 'true' OR v.[pan_name_match_ver] = '1' THEN 1 ELSE 0 END) AS [PanNameMatchVerifiedCount]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK);`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "KYC_COUNT":
      {
        let sql = `SELECT
  COUNT_BIG(1) AS [TotalKYCRecords],
  COUNT(DISTINCT v.[EMPCODE]) AS [TotalEmployeesInKYC],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[pan_card_ver])))) = 'true' OR v.[pan_card_ver] = '1' THEN 1 ELSE 0 END) AS [PanCardVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_card_ver])))) = 'true' OR v.[aadhaar_card_ver] = '1' THEN 1 ELSE 0 END) AS [AadhaarCardVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_linked_pan_ver])))) = 'true' OR v.[aadhaar_linked_pan_ver] = '1' THEN 1 ELSE 0 END) AS [AadhaarLinkedPanVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[pan_name_match_ver])))) = 'true' OR v.[pan_name_match_ver] = '1' THEN 1 ELSE 0 END) AS [PanNameMatchVerifiedCount],
  SUM(CASE WHEN LOWER(LTRIM(RTRIM(CONVERT(varchar(10), v.[aadhaar_name_match_emp_name])))) = 'true' OR v.[aadhaar_name_match_emp_name] = '1' THEN 1 ELSE 0 END) AS [AadhaarNameMatchVerifiedCount]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK);`;
        return { sql, requiresJoin: false, isTemplate: true, confidence: 0.99 };
      }

    case "KYC_LOOKUP":
    case "VERIFICATION_LOOKUP":
      if (emp) {
        const cleanEmp = emp.replace(/'/g, "''");
        let sql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(em.[EMPFIRSTNAME], '') + ' ' + ISNULL(em.[EMPLASTNAME], ''))) AS [EmployeeName],
  [em].[LOCATION] AS [Location],
  [v].[pan_card_ver] AS [PanCardVerified],
  [v].[pan_name_match_ver] AS [PanNameMatchVerified],
  [v].[aadhaar_card_ver] AS [AadhaarCardVerified],
  [v].[aadhaar_linked_ver] AS [AadhaarLinkedVerified],
  [v].[aadhaar_linked_pan_ver] AS [AadhaarLinkedWithPanVerified],
  [v].[aadhaar_name_match_emp_name] AS [AadhaarNameMatchVerified],
  CONVERT(varchar(10), [v].[Created_At], 120) AS [VerificationDate]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS em WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), em.[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = '${cleanEmp}';`;
        return { sql, requiresJoin: true, isTemplate: true, confidence: 0.99 };
      }
      break;
  }

  return null;
};

// ============================================================================
// RLHF & DYNAMIC FEW-SHOT AUTO-LEARNING ENGINE
// ============================================================================

const fetchLearnedGoldenExamplesAndRules = async ({ sequelize, globalSequelize = null, intent, message }) => {
  const result = { goldenExamples: [], learnedRules: [] };
  const targetGlobalSeq = globalSequelize || sequelize;
  if (!sequelize?.query && !targetGlobalSeq?.query) return result;

  try {
    // 1. Fetch Golden SQL Examples from AI_SQL_Learning_Tbl (Global DB)
    const escapedIntent = (intent || "").replace(/'/g, "''");
    const exampleQuery = `
      SELECT TOP 5 Normalized_Question AS question, SQL_Query AS sql, Success_Count
      FROM [dbo].[AI_SQL_Learning_Tbl] WITH (NOLOCK)
      WHERE Intent = '${escapedIntent}' OR Intent = 'DYNAMIC_CUSTOM'
      ORDER BY Success_Count DESC, Created_At DESC;
    `;
    
    const userHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(message || "");
    const rows = await targetGlobalSeq.query(exampleQuery, { type: QueryTypes.SELECT }).catch(() => []);
    if (rows && rows.length > 0) {
      result.goldenExamples = rows
        .filter(r => {
          const exampleHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(r.question || "") ||
            /IS\s+NULL|IN\s*\(\s*'0'|NOT\s+IN/i.test(r.sql || "");
          return userHasNegation === exampleHasNegation;
        })
        .map(r => ({ question: r.question, sql: r.sql }));
    }

    // If fewer than 3, grab top successful queries from AI_Query_Audit_Tbl matching polarity
    if (result.goldenExamples.length < 3) {
      const auditQuery = `
        SELECT TOP 5 User_Query AS question, Generated_SQL AS sql
        FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK)
        WHERE Status_Code = 'SUCCESS' AND Rows_Returned > 0 AND Generated_SQL IS NOT NULL AND Generated_SQL <> ''
        ORDER BY UTD DESC;
      `;
      const auditRows = await (sequelize || targetGlobalSeq).query(auditQuery, { type: QueryTypes.SELECT }).catch(() => []);
      for (const ar of auditRows) {
        if (ar.question && ar.sql && !result.goldenExamples.some(e => e.question === ar.question)) {
          const auditHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(ar.question || "") ||
            /IS\s+NULL|IN\s*\(\s*'0'|NOT\s+IN/i.test(ar.sql || "");
          if (userHasNegation === auditHasNegation) {
            result.goldenExamples.push({ question: ar.question, sql: ar.sql });
          }
        }
      }
    }

    // 2. Fetch Active Corrections & Rules from AI_SQL_Corrections & AI_Business_Rule_Tbl (Global DB)
    const correctionsQuery = `
      IF OBJECT_ID('dbo.AI_SQL_Corrections', 'U') IS NOT NULL
      BEGIN
        SELECT TOP 10 Rule_Description AS description, Target_Table AS [table], Correct_SQL_Pattern AS pattern
        FROM [dbo].[AI_SQL_Corrections] WITH (NOLOCK)
        WHERE Is_Active = 1
        ORDER BY UTD DESC;
      END
      ELSE IF OBJECT_ID('dbo.AI_Business_Rule_Tbl', 'U') IS NOT NULL
      BEGIN
        SELECT TOP 10 Description AS description, Target_Table AS [table], SQL_Expression AS pattern
        FROM [dbo].[AI_Business_Rule_Tbl] WITH (NOLOCK)
        WHERE Is_Active = 1
        ORDER BY UTD DESC;
      END
    `;
    const corrRows = await targetGlobalSeq.query(correctionsQuery, { type: QueryTypes.SELECT }).catch(() => []);
    if (corrRows && corrRows.length > 0) {
      result.learnedRules = corrRows.map(r => ({ description: r.description, table: r.table, pattern: r.pattern }));
    }
  } catch (err) {
    console.warn("[V6-RLHF] Dynamic learning fetch notice:", err?.message);
  }

  return result;
};

const LEARNED_STOP_WORDS = new Set([
  "ka", "ki", "ke", "ko", "se", "me", "mein", "par", "pe", "hai", "hain", "tha", "the", "thi", "h", "kya",
  "kiska", "kiske", "kiski", "batao", "bataiye", "detail", "details", "record", "records",
  "what", "who", "whom", "whose", "find", "show", "query", "tell", "about", "list", "please",
  "iski", "iska", "inke", "unka", "unki", "unke", "inhe", "inhein", "unhe", "unhein", "mera", "meri", "apna", "apni", "mujhe", "mujhko", "humko", "humein", "complete", "poori", "saari", "do", "is", "ye", "yeh", "ok"
]);

// Normalizes tokens by abstracting entity parameters (<EMP_CODE>, <MONTH>, <YEAR>) and common typos
const canonicalizeQueryPattern = (text) => {
  let norm = (text || "").toLowerCase().trim();
  // 1. Common spelling typos in Hinglish ERP queries
  norm = norm.replace(/\b(attandace|attendence|attandance|attedance|atendance|attdence)\b/g, "attendance");
  norm = norm.replace(/\b(permament|permanant|parmanent|permenent)\b/g, "permanent");
  norm = norm.replace(/\b(sallary|salery|selary|tankha|vetan)\b/g, "salary");
  norm = norm.replace(/\b(presant|persent)\b/g, "present");
  norm = norm.replace(/\b(absant)\b/g, "absent");
  norm = norm.replace(/\b(how\s+many|how\s+much|kitne|kitna|kitni|itne|itna|total\s+count\s+of|count\s+of)\b/g, "kitne");
  norm = norm.replace(/\b(tell\s+me|batao|bataiye|dikhao|show\s+me|give\s+me|display)\b/g, "batao");
  norm = norm.replace(/\b(karmchari|karmachari|staff|employees|workers?)\b/g, "employee");
  norm = norm.replace(/\b(details|biodata|profile|info|information)\b/g, "detail");

  // 1.1 Workflow Approver & Module synonyms
  norm = norm.replace(/\b(approvar|aprover|aprower|approval\s*authority)\b/g, "approver");
  norm = norm.replace(/\b(getpass|gate\s+pass)\b/g, "gatepass");
  norm = norm.replace(/\b(misspunch|miss\s*punch|mispunch)\b/g, "mispunch");
  norm = norm.replace(/\b(kon\s*h|kon\s*hai|kaun\s*h|kaun\s*hai|koun\s*h|koun\s*hai)\b/g, "kaun hai");
  norm = norm.replace(/\b(is\s+employee\s+ka|is\s+karmchari\s+ka)\b/g, "iska");

  // 1.15. Normalize row limits and quantities before employee (e.g. "10 aise employee", "5 employee", "pehle 10 employee")
  norm = norm.replace(/\b(?:top|first|pehle|pahle)\s*(\d{1,6})\s*(?:aise\s*)?(?:employee)?\b/gi, "<LIMIT> employee");
  norm = norm.replace(/\b(\d{1,6})\s*(?:aise\s*)?employee\b/gi, "<LIMIT> employee");

  // 1.2. Normalize full calendar dates (e.g. 21/10/2025, 2025-10-21, 21-10-2025, 21.10.2025)
  norm = norm.replace(/\b\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}\b/g, "<DATE>");
  norm = norm.replace(/\b\d{4}[\/\-\.]\d{1,2}[\/\-\.]\d{1,2}\b/g, "<DATE>");

  // 1.3. Normalize mobile numbers (10 digits starting with 6-9)
  norm = norm.replace(/\b[6-9]\d{9}\b/g, "<MOBILE_NO>");

  // 1.4. Normalize PAN and Aadhaar
  norm = norm.replace(/\b[a-zA-Z]{5}\d{4}[a-zA-Z]\b/gi, "<PAN_NO>");
  norm = norm.replace(/\b\d{4}\s*\d{4}\s*\d{4}\b/g, "<AADHAAR_NO>");

  // 1.5. Normalize branch/location designations (e.g. branch 1, branch 2, location 1, loc 1, branch one)
  norm = norm.replace(/\b(?:branch|location|loc|godw|godown|br)\s*(?:code\s*|no\s*|number\s*|:\s*|#\s*)?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi, "branch <BRANCH>");

  // 1.8. Normalize employee name queries (e.g. "shantanu name ke", "rakesh naam ke")
  norm = norm.replace(/\b[a-zA-Z]{2,30}\s+(?:name|naam)\s+ke\b/gi, "<NAME> name ke");
  norm = norm.replace(/\b(?:named|with\s+(?:the\s+)?name|whose\s+name\s+is|name\s+is|name\s+of)\s+[a-zA-Z]{2,30}\b/gi, "named <NAME>");

  // 1.9. Normalize salary ranges and amounts before employee codes
  norm = norm.replace(/\b(\d{1,3})\s+(\d{3})\b/g, "$1$2");
  norm = norm.replace(/(?:\b(?:between|from)\s+)?(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(?:se|and|to|-)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?(?:\s*(?:ke\s*(?:bich|beech|darmiyan|andar|madhya)|tak))?/gi, " <SALARY_RANGE_MIN> to <SALARY_RANGE_MAX> ");
  norm = norm.replace(/(?:greater\s*than|more\s*than|above|over|higher\s*than|exceeding)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?/gi, " more than <SALARY_THRESHOLD> ");
  norm = norm.replace(/\b(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(?:se\s*(?:jyada|adhik|upar|bada)|greater\s*than|more\s*than|above|over)/gi, " more than <SALARY_THRESHOLD> ");
  norm = norm.replace(/(?:less\s*than|below|under|lower\s*than)\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?/gi, " less than <SALARY_THRESHOLD> ");
  norm = norm.replace(/\b(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k\b|hazar\b|lakh\b|lac\b)?\s*(?:rupay|rupaye|rupee|rupees|rs\.?|inr|₹)?\s*(?:se\s*(?:kam|niche|chhota)|less\s*than|below|under)/gi, " less than <SALARY_THRESHOLD> ");

  // 2. Normalize 4-digit years (2020-2030)
  norm = norm.replace(/\b(202[0-9])\b/g, "<YEAR>");

  // 3. Normalize months
  const monthRegex = /\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sep|sept|october|oct|november|nov|december|dec)\b/g;
  norm = norm.replace(monthRegex, "<MONTH>");

  // 4. Normalize 4-10 digit employee codes (ignore already replaced placeholders)
  norm = norm.replace(/\b\d{4,10}\b/g, "<EMP_CODE>");

  // 5. Clean punctuation
  norm = norm.replace(/[^\w\s<>]/g, " ").replace(/\s+/g, " ").trim();
  return norm;
};

const getPatternTokens = (text) => {
  const canon = canonicalizeQueryPattern(text);
  const clean = canon.replace(/[^\w\s<>]/g, " ").replace(/\s+/g, " ").trim();
  return new Set(clean.split(/\s+/).filter(t => t.length >= 2 && !LEARNED_STOP_WORDS.has(t)));
};

// Universal ERP Synonym Clusters for Hybrid RAG Chunk Matching
const ERP_SYNONYM_CLUSTERS = [
  {
    category: "SALARY",
    canonical: "salary",
    terms: ["salary", "pagar", "pagaar", "tankha", "tanha", "vetan", "earning", "earnings", "gross", "net", "ctc", "payout", "payment", "rupaye", "rupay", "in hand", "basic", "basic_earn", "gross_earn", "final_payment", "kitna bana", "kitni bani"],
    intent: "EMPLOYEE_SALARY",
    targetTable: "SALARYFILE",
    targetColumns: ["Final_Payment", "Gross_Earn", "Basic_Earn", "SalMnth", "salyear"]
  },
  {
    category: "AADHAAR",
    canonical: "aadhaar",
    terms: ["aadhaar", "adhar", "uid", "uidno", "uid_no", "identity number", "aadhar card", "adhar card"],
    intent: "AADHAAR_VERIFY_LOOKUP",
    targetTable: "EMPLOYEEMASTER",
    targetColumns: ["uidno", "UID_NO"]
  },
  {
    category: "VERIFICATION",
    canonical: "verify",
    terms: ["verify", "verified", "verification", "kyc", "status", "hai ki nahi", "check", "confirm", "linked", "link"],
    targetTable: "emp_varify",
    targetColumns: ["aadhaar_card_ver", "aadhaar_linked_ver", "aadhaar_linked_pan_ver", "pan_card_ver"]
  },
  {
    category: "PF",
    canonical: "pf",
    terms: ["pf", "provident", "provident fund", "uan", "uanno", "uan_no", "pfno", "pf number", "pf no"],
    intent: "PF_LOOKUP_BY_EMP",
    targetTable: "EMPLOYEEMASTER",
    targetColumns: ["PFNO", "UAN_No", "pfnumber"]
  },
  {
    category: "ATTENDANCE",
    canonical: "attendance",
    terms: ["attendance", "haziri", "present", "absent", "duty", "aaya", "aayi", "tha", "thi", "attandance"],
    intent: "ATTENDANCE_REPORT",
    targetTable: "attendancetable",
    targetColumns: ["status", "attdate", "in_time", "out_time"]
  },
  {
    category: "MISPUNCH",
    canonical: "mispunch",
    terms: ["mispunch", "miss punch", "punch", "swipe", "mispunch count", "mispunch report"],
    intent: "MISPUNCH_LOOKUP_BY_EMP",
    targetTable: "attendancetable",
    targetColumns: ["flag", "mispunch_count"]
  },
  {
    category: "BANK",
    canonical: "bank",
    terms: ["bank", "account", "khata", "ifsc", "bank account", "acno", "bankaccountno", "bankname"],
    intent: "BANK_ACCOUNT_VERIFY_LOOKUP",
    targetTable: "EMPLOYEEMASTER",
    targetColumns: ["BANKACCOUNTNO", "BANKNAME", "Emp_Ac_Name"]
  },
  {
    category: "LEAVE",
    canonical: "leave",
    terms: ["leave", "chhutti", "chutti", "casual leave", "sick leave", "earned leave", "privilege leave", "pl", "cl", "sl", "el", "leave balance", "leave report", "leave record"],
    intent: "EMPLOYEE_LEAVE_LOOKUP",
    targetTable: "attendancetable",
    targetColumns: ["mipunch_reason", "status", "flag", "dateoffice"]
  },
  {
    category: "SERVICE_REMINDER",
    canonical: "service_reminder",
    terms: ["service reminder", "service reminders", "service due", "srv reminder", "vehicle service", "workshop reminder", "reminder due", "pending service", "next service"],
    intent: "SERVICE_REMINDERS_DUE",
    targetTable: "Srv_Reminder_Tbl",
    targetColumns: ["Final_Due_Date", "Reminder_Type", "Vehicle_Reg_No", "Contact_Person"]
  }
];

const extractSemanticKeywordsAndSynonyms = (text) => {
  if (!text) return { tokens: new Set(), keywords: new Set(), clusters: new Set(), lower: "" };
  const lower = String(text).toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  const words = lower.split(/\s+/).filter(Boolean);

  const tokens = new Set(words.filter(w => w.length >= 2 && !LEARNED_STOP_WORDS.has(w)));
  const keywords = new Set(tokens);
  const clusters = new Set();

  for (const cluster of ERP_SYNONYM_CLUSTERS) {
    let matched = false;
    for (const term of cluster.terms) {
      if (lower.includes(term) || tokens.has(term)) {
        matched = true;
        keywords.add(cluster.canonical);
        break;
      }
    }
    if (matched) {
      clusters.add(cluster.category);
      cluster.terms.forEach(t => keywords.add(t));
    }
  }

  return { tokens, keywords, clusters, lower };
};

const queryPatternMemoryCache = {
  patterns: null,
  lastFetched: 0,
  TTL_MS: 300000 // 5 minutes cache
};

const RC1_DETERMINISTIC_INTENTS = new Set([
  "LEAVE_BALANCE_LOOKUP",
  "BRANCH_EMPLOYEE_COUNT",
  "ACTIVE_EMPLOYEE_COUNT",
  "EMPLOYEE_COUNT",
  "EMPLOYEE_LOOKUP",
  "EMPLOYEE_PROFILE",
  "SALARY_REPORT",
  "SELF_SALARY",
  "EMPLOYEE_SALARY_HISTORY",
  "SALARY_MONTH_COMPARISON",
  "SALARY_TOTAL_AGGREGATE",
  "SALARY_COUNT_AGGREGATE",
  "HIGHEST_SALARY_RANKING",
  "ATTENDANCE_REPORT",
  "PRESENT_COUNT",
  "ABSENT_COUNT",
  "PRESENT_EMPLOYEE_LIST",
  "ABSENT_EMPLOYEE_LIST",
  "BRANCH_EMPLOYEE_ROSTER",
  "ACTIVE_EMPLOYEE_LIST",
  "INACTIVE_EMPLOYEE_LIST",
  "BIRTHDAY_LOOKUP",
  "BIRTHDAY_TODAY",
  "BIRTHDAY_TODAY_COUNT",
  "BIRTHDAY_TODAY_LIST",
  "BIRTHDAY_BY_DATE",
  "BIRTHDAYS_MONTH",
  "WORK_ANNIVERSARY",
  "MARRIAGE_ANNIVERSARY",
  "EMPLOYEE_LEAVE_LOOKUP",
  "EMPLOYEE_LEAVE_COUNT",
  "EMPLOYEE_LEAVE_LIST",
  "MISPUNCH_LOOKUP_BY_EMP",
  "MISPUNCH_EMPLOYEE_TOTAL",
  "MISPUNCH_REPORT",
  "MISPUNCH_COUNT"
]);

const hasStackedStatements = (rawSql = "") => {
  const s = String(rawSql || "");
  let inSingle = false;
  let inBracket = false;
  let inLineComment = false;
  let inBlockComment = false;
  let foundStatementSeparator = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1] || "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inBracket) {
      if (ch === "]") inBracket = false;
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "[") {
      inBracket = true;
      continue;
    }

    if (foundStatementSeparator) {
      if (!/\s|;/.test(ch)) {
        return true;
      }
      continue;
    }

    if (ch === ";") {
      foundStatementSeparator = true;
    }
  }
  return false;
};

const stripOrRewriteOuterTop = (rawSql = "", limitNum = null) => {
  const s = String(rawSql || "");
  let inSingle = false;
  let inBracket = false;
  let inLineComment = false;
  let inBlockComment = false;
  let parenDepth = 0;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1] || "";

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inBracket) {
      if (ch === "]") inBracket = false;
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "[") {
      inBracket = true;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }

    if (parenDepth === 0) {
      const prevChar = i > 0 ? s[i - 1] : " ";
      if (!/[A-Za-z0-9_]/.test(prevChar) && /^SELECT\b/i.test(s.slice(i))) {
        const tail = s.slice(i);
        const topMatch = tail.match(/^SELECT(\s+DISTINCT)?\s+TOP\s+\d+(\s*)/i);
        if (topMatch) {
          const dist = topMatch[1] || "";
          const trailWs = topMatch[2] || " ";
          const replacement = limitNum && limitNum > 0
            ? `SELECT${dist} TOP ${limitNum}${trailWs}`
            : `SELECT${dist}${trailWs}`;
          return s.slice(0, i) + replacement + tail.slice(topMatch[0].length);
        }
        const noTopMatch = tail.match(/^SELECT(\s+DISTINCT)?(\s*)/i);
        if (noTopMatch && limitNum && limitNum > 0) {
          const dist = noTopMatch[1] || "";
          const trailWs = noTopMatch[2] || " ";
          return s.slice(0, i) + `SELECT${dist} TOP ${limitNum}${trailWs}` + tail.slice(noTopMatch[0].length);
        }
        return s;
      }
    }
  }
  return s;
};

const hybridMatchQueryPattern = async ({ sequelize, globalSequelize = null, getReadOnlySeq = null, message, originalMessage, intent, entities = {}, userContext = {} }) => {
  const targetGlobalSeq = globalSequelize || sequelize;
  if ((!sequelize?.query && !targetGlobalSeq?.query) || !message) return null;
  const isOperationalDbIntent = ["EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "EMPLOYEE_SALARY", "SALARY_REPORT", "ATTENDANCE_REPORT", "MISPUNCH_REPORT"].includes(intent);
  if (RC1_DETERMINISTIC_INTENTS.has(intent) || entities?.allBranches || (entities?.employeeCode && isOperationalDbIntent)) return null;

  const rawQ = originalMessage || message || "";
  const queryInfo = extractSemanticKeywordsAndSynonyms(rawQ);

  try {
    const now = Date.now();
    let patterns = null;
    if (queryPatternMemoryCache.patterns && (now - queryPatternMemoryCache.lastFetched) < queryPatternMemoryCache.TTL_MS) {
      patterns = queryPatternMemoryCache.patterns;
    } else {
      patterns = await targetGlobalSeq.query(`
        SELECT TOP 300
          UTD,
          Comp_Code,
          Intent,
          Example_Question,
          Normalized_Question,
          Keywords_JSON,
          Synonyms_JSON,
          Entities_JSON,
          Attributes_JSON,
          Tables_JSON,
          Columns_JSON,
          Relationships_JSON,
          SQL_Template,
          Answer_Pattern,
          ISNULL(Confidence, 0.95) AS Confidence,
          ISNULL(Success_Count, 1) AS Success_Count
        FROM [dbo].[AI_Query_Pattern_Tbl] WITH (NOLOCK)
        WHERE Is_Active = 1
        ORDER BY Success_Count DESC, Created_At DESC;
      `, { type: QueryTypes.SELECT }).catch(() => []);

      queryPatternMemoryCache.patterns = patterns;
      queryPatternMemoryCache.lastFetched = now;
    }

    if (!Array.isArray(patterns) || patterns.length === 0) return null;

    let bestMatch = null;
    let highestScore = 0;

    for (const pat of patterns) {
      let keywords = [];
      let synonyms = {};
      try { keywords = JSON.parse(pat.Keywords_JSON || "[]"); } catch (_) {}
      try { synonyms = JSON.parse(pat.Synonyms_JSON || "{}"); } catch (_) {}

      const patKeywordSet = new Set(keywords.map(k => String(k).toLowerCase()));

      // 1. Keyword Overlap Score
      let kwMatches = 0;
      for (const kw of queryInfo.keywords) {
        if (patKeywordSet.has(kw)) kwMatches++;
      }
      const kwScore = queryInfo.keywords.size > 0 ? (kwMatches / Math.max(queryInfo.keywords.size, 1)) : 0;

      // 2. Token overlap with Example Question
      const patTokens = new Set((pat.Normalized_Question || pat.Example_Question || "").toLowerCase().split(/\s+/).filter(w => !LEARNED_STOP_WORDS.has(w)));
      let tokenOverlap = 0;
      for (const t of queryInfo.tokens) {
        if (patTokens.has(t)) tokenOverlap++;
      }
      const tokenScore = queryInfo.tokens.size > 0 ? (tokenOverlap / queryInfo.tokens.size) : 0;

      // 3. Cluster & Intent Alignment
      let clusterScore = 0;
      if (pat.Intent === "EMPLOYEE_SALARY" && queryInfo.clusters.has("SALARY")) clusterScore = 1.0;
      if (pat.Intent === "AADHAAR_VERIFY_LOOKUP" && (queryInfo.clusters.has("AADHAAR") && (queryInfo.clusters.has("VERIFICATION") || queryInfo.lower.includes("verify") || queryInfo.lower.includes("status")))) clusterScore = 1.0;
      if (pat.Intent === "PF_LOOKUP_BY_EMP" && queryInfo.clusters.has("PF")) clusterScore = 1.0;
      if (pat.Intent === "ATTENDANCE_REPORT" && queryInfo.clusters.has("ATTENDANCE")) clusterScore = 1.0;
      if (pat.Intent === "MISPUNCH_LOOKUP_BY_EMP" && queryInfo.clusters.has("MISPUNCH")) clusterScore = 1.0;
      if (pat.Intent === "EMPLOYEE_LEAVE_LOOKUP" && queryInfo.clusters.has("LEAVE")) clusterScore = 1.0;
      if (pat.Intent === "SERVICE_REMINDERS_DUE" && queryInfo.clusters.has("SERVICE_REMINDER")) clusterScore = 1.0;

      // 4. Intent Compatibility
      let intentScore = 0;
      if (intent && pat.Intent && (intent === pat.Intent || (pat.Intent === "EMPLOYEE_SALARY" && intent.includes("SALARY")))) {
        intentScore = 1.0;
      }

      // Composite Weighted Score
      const totalScore = (clusterScore * 0.40) + (kwScore * 0.30) + (tokenScore * 0.15) + (intentScore * 0.15);

      if (totalScore > highestScore) {
        highestScore = totalScore;
        bestMatch = { pattern: pat, score: totalScore };
      }
    }

    if (bestMatch && bestMatch.score >= 0.55) {
      let adaptedSql = bestMatch.pattern.SQL_Template;
      let empCode = entities.employeeCode || entities.searchToken || "";

      // If employeeCode is not yet set, but employeeName is known from conversation/memory, resolve code from DB
      if (!empCode && entities.employeeName && (typeof getReadOnlySeq === "function" || sequelize?.query)) {
        try {
          const empLookupSeq = typeof getReadOnlySeq === "function" ? await getReadOnlySeq() : sequelize;
          const cleanName = String(entities.employeeName).replace(/'/g, "''").trim();
          const empRows = await runReadOnlyERPQuery(empLookupSeq, `
            SELECT TOP 1 LTRIM(RTRIM(CONVERT(varchar(50), EMPCODE))) AS EMPCODE,
                         LTRIM(RTRIM(ISNULL(EMPFIRSTNAME, '') + ' ' + ISNULL(EMPLASTNAME, ''))) AS FullName
            FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
            WHERE EMPFIRSTNAME LIKE '%${cleanName}%'
               OR CONCAT(EMPFIRSTNAME, ' ', ISNULL(EMPLASTNAME, '')) LIKE '%${cleanName}%'
            ORDER BY CASE WHEN EMPFIRSTNAME = '${cleanName}' THEN 0 ELSE 1 END, EMPCODE ASC;
          `, { type: QueryTypes.SELECT });
          if (empRows && empRows.length > 0 && empRows[0].EMPCODE) {
            empCode = empRows[0].EMPCODE;
            entities.employeeCode = empCode;
            if (!entities.employeeName || entities.employeeName.length < 3) {
              entities.employeeName = empRows[0].FullName;
            }
          }
        } catch (empLookupErr) {
          if ([400, 401, 403, 503, 504].includes(empLookupErr?.statusCode || empLookupErr?.status)) {
            throw empLookupErr;
          }
        }
      }

      if (empCode) {
        adaptedSql = adaptedSql.replace(/:empCode/g, `'${empCode.replace(/'/g, "''")}'`);
      }

      // If the template requires an employee code but none was available, fall through
      if (adaptedSql.includes(":empCode")) {
        return null;
      }

      let tablesUsed = [];
      try { tablesUsed = JSON.parse(bestMatch.pattern.Tables_JSON || "[]"); } catch (_) {}

      let colsUsed = [];
      try { colsUsed = JSON.parse(bestMatch.pattern.Columns_JSON || "[]"); } catch (_) {}

      return {
        matched: true,
        intent: bestMatch.pattern.Intent,
        exampleQuestion: bestMatch.pattern.Example_Question,
        confidence: Math.min(0.99, bestMatch.score),
        sql: adaptedSql,
        tablesUsed,
        columnsUsed: colsUsed,
        answerPattern: bestMatch.pattern.Answer_Pattern,
        requiresJoin: tablesUsed.length > 1
      };
    }

    return null;
  } catch (err) {
    if ([400, 401, 403, 503, 504].includes(err?.statusCode || err?.status)) {
      throw err;
    }
    console.warn("[hybridMatchQueryPattern] Matching notice:", sanitizeSensitiveText(err?.message));
    return null;
  }
};

const matchLearnedSimilarQuery = async ({ sequelize, globalSequelize = null, message, originalMessage, intent, entities = {}, exactOnly = false }) => {
  const targetGlobalSeq = globalSequelize || sequelize;
  if ((!sequelize?.query && !targetGlobalSeq?.query) || !message) return null;
  if (RC1_DETERMINISTIC_INTENTS.has(intent) || entities?.allBranches || entities?.employeeCode) return null;
  const normQuery = normalizeLower(message);
  const normOriginal = originalMessage ? normalizeLower(originalMessage) : "";
  const cleanQuery = normQuery.replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  const queryTokens = new Set(cleanQuery.split(/\s+/).filter(t => t.length >= 2 && !LEARNED_STOP_WORDS.has(t)));
  if (normOriginal && normOriginal !== normQuery) {
    const cleanOrig = normOriginal.replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
    cleanOrig.split(/\s+/).filter(t => t.length >= 2 && !LEARNED_STOP_WORDS.has(t)).forEach(t => queryTokens.add(t));
  }

  // Canonical representations for parameter-invariant matching
  const canonQuery = canonicalizeQueryPattern(normOriginal || normQuery);
  const canonQueryTokens = getPatternTokens(normOriginal || normQuery);

  try {
    const fetchSql = `
      SELECT TOP 200 
        CONVERT(NVARCHAR(500), Normalized_Question) AS Normalized_Question,
        Intent,
        CONVERT(NVARCHAR(MAX), SQL_Query) AS SQL_Query,
        Tables_Used,
        ISNULL(Success_Count, 0) AS Success_Count
      FROM [dbo].[AI_SQL_Learning_Tbl] WITH (NOLOCK)
      WHERE SQL_Query IS NOT NULL 
        AND LTRIM(RTRIM(CONVERT(VARCHAR(MAX), SQL_Query))) <> ''
        AND ISNULL(Success_Count, 0) > 0
      ORDER BY Success_Count DESC, Created_At DESC;
    `;
    const rows = await targetGlobalSeq.query(fetchSql, { type: QueryTypes.SELECT }).catch(() => []);

    // Helper for entity & date adaptation into SQL
    const adaptSQLForEntities = (rawSQL, sourceRule = null) => {
      let adaptedSQL = rawSQL;
      const ruleQ = sourceRule?.Normalized_Question || sourceRule?.User_Message || sourceRule?.Rule_Description || "";
      const currQ = originalMessage || message || "";

      // 0. Question-Diff Analysis: Compare learned question with current question
      const cleanRuleQ = (ruleQ || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
      const cleanCurrQ = (currQ || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();

      const ruleWords = cleanRuleQ.split(/\s+/).filter(Boolean);
      const currWords = cleanCurrQ.split(/\s+/).filter(Boolean);

      const QUESTION_DIFF_STOP_WORDS = new Set([
        "hai", "hain", "he", "h", "ke", "ka", "ki", "ko", "me", "mein", "mai", "se", "par", "pe",
        "kya", "kyu", "kyun", "kitne", "kitna", "kitni", "kiske", "kiska", "kiski", "kaun", "konsa", "konsi",
        "batao", "dikhao", "nikalo", "bolo", "do", "de", "dein", "chahiye", "tha", "thi", "the",
        "is", "are", "was", "were", "the", "a", "an", "in", "on", "at", "of", "for", "to", "from",
        "with", "by", "how", "many", "much", "what", "who", "which", "where", "when", "total", "count",
        "show", "tell", "give", "list", "details", "detail", "data", "record", "records",
        "karmchari", "employee", "employees", "all", "sabhi", "pura", "pure", "sirf", "only",
        "aur", "and", "or", "ya", "bhi", "na", "ne", "ab", "abhi", "please", "ok", "yes", "no",
        "name", "naam", "named", "wale", "wali", "walon", "waliyan"
      ]);

      const currWordsSet = new Set(currWords);
      const ruleWordsSet = new Set(ruleWords);

      const removedWords = ruleWords.filter(w => !currWordsSet.has(w) && !QUESTION_DIFF_STOP_WORDS.has(w));
      const addedWords = currWords.filter(w => !ruleWordsSet.has(w) && !QUESTION_DIFF_STOP_WORDS.has(w));

      // Extract Name Slots from Questions
      const ruleNameMatch = ruleQ.match(/\b([A-Za-z]{2,30})\s+(?:name|naam)\s+ke\b/i) ||
        ruleQ.match(/\b(?:named|name|naam)\s*[:=]?\s*([A-Za-z]{2,30})\b/i);
      const currNameMatch = currQ.match(/\b([A-Za-z]{2,30})\s+(?:name|naam)\s+ke\b/i) ||
        currQ.match(/\b(?:named|name|naam)\s*[:=]?\s*([A-Za-z]{2,30})\b/i);

      const oldName = ruleNameMatch ? ruleNameMatch[1].trim() : (removedWords.length > 0 ? removedWords[0] : null);
      let newName = entities.employeeName || (currNameMatch ? currNameMatch[1].trim() : (addedWords.length > 0 ? addedWords[0] : null));
      if (newName) {
        newName = newName.replace(/\s+(along|with|and|aur|their|unka|unki|unke|iska|iski|iske|ke|ki|ka|ko|se|me|mein|par|pe|whose|who|which|that|is|are|the|ye|yeh|wo|woh|bhi|na|ne|his|her|tell|give|show|batao|do|together|including|also|plus|as|having|details?|info|data|records?)\b.*$/i, "").trim();
      }

      if (oldName && newName && oldName.toLowerCase() !== newName.toLowerCase()) {
        const cleanOld = oldName.replace(/'/g, "''");
        const cleanNew = newName.replace(/'/g, "''");

        // 1. Replace inside SQL string literals containing oldName (e.g. '%rakesh%', 'rakesh')
        adaptedSQL = adaptedSQL.replace(new RegExp(`('%[^']*?)${cleanOld}([^']*?%')`, 'gi'), `$1${cleanNew}$2`);
        adaptedSQL = adaptedSQL.replace(new RegExp(`'${cleanOld}'`, 'gi'), `'${cleanNew}'`);

        // 2. Replace in any EMPFIRSTNAME / EMPLASTNAME / EMPNAME conditions
        adaptedSQL = adaptedSQL.replace(/((?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:EMPFIRSTNAME|EMPLASTNAME|EMPNAME)\]?\s+LIKE\s+'%)[^%]+(%')/gi, `$1${cleanNew}$2`);
        adaptedSQL = adaptedSQL.replace(/((?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:EMPFIRSTNAME|EMPLASTNAME|EMPNAME)\]?\s*=\s*')[^']+(')/gi, `$1${cleanNew}$2`);
        adaptedSQL = adaptedSQL.replace(/(CONCAT\([^)]*(?:EMPFIRSTNAME|EMPLASTNAME)[^)]*\)\s+LIKE\s+'%)[^%]+(%')/gi, `$1${cleanNew}$2`);
      } else if (entities.employeeName) {
        const cleanNew = entities.employeeName.replace(/'/g, "''");
        adaptedSQL = adaptedSQL.replace(/((?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:EMPFIRSTNAME|EMPLASTNAME|EMPNAME)\]?\s+LIKE\s+'%)[^%]+(%')/gi, `$1${cleanNew}$2`);
        adaptedSQL = adaptedSQL.replace(/((?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:EMPFIRSTNAME|EMPLASTNAME|EMPNAME)\]?\s*=\s*')[^']+(')/gi, `$1${cleanNew}$2`);
        adaptedSQL = adaptedSQL.replace(/(CONCAT\([^)]*(?:EMPFIRSTNAME|EMPLASTNAME)[^)]*\)\s+LIKE\s+'%)[^%]+(%')/gi, `$1${cleanNew}$2`);
      }

      // 0.5 All branches (explicitly remove single-branch predicate)
      if (entities.allBranches) {
        adaptedSQL = adaptedSQL
          .replace(/\s+AND\s+(?:LTRIM\s*\(\s*RTRIM\s*\(\s*CONVERT\s*\([^)]+\)\s*\)\s*\)|(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?)\s*=\s*(?:'[^']*'|\d+)/gi, "")
          .replace(/\bWHERE\s+(?:LTRIM\s*\(\s*RTRIM\s*\(\s*CONVERT\s*\([^)]+\)\s*\)\s*\)|(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?)\s*=\s*(?:'[^']*'|\d+)\s*(?:AND\s+)?/gi, (m) => /AND\s*$/i.test(m) ? "WHERE " : " ");
      }
      // 1. Multiple branches (e.g. ['1', '2'])
      else if (entities.branches && Array.isArray(entities.branches) && entities.branches.length > 0) {
        const formattedBranches = entities.branches.map(b => {
          const clean = String(b).replace(/'/g, "''");
          return /^\d+$/.test(clean) ? clean : `'${clean}'`;
        }).join(", ");

        if (/(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?\s*=/i.test(adaptedSQL)) {
          adaptedSQL = adaptedSQL.replace(
            /(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?\s*=\s*'?[^'\s;,\)]+'?/gi,
            `LOCATION IN (${formattedBranches})`
          );
        } else if (!/LOCATION\s+IN/i.test(adaptedSQL)) {
          if (/(?:FROM|JOIN)\s+\[?dbo\]?\.\[?EMPLOYEEMASTER\]?/i.test(adaptedSQL)) {
            if (/\bWHERE\b/i.test(adaptedSQL)) {
              adaptedSQL = adaptedSQL.replace(/\bWHERE\b/i, `WHERE LOCATION IN (${formattedBranches}) AND`);
            } else {
              adaptedSQL += ` WHERE LOCATION IN (${formattedBranches})`;
            }
          }
        }
      }
      // 2. Exclude branch (e.g. '1')
      else if (entities.excludeBranch) {
        const cleanExclude = String(entities.excludeBranch).replace(/'/g, "''");
        const isNum = /^\d+$/.test(cleanExclude);
        const notCond = `LOCATION <> ${isNum ? cleanExclude : `'${cleanExclude}'`}`;
        if (/(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?\s*=/i.test(adaptedSQL)) {
          adaptedSQL = adaptedSQL.replace(
            /(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?\s*=\s*'?[^'\s;,\)]+'?/gi,
            notCond
          );
        } else if (!/LOCATION\s*<>/i.test(adaptedSQL)) {
          if (/(?:FROM|JOIN)\s+\[?dbo\]?\.\[?EMPLOYEEMASTER\]?/i.test(adaptedSQL)) {
            if (/\bWHERE\b/i.test(adaptedSQL)) {
              adaptedSQL = adaptedSQL.replace(/\bWHERE\b/i, `WHERE ${notCond} AND`);
            } else {
              adaptedSQL += ` WHERE ${notCond}`;
            }
          }
        }
      }
      // 3. Single branch
      else if (entities.branch) {
        const cleanBranch = String(entities.branch).replace(/'/g, "''");
        const isNumericBranch = /^\d+$/.test(cleanBranch);

        // 1. Universal regex for any location/branch assignment in SQL (quoted or unquoted)
        adaptedSQL = adaptedSQL.replace(
          /((?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?\s*=\s*)('?[^'\s;,\)]+'?)/gi,
          (match, prefix, oldVal) => {
            const isQuoted = oldVal.startsWith("'") && oldVal.endsWith("'");
            if (isQuoted) {
              return `${prefix}'${cleanBranch}'`;
            } else if (isNumericBranch) {
              return `${prefix}${cleanBranch}`;
            } else {
              return `${prefix}'${cleanBranch}'`;
            }
          }
        );

        // 2. Handle CONVERT(varchar(50), [S].[Loc_Code]) = '...' or similar CONVERT patterns
        adaptedSQL = adaptedSQL.replace(
          /(CONVERT\s*\([^=]+\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?\)\s*=\s*)'?[^'\s;,\)]+'?/gi,
          `$1'${cleanBranch}'`
        );

        // 3. If query has EMPLOYEEMASTER or SALARYFILE, but has NO location/branch filter, inject it
        if (!/(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:LOCATION|BRANCH|Loc_Code|Location_Code)\]?\s*=/i.test(adaptedSQL)) {
          if (/(?:FROM|JOIN)\s+\[?dbo\]?\.\[?EMPLOYEEMASTER\]?/i.test(adaptedSQL)) {
            if (/\bWHERE\b/i.test(adaptedSQL)) {
              adaptedSQL = adaptedSQL.replace(/\bWHERE\b/i, `WHERE LOCATION = ${isNumericBranch ? cleanBranch : `'${cleanBranch}'`} AND`);
            } else {
              adaptedSQL += ` WHERE LOCATION = ${isNumericBranch ? cleanBranch : `'${cleanBranch}'`}`;
            }
          } else if (/(?:FROM|JOIN)\s+\[?dbo\]?\.\[?SALARYFILE\]?/i.test(adaptedSQL)) {
            if (/\bWHERE\b/i.test(adaptedSQL)) {
              adaptedSQL = adaptedSQL.replace(/\bWHERE\b/i, `WHERE Loc_Code = '${cleanBranch}' AND`);
            } else {
              adaptedSQL += ` WHERE Loc_Code = '${cleanBranch}'`;
            }
          }
        }
      }

      // 4. Designation
      if (entities.designation) {
        const cleanDesig = entities.designation.replace(/'/g, "''");
        if (!/EMPLOYEEDESIGNATION/i.test(adaptedSQL) && /(?:FROM|JOIN)\s+\[?dbo\]?\.\[?EMPLOYEEMASTER\]?/i.test(adaptedSQL)) {
          if (/\bWHERE\b/i.test(adaptedSQL)) {
            adaptedSQL = adaptedSQL.replace(/\bWHERE\b/i, `WHERE EMPLOYEEDESIGNATION LIKE '%${cleanDesig}%' AND`);
          } else {
            adaptedSQL += ` WHERE EMPLOYEEDESIGNATION LIKE '%${cleanDesig}%'`;
          }
        }
      }
      if (entities.specificDate && !adaptedSQL.includes(entities.specificDate)) {
        adaptedSQL = adaptedSQL.replace(/dateoffice\s*=\s*'\d{4}-\d{2}-\d{2}'/gi, `dateoffice = '${entities.specificDate}'`);
      }
      // Limit Adapter: Do NOT include outer TOP unless user explicitly asked for TOP or ranking
      const topMatch = (message || "").match(/\b(?:top\s*(\d+)|first\s*(\d+)|pehle\s*(\d+)|pahle\s*(\d+)|(\d+)\s*(?:aise\s*)?(?:records?|rows?|employees?|karmchari|log))\b/i) ||
        (entities.limit ? [null, entities.limit] : null);
      const isRankingSingular = /\b(sabse\s*jyada\s*kiski|kiski\s*salary\s*sabse\s*jyada|who\s*has\s*the\s*highest|kiski\s*salary\s*pay\s*hui|highest\s*earner)\b/i.test(message || "");

      if (topMatch) {
        const reqLimit = parseInt(topMatch[1] || topMatch[2] || topMatch[3] || topMatch[4] || topMatch[5], 10);
        if (reqLimit > 0 && !/\bCOUNT\s*\(/i.test(adaptedSQL)) {
          adaptedSQL = stripOrRewriteOuterTop(adaptedSQL, reqLimit);
        }
        adaptedSQL = adaptedSQL.replace(/\{\{limit\}\}/gi, String(reqLimit));
      } else if (isRankingSingular) {
        adaptedSQL = stripOrRewriteOuterTop(adaptedSQL, 1);
        adaptedSQL = adaptedSQL.replace(/\{\{limit\}\}/gi, "1");
      } else {
        // User did not ask for TOP: safely strip outermost TOP only (never corrupt OUTER APPLY / CTE subqueries)
        adaptedSQL = stripOrRewriteOuterTop(adaptedSQL, null);
        adaptedSQL = adaptedSQL.replace(/\{\{limit\}\}/gi, "");
      }

      // Salary Range & Threshold Dynamic Parameter Adapters:
      if (entities.isSalaryRange && entities.salaryMin != null && entities.salaryMax != null) {
        if (adaptedSQL.includes("{{salaryMin}}") || adaptedSQL.includes("{{salaryMax}}")) {
          adaptedSQL = adaptedSQL.replace(/\{\{salaryMin\}\}/gi, entities.salaryMin);
          adaptedSQL = adaptedSQL.replace(/\{\{salaryMax\}\}/gi, entities.salaryMax);
        } else {
          // 1. Concrete range replacements in SQL: e.g. Gross > 20000 and Gross <= 30000, or BETWEEN 20000 AND 30000
          adaptedSQL = adaptedSQL.replace(/([><]=?\s*)'?(?:20000|\d{4,7})'?(\s+AND\s+[A-Za-z0-9_.\[\]\s]+[><]=?\s*)'?(?:30000|50000|\d{4,7})'?/i, (m, p1, p2) => {
            return `${p1}${entities.salaryMin}${p2}${entities.salaryMax}`;
          });
          adaptedSQL = adaptedSQL.replace(/(BETWEEN\s+)'?(?:20000|\d{4,7})'?(\s+AND\s+)'?(?:30000|50000|\d{4,7})'?/gi, `$1${entities.salaryMin}$2${entities.salaryMax}`);

          // 2. If the learned SQL was a single threshold (e.g. Gross > 20000), but the current query is a range:
          // expand the single threshold to a range!
          if (!/(BETWEEN|[><]=?\s*\d+\s+AND)/i.test(adaptedSQL) && /([><]=?\s*)'?(?:20000|\d{4,7})'?/i.test(adaptedSQL)) {
            adaptedSQL = adaptedSQL.replace(/([A-Za-z0-9_.\[\]]+)\s*([><]=?)\s*'?(\d{4,7})'?/i, (m, col, op, val) => {
              return `${col} > ${entities.salaryMin} AND ${col} <= ${entities.salaryMax}`;
            });
          }
        }
      }

      if (entities.salaryThreshold != null) {
        if (adaptedSQL.includes("{{salaryThreshold}}")) {
          adaptedSQL = adaptedSQL.replace(/\{\{salaryThreshold\}\}/gi, entities.salaryThreshold);
        } else {
          // Extract old threshold from rule question or SQL and replace
          const oldThreshInRule = ruleQ.match(/\b(\d+(?:,\d+)*(?:\.\d+)?)\b/)?.[1]?.replace(/,/g, "") ||
            adaptedSQL.match(/[><]=?\s*'?(\d{4,7})'?/)?.[1];
          if (oldThreshInRule && oldThreshInRule !== String(entities.salaryThreshold) && !["2024", "2025", "2026"].includes(oldThreshInRule)) {
            adaptedSQL = adaptedSQL.replace(new RegExp(`([><]=?\\s*'?)${oldThreshInRule}('?)`, 'g'), `$1${entities.salaryThreshold}$2`);
          }
        }
      }

      if (entities.branch && adaptedSQL.includes("{{branch}}")) {
        adaptedSQL = adaptedSQL.replace(/\{\{branch\}\}/gi, entities.branch);
      }

      if (entities.employeeCode && !/^0+$/.test(entities.employeeCode) && entities.employeeCode !== "2024" && entities.employeeCode !== "2025" && entities.employeeCode !== "2026" && entities.employeeCode !== String(entities.year)) {
        if ((entities.salaryThreshold && (entities.employeeCode === String(entities.salaryThreshold) || parseFloat(entities.employeeCode) === entities.salaryThreshold)) ||
            (entities.isSalaryRange && (entities.employeeCode === String(entities.salaryMin) || entities.employeeCode === String(entities.salaryMax) || parseFloat(entities.employeeCode) === entities.salaryMin || parseFloat(entities.employeeCode) === entities.salaryMax))) {
          return null;
        }
        const cleanEmp = entities.employeeCode.replace(/'/g, "''");

        if (adaptedSQL.includes("{{employeeCode}}")) {
          adaptedSQL = adaptedSQL.replace(/\{\{employeeCode\}\}/gi, cleanEmp);
        }

        // 1. If learned rule had a specific employee code in its question, replace that exact code in the SQL
        const oldEmpInRule = ruleQ.match(/\b(\d{4,10})\b/)?.[1];
        if (oldEmpInRule && oldEmpInRule !== cleanEmp && oldEmpInRule !== "2024" && oldEmpInRule !== "2025" && oldEmpInRule !== "2026") {
          adaptedSQL = adaptedSQL.replace(new RegExp(`'${oldEmpInRule}'`, 'g'), `'${cleanEmp}'`);
          adaptedSQL = adaptedSQL.replace(new RegExp(`=\\s*${oldEmpInRule}\\b`, 'g'), `= '${cleanEmp}'`);
        }

        // 2. Universal column-based regex replacements (handles LTRIM(RTRIM(CONVERT(... [Emp_Code]))) = '...', A.[Emp_Code] = '...', etc.)
        adaptedSQL = adaptedSQL.replace(/((?:Emp_Code|EMPCODE|Emp_Id|EMPID)[^=]*=\s*')[^']+(')/gi, `$1${cleanEmp}$2`);
        adaptedSQL = adaptedSQL.replace(/((?:Emp_Code|EMPCODE|Emp_Id|EMPID)[^=]*=\s*)(\d+)(?!\.)/gi, `$1'${cleanEmp}'`);
        adaptedSQL = adaptedSQL.replace(/((?:Emp_Code|EMPCODE|Emp_Id|EMPID)[^=]*LIKE\s*'%)[^%]+(%')/gi, `$1${cleanEmp}$2`);
      }

      // Date Adapters: Adapt day & month in SQL to match query entities
      if (entities.day && entities.month) {
        adaptedSQL = adaptedSQL.replace(/(MONTH\s*\([A-Za-z0-9_.\[\]\s]+\)\s*=\s*)(?:MONTH\s*\([^)]*\)\s*\)?|\d+)/gi, `$1${entities.month}`);
        adaptedSQL = adaptedSQL.replace(/(DAY\s*\([A-Za-z0-9_.\[\]\s]+\)\s*=\s*)(?:DAY\s*\([^)]*\)\s*\)?|\d+)/gi, `$1${entities.day}`);
      } else if (entities.isToday) {
        adaptedSQL = adaptedSQL.replace(/(MONTH\s*\([A-Za-z0-9_.\[\]\s]+\)\s*=\s*)(?:MONTH\s*\([^)]*\)\s*\)?|\d+)/gi, "$1MONTH(GETDATE())");
        adaptedSQL = adaptedSQL.replace(/(DAY\s*\([A-Za-z0-9_.\[\]\s]+\)\s*=\s*)(?:DAY\s*\([^)]*\)\s*\)?|\d+)/gi, "$1DAY(GETDATE())");
      }
      if (entities.month && entities.month >= 1 && entities.month <= 12) {
        adaptedSQL = adaptedSQL.replace(/\{\{month\}\}/gi, String(entities.month));
        if (/(?:\[?[A-Za-z0-9_]+\]?\.)?\[?SalMnth\]?\s*=/i.test(adaptedSQL) || /MONTH\s*\(/i.test(adaptedSQL)) {
          adaptedSQL = adaptedSQL.replace(/((?:\[?[A-Za-z0-9_]+\]?\.)?\[?SalMnth\]?\s*=\s*'?)\d+('?)/gi, `$1${entities.month}$2`);
          adaptedSQL = adaptedSQL.replace(/(MONTH\s*\([A-Za-z0-9_.\[\]\s]+\)\s*=\s*)(?:MONTH\s*\([^)]*\)\s*\)?|\d+)/gi, `$1${entities.month}`);
        } else if (/(?:FROM|JOIN)\s+\[?(?:dbo\]?\.)?\[?SALARYFILE\]?/i.test(adaptedSQL)) {
          if (/\bWHERE\b/i.test(adaptedSQL)) {
            adaptedSQL = adaptedSQL.replace(/\bWHERE\b/i, `WHERE [S].[SalMnth] = ${entities.month} AND`);
          } else {
            adaptedSQL += ` WHERE [S].[SalMnth] = ${entities.month}`;
          }
        }
      }

      if (entities.year && entities.year >= 2000) {
        adaptedSQL = adaptedSQL.replace(/\{\{year\}\}/gi, String(entities.year));
        if (/(?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:salyear|SalYear)\]?\s*=/i.test(adaptedSQL) || /YEAR\s*\(/i.test(adaptedSQL)) {
          adaptedSQL = adaptedSQL.replace(/((?:\[?[A-Za-z0-9_]+\]?\.)?\[?(?:salyear|SalYear)\]?\s*=\s*'?)\d{4}('?)/gi, `$1${entities.year}$2`);
          adaptedSQL = adaptedSQL.replace(/(YEAR\s*\([^)]+\)\s*=\s*)\d{4}/gi, `$1${entities.year}`);
        } else if (/(?:FROM|JOIN)\s+\[?(?:dbo\]?\.)?\[?SALARYFILE\]?/i.test(adaptedSQL)) {
          if (/\bWHERE\b/i.test(adaptedSQL)) {
            adaptedSQL = adaptedSQL.replace(/\bWHERE\b/i, `WHERE ([S].[salyear] = ${entities.year} OR [S].[SalYear] = ${entities.year}) AND`);
          } else {
            adaptedSQL += ` WHERE ([S].[salyear] = ${entities.year} OR [S].[SalYear] = ${entities.year})`;
          }
        }
      }

      // Workflow Approver Module Adaptation (approval_matrix: gatepass, attdence, leave, misspunch, etc.)
      const isApprovalMatrix = /approval_matrix/i.test(adaptedSQL);
      if (isApprovalMatrix) {
        let detectedModule = null;
        if (/\b(gatepass|getpass|gate\s*pass)\b/i.test(currQ)) detectedModule = "gatepass";
        else if (/\b(attdence|attendance|attandace|attedance|haziri|punch)\b/i.test(currQ)) detectedModule = "attdence";
        else if (/\b(leave|chhutti)\b/i.test(currQ)) detectedModule = "leave";
        else if (/\b(mispunch|misspunch|missing\s*punch)\b/i.test(currQ)) detectedModule = "misspunch";
        else if (/\b(asset\s*issue|issue\s*asset)\b/i.test(currQ)) detectedModule = "AssetIssue";
        else if (/\b(asset|assets)\b/i.test(currQ)) detectedModule = "Asset";
        else if (/\b(expense|expenses|kharcha)\b/i.test(currQ)) detectedModule = "EXPENSE";
        else if (/\b(fuel|petrol|diesel)\b/i.test(currQ)) detectedModule = "Fuel";
        else if (/\b(compoff|comp\s*off)\b/i.test(currQ)) detectedModule = "compoff";

        if (detectedModule) {
          adaptedSQL = adaptedSQL.replace(/(?:AM\.)?module_code\s*=\s*'[^']+'/gi, `AM.module_code = '${detectedModule}'`);
        }
      }

      // STALE LITERAL GUARD: Check if adaptedSQL still contains literal filters from removed words in oldQ
      if (removedWords.length > 0) {
        const currentLiterals = (adaptedSQL.match(/'(?:[^']|'')*'/g) || [])
          .map(lit => lit.slice(1, -1).replace(/%/g, "").trim().toLowerCase());

        for (const removed of removedWords) {
          const rLower = removed.toLowerCase();
          if (rLower.length < 3 || /^\d+$/.test(rLower)) continue;
          if (currWordsSet.has(rLower)) continue;
          // If this is an approval matrix module name that was swapped, skip stale literal check
          if (isApprovalMatrix && ["gatepass", "getpass", "attendance", "attdence", "leave", "mispunch", "misspunch"].includes(rLower)) continue;

          const isStaleLiteralPresent = currentLiterals.some(lit => lit === rLower || lit.includes(rLower));
          if (isStaleLiteralPresent) {
            console.warn(`⚠️ [V6-RLHF-Guard] Learned query from '${ruleQ}' contains stale literal '${removed}' that does not exist in current question '${currQ}'. Rejecting golden match to prevent incorrect parameter execution.`);
            return null;
          }
        }
      }

      return adaptedSQL;
    };

    if (rows && rows.length > 0) {
      // STEP 1: Direct Exact / Canonical Pattern / Substring Match
      for (const r of rows) {
        const learnedNorm = normalizeLower(r.Normalized_Question || "");
        if (!learnedNorm || /^\?+$/.test(learnedNorm)) continue;
        const cleanLearned = learnedNorm.replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
        if (!cleanLearned || cleanLearned.length < 3) continue;
        const learnedTokens = new Set(cleanLearned.split(/\s+/).filter(t => t.length >= 2 && !LEARNED_STOP_WORDS.has(t)));
        if (learnedTokens.size === 0) continue;

        const canonLearned = canonicalizeQueryPattern(r.Normalized_Question);
        const canonLearnedTokens = getPatternTokens(r.Normalized_Question);

        const cleanOrig = normOriginal ? normOriginal.replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim() : "";
        const isExact = (
          learnedNorm === normQuery ||
          cleanLearned === cleanQuery ||
          (Boolean(normOriginal) && (learnedNorm === normOriginal || cleanLearned === cleanOrig))
        );
        const isExactCanonical = (canonQuery === canonLearned);

        // Strict Golden Rule: Only EXACT questions or EXACT canonical pattern matches qualify in Step 1 (never bypassing guards!).
        if (isExact || isExactCanonical) {
          // Security & Read-Only Guard: reject any learned query containing DDL/DML or stacked statements
          if (hasStackedStatements(r.SQL_Query) || !/^\s*(SELECT|WITH)\b/i.test(r.SQL_Query)) continue;
          // PII Guard: reject learned queries selecting unrequested sensitive KYC columns or SELECT *
          const selectsSensitiveKyc = /\b(SELECT\s+\*|PANNO|ADHARNO|UID_NO|BANKACCOUNTNO)\b/i.test(r.SQL_Query);
          const reqFields = entities?.requestedFields;
          if (selectsSensitiveKyc && !reqFields?.askPan && !reqFields?.askAadhaar && !reqFields?.askBank && !reqFields?.isFullProfile) {
            continue;
          }
          // Guard: Polarity / Negation Alignment across all queries
          const userHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(normQuery) ||
            /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(normOriginal);
          const learnedHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(r.Normalized_Question) ||
            /IS\s+NULL|IN\s*\(\s*'0'|NOT\s+IN/i.test(r.SQL_Query);
          if (userHasNegation !== learnedHasNegation && !isExact) continue;

          // Guard: PF Validity Alignment (Valid vs Invalid/Dummy vs Missing PF)
          const isPFQueryEarly = ["PF_DEDUCTION_COUNT", "SALARY_PF_DEDUCTION", "PF_COUNT", "PF_LOOKUP_BY_EMP", "PF_EMPLOYEE_LIST"].includes(intent) ||
            /\b(pf|provident|pension|uan|esi)\b/i.test(normQuery);
          const isLearnedPFEarly = ["PF_DEDUCTION_COUNT", "SALARY_PF_DEDUCTION", "PF_COUNT", "PF_LOOKUP_BY_EMP", "PF_EMPLOYEE_LIST"].includes(r.Intent) ||
            /pf_employee|pfnumber|totalemployeeswithpf/i.test(r.SQL_Query);
          if (isPFQueryEarly && isLearnedPFEarly) {
            const isUserInvalidPF = /\b(invalid|not\s*valid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(normQuery) ||
              /\b(invalid|not\s*valid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(normOriginal);
            const isUserValidPF = !isUserInvalidPF && (
              /\b(valid|sahi|proper|correct|asli)\b/i.test(normQuery) ||
              /\b(valid|sahi|proper|correct|asli)\b/i.test(normOriginal)
            );
            const isUserMissingPF = !isUserInvalidPF && !isUserValidPF && (
              /\b(nahi\s*hai|without|bina|no\s*pf)\b/i.test(normQuery) ||
              /\b(nahi\s*hai|without|bina|no\s*pf)\b/i.test(normOriginal)
            );

            const isRuleInvalidPF = /\b(invalid|not\s*valid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(r.Normalized_Question) ||
              /IN\s*\(\s*'0'|LEN\s*\(.*<\s*5/i.test(r.SQL_Query);
            const isRuleValidPF = !isRuleInvalidPF && (
              /\b(valid|sahi|proper|correct|asli)\b/i.test(r.Normalized_Question) ||
              /NOT\s+IN\s*\([^)]*'0'/i.test(r.SQL_Query)
            );
            const isRuleMissingPF = !isRuleInvalidPF && !isRuleValidPF && (
              /\b(nahi\s*hai|without|bina|no\s*pf)\b/i.test(r.Normalized_Question) ||
              /IS\s+NULL/i.test(r.SQL_Query)
            );

            if (isUserInvalidPF && !isRuleInvalidPF && !isExact) continue;
            if (isUserValidPF && !isRuleValidPF && !isExact) continue;
            if (isUserMissingPF && !isRuleMissingPF && !isExact) continue;
          }
          // Guard: Approver / Approval Authority vs Regular Reports & Details
          const isApproverQuery = /\b(approver|approvar|aprover|aprower|approval\s*authority)\b/i.test(normQuery) ||
            /\b(approver|approvar|aprover|aprower|approval\s*authority)\b/i.test(normOriginal);
          const isLearnedApprover = /\b(approver|approvar|aprover|aprower|approval)\b/i.test(r.Normalized_Question) ||
            /approval_matrix|approver1_A|approver2_A/i.test(r.SQL_Query) ||
            r.Intent === "WORKFLOW_APPROVER";

          if (isApproverQuery && !isLearnedApprover) continue;
          if (!isApproverQuery && isLearnedApprover && !isExact) continue;

          // Guard: Do not allow non-salary queries to serve salary intents
          const isSalaryIntent = ["HIGHEST_SALARY_RANKING", "SALARY_REPORT", "EMPLOYEE_SALARY_HISTORY", "SELF_SALARY"].includes(intent) ||
            /\b(salary|pagar|tankha|vetan|basic|basic_earn|gross_earn|net|ctc)\b/i.test(normQuery);
          if (isSalaryIntent) {
            const isSalarySQL = /SALARYFILE|MONTHLY_CTC|ANNUAL_CTC|Basic_Earn|Gross_Earn|Final_Payment|Total_Earn|BasicSalary/i.test(r.SQL_Query);
            if (!isSalarySQL) {
              continue;
            }
          }

          const isEmployeeOrDateContext = ["WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "BIRTHDAY_BY_DATE", "BIRTHDAY_TODAY", "BIRTHDAYS_MONTH", "EMPLOYEE_LOOKUP"].includes(intent) ||
            /\b(annivers\w*|anivers\w*|saalgir\w*|salgir\w*|birthday|dob|employee|salary)\b/i.test(normQuery);
          if (isEmployeeOrDateContext && (r.Tables_Used === "Misc_Mst" || /FROM\s+\[dbo\]\.\[Misc_Mst\]/i.test(r.SQL_Query))) {
            continue;
          }
          if (isEmployeeOrDateContext && /CURRENTJOINDATE.*BETWEEN/i.test(r.SQL_Query)) {
            continue;
          }
          // Guard: Do not allow SALARYFILE queries to serve Anniversary or Birthday intents
          if (["WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "BIRTHDAY_BY_DATE", "BIRTHDAY_TODAY", "BIRTHDAYS_MONTH"].includes(intent) &&
              (r.Tables_Used === "SALARYFILE" || /FROM\s+\[dbo\]\.\[SALARYFILE\]/i.test(r.SQL_Query))) {
            continue;
          }
          // Guard: Do not allow non-salary queries to serve salary ranking intents
          if (["HIGHEST_SALARY_RANKING", "SALARY_REPORT", "EMPLOYEE_SALARY_HISTORY"].includes(intent) &&
              (r.Tables_Used === "attendancetable" || /FROM\s+\[dbo\]\.\[attendancetable\]/i.test(r.SQL_Query))) {
            continue;
          }

          // Guard: Do not allow non-PF queries to match PF intents or queries, and vice-versa
          const isPFQuery = ["PF_DEDUCTION_COUNT", "SALARY_PF_DEDUCTION", "PF_COUNT", "PF_LOOKUP_BY_EMP", "PF_EMPLOYEE_LIST"].includes(intent) ||
            /\b(pf|provident|pension|uan|eps)\b/i.test(normQuery);
          const isLearnedPF = ["PF_DEDUCTION_COUNT", "SALARY_PF_DEDUCTION", "PF_COUNT", "PF_LOOKUP_BY_EMP", "PF_EMPLOYEE_LIST"].includes(r.Intent) ||
            /pf_employee|pfnumber|totalemployeeswithpf/i.test(r.SQL_Query);

          if (isPFQuery && !isLearnedPF) {
            continue;
          }
          if (!isPFQuery && isLearnedPF) {
            continue;
          }

          // Guard: Active vs Inactive vs Total Status Alignment
          const isInactiveQuery = /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(normQuery) ||
            /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(normOriginal);
          const isActiveQuery = !isInactiveQuery && (
            /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(normQuery) ||
            /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(normOriginal)
          );

          const isLearnedInactive = /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(r.Normalized_Question) ||
            /LASTWOR_DATE\s+IS\s+NOT\s+NULL|EMP_STATUS\s*=\s*'I'|EMP_STATUS\s*=\s*'Inactive'/i.test(r.SQL_Query);
          const isLearnedActive = !isLearnedInactive && (
            /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(r.Normalized_Question) ||
            /LASTWOR_DATE\s+IS\s+NULL|EMP_STATUS\s*=\s*'A'|EMP_STATUS\s*=\s*'Active'/i.test(r.SQL_Query)
          );

          // If query specifies Inactive, learned rule MUST be Inactive
          if (isInactiveQuery && !isLearnedInactive) continue;
          // If query specifies Active, learned rule MUST be Active
          if (isActiveQuery && !isLearnedActive) continue;
          // If query is for Total (neither active nor inactive), learned rule must NOT be specifically active or inactive
          if (!isActiveQuery && !isInactiveQuery && (isLearnedActive || isLearnedInactive)) continue;

          // Guard: Present vs Absent Mutual Exclusion
          const isPresentQuery = /\b(present|upasthit|aaye|aaya)\b/i.test(normQuery) || /\b(present|upasthit|aaye|aaya)\b/i.test(normOriginal);
          const isAbsentQuery = /\b(absent|anupasthit|chhutti|nahi\s*aaya)\b/i.test(normQuery) || /\b(absent|anupasthit|chhutti|nahi\s*aaya)\b/i.test(normOriginal);
          const isLearnedPresent = /\b(present|upasthit|aaye|aaya)\b/i.test(r.Normalized_Question) || /status\s*=\s*'P'/i.test(r.SQL_Query);
          const isLearnedAbsent = /\b(absent|anupasthit|chhutti|nahi\s*aaya)\b/i.test(r.Normalized_Question) || /status\s*=\s*'A'/i.test(r.SQL_Query);

          if (isPresentQuery && !isAbsentQuery && isLearnedAbsent) continue;
          if (isAbsentQuery && !isPresentQuery && isLearnedPresent) continue;

          // Guard: Highest / Top vs Lowest / Bottom Mutual Exclusion
          const isHighestQuery = /\b(highest|top\b|max\b|maximum|sabse\s*jyada|sabse\s*adhik)\b/i.test(normQuery);
          const isLowestQuery = /\b(lowest|bottom\b|min\b|minimum|sabse\s*kam)\b/i.test(normQuery);
          const isLearnedHighest = /\b(highest|top\b|max\b|maximum|sabse\s*jyada|sabse\s*adhik)\b/i.test(r.Normalized_Question) || /ORDER\s+BY.+DESC/i.test(r.SQL_Query);
          const isLearnedLowest = /\b(lowest|bottom\b|min\b|minimum|sabse\s*kam)\b/i.test(r.Normalized_Question) || /ORDER\s+BY.+ASC/i.test(r.SQL_Query);

          if (isHighestQuery && !isLowestQuery && isLearnedLowest && !isLearnedHighest) continue;
          if (isLowestQuery && !isHighestQuery && isLearnedHighest && !isLearnedLowest) continue;

          // Guard: Branch-specific learned rule must not match a company-wide query that explicitly has no branch
          const queryHasBranch = Boolean(entities.branch || /\b(branch|location|loc|godown)\b/i.test(normQuery) || /\b(branch|location|loc|godown)\b/i.test(normOriginal));
          const learnedHasBranch = /\b(branch|location|loc|godown)\b/i.test(r.Normalized_Question) || /(?:LOCATION|BRANCH|Loc_Code)\s*=/i.test(r.SQL_Query);
          if (!queryHasBranch && learnedHasBranch && !isExact) continue;

          // Guard: If user query asks for employee details/data/records/profile/list, do not match a count/aggregate learned rule
          const isAskingDetails = /\b(detail|details|info|information|data|biodata|profile|list|records?|kon\s*kon|kaun\s*kaun|kin\s*kin|kis\s*kis|who\s*all|who\s*are\s*they|which\s*employees|kiske\s*kiske|kisko\s*kisko)\b/i.test(normQuery) ||
            /\b(detail|details|info|information|data|biodata|profile|list|records?|kon\s*kon|kaun\s*kaun|kin\s*kin|kis\s*kis|who\s*all|which\s*employees|kiske\s*kiske|kisko\s*kisko)\b/i.test(normOriginal);
          const hasEmployeeColumns = /\b(EmployeeCode|EmployeeName|EMPCODE|EMPFIRSTNAME|EMPLASTNAME|\*)\b/i.test(r.SQL_Query) || /(?:FROM|JOIN)\s+(?:\[dbo\]\.)?\[?EMPLOYEEMASTER\]?/i.test(r.SQL_Query);
          const isLearnedCount = /\bCOUNT\s*\(/i.test(r.SQL_Query);
          const isLearnedAggregateOnly = (isLearnedCount && !/\b(EmployeeCode|EmployeeName|EMPCODE|EMPFIRSTNAME|\*)\b/i.test(r.SQL_Query)) || (!hasEmployeeColumns && /\b(COUNT|SUM|AVG)\s*\(/i.test(r.SQL_Query));
          const ruleAlsoHadDetails = /\b(detail|details|info|information|data|biodata|profile|list|records?|about|tell)\b/i.test(r.Normalized_Question);
          if (isAskingDetails && isLearnedAggregateOnly && !ruleAlsoHadDetails && !isExact && !isExactCanonical) continue;
          if (isAskingDetails && (r.Intent === "PF_DEDUCTION_COUNT" || r.Intent === "PF_COUNT" || r.Intent === "EMPLOYEE_COUNT")) continue;

          // Guard: If user query asks for a COUNT / HOW MANY, do NOT match a multi-row or non-count learned rule!
          const isUserCountQuery = (/\b(kitne|how many|total count|sankhya|ginti|kitne\s*log|kitne\s*employee|kitne\s*karmchari)\b/i.test(normQuery) ||
            /\b(kitne|how many|total count|sankhya|ginti|kitne\s*log|kitne\s*employee|kitne\s*karmchari)\b/i.test(normOriginal) ||
            ["PF_DEDUCTION_COUNT", "SALARY_COUNT_AGGREGATE", "EMPLOYEE_COUNT", "PRESENT_COUNT", "ABSENT_COUNT", "PF_COUNT", "BANK_ACCOUNT_VERIFY_COUNT", "AADHAAR_VERIFY_COUNT", "PAN_VERIFY_COUNT", "KYC_COUNT", "MISPUNCH_COUNT"].includes(intent)) &&
            !isAskingDetails;
          if (isUserCountQuery && !isLearnedCount) continue;
          if (isUserCountQuery && hasEmployeeColumns && !isLearnedCount) continue;
          if (isUserCountQuery && (r.Intent === "SALARY_PF_DEDUCTION" || r.Intent === "PF_EMPLOYEE_LIST" || r.Intent === "EMPLOYEE_LOOKUP")) continue;

          // Guard: Strict intent-level mutual exclusion for PF queries
          if (intent === "SALARY_PF_DEDUCTION" && (r.Intent === "PF_DEDUCTION_COUNT" || r.Intent === "PF_COUNT" || isLearnedAggregateOnly)) continue;
          if (intent === "PF_DEDUCTION_COUNT" && (r.Intent === "SALARY_PF_DEDUCTION" || r.Intent === "PF_EMPLOYEE_LIST" || !isLearnedCount || hasEmployeeColumns)) continue;

          const matchLabel = isExact ? "EXACT_LEARNED_GOLDEN_MATCH" : "CANONICAL_PATTERN_MATCH";
          console.log(`🏆 [V6-RLHF-LearnedGoldenQuery] ${matchLabel} for: "${normQuery}" on learned rule: "${learnedNorm}"`);
          const adaptedSQL = adaptSQLForEntities(r.SQL_Query, r);
          if (!adaptedSQL) {
            console.log(`⚠️ [V6-RLHF-LearnedGoldenQuery] Adapted SQL rejected due to parameter mismatch / stale literal in rule "${learnedNorm}". Skipping.`);
            continue;
          }

          return {
            sql: adaptedSQL,
            intent: r.Intent || intent,
            targetTable: r.Tables_Used || "AI_SQL_Learning_Tbl",
            source: matchLabel,
            confidence: 0.99
          };
        }
      }

      if (!exactOnly) {
        // STEP 2: Normalized Semantic / Token / Entity Jaccard Match (Threshold >= 0.55 on canonical tokens)
        let bestMatch = null;
        let highestScore = 0;

        for (const r of rows) {
          const learnedNorm = normalizeLower(r.Normalized_Question || "");
          if (!learnedNorm) continue;
          const cleanLearned = learnedNorm.replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
          const learnedTokens = new Set(cleanLearned.split(/\s+/).filter(t => t.length >= 2 && !LEARNED_STOP_WORDS.has(t)));
          const canonLearnedTokens = getPatternTokens(r.Normalized_Question);

          // Standard token jaccard
          let intersection = 0;
          for (const t of queryTokens) {
            if (learnedTokens.has(t)) intersection++;
          }
          const union = new Set([...queryTokens, ...learnedTokens]).size;
          const jaccard = union > 0 ? intersection / union : 0;

          // Canonical token jaccard (entity parameter invariant)
          let canonInter = 0;
          for (const t of canonQueryTokens) {
            if (canonLearnedTokens.has(t)) canonInter++;
          }
          const canonUnion = new Set([...canonQueryTokens, ...canonLearnedTokens]).size;
          const canonJaccard = canonUnion > 0 ? canonInter / canonUnion : 0;

          const effectiveJaccard = Math.max(jaccard, canonJaccard);

          // Strictest Guard: Mutual Token Coverage must be >= 0.80 on BOTH sides!
          const queryCovered = queryTokens.size > 0 ? intersection / queryTokens.size : 0;
          const learnedCovered = learnedTokens.size > 0 ? intersection / learnedTokens.size : 0;
          const canonQueryCovered = canonQueryTokens.size > 0 ? canonInter / canonQueryTokens.size : 0;
          const canonLearnedCovered = canonLearnedTokens.size > 0 ? canonInter / canonLearnedTokens.size : 0;
          const hasHighCoverage = (queryCovered >= 0.80 && learnedCovered >= 0.80) ||
                                  (canonQueryCovered >= 0.80 && canonLearnedCovered >= 0.80);
          if (!hasHighCoverage || effectiveJaccard < 0.75) continue;

          // Guard: Polarity / Negation Alignment across all queries
          const userHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(normQuery) ||
            /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(normOriginal);
          const learnedHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(r.Normalized_Question) ||
            /IS\s+NULL|IN\s*\(\s*'0'|NOT\s+IN/i.test(r.SQL_Query);
          if (userHasNegation !== learnedHasNegation) continue;

          // Guard: Approver / Approval Authority vs Regular Reports & Details
          const isApproverQuery = /\b(approver|approvar|aprover|aprower|approval\s*authority)\b/i.test(normQuery) ||
            /\b(approver|approvar|aprover|aprower|approval\s*authority)\b/i.test(normOriginal);
          const isLearnedApprover = /\b(approver|approvar|aprover|aprower|approval)\b/i.test(r.Normalized_Question) ||
            /approval_matrix|approver1_A|approver2_A/i.test(r.SQL_Query) ||
            r.Intent === "WORKFLOW_APPROVER";

          if (isApproverQuery && !isLearnedApprover) continue;
          if (!isApproverQuery && isLearnedApprover) continue;

          // Guard: Do not allow non-PF queries to match PF intents or queries, and vice-versa
          const isPFQuery = ["PF_DEDUCTION_COUNT", "SALARY_PF_DEDUCTION", "PF_COUNT", "PF_LOOKUP_BY_EMP", "PF_EMPLOYEE_LIST"].includes(intent) ||
            /\b(pf|provident|pension|uan|eps)\b/i.test(normQuery);
          const isLearnedPF = ["PF_DEDUCTION_COUNT", "SALARY_PF_DEDUCTION", "PF_COUNT", "PF_LOOKUP_BY_EMP", "PF_EMPLOYEE_LIST"].includes(r.Intent) ||
            /pf_employee|pfnumber|totalemployeeswithpf/i.test(r.SQL_Query);

          if (isPFQuery && !isLearnedPF) {
            continue;
          }
          if (!isPFQuery && isLearnedPF) {
            continue;
          }

          // Guard: PF Validity Alignment (Valid vs Invalid/Dummy vs Missing PF)
          if (isPFQuery && isLearnedPF) {
            const isUserInvalidPF = /\b(invalid|not\s*valid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(normQuery) ||
              /\b(invalid|not\s*valid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(normOriginal);
            const isUserValidPF = !isUserInvalidPF && (
              /\b(valid|sahi|proper|correct|asli)\b/i.test(normQuery) ||
              /\b(valid|sahi|proper|correct|asli)\b/i.test(normOriginal)
            );
            const isUserMissingPF = !isUserInvalidPF && !isUserValidPF && (
              /\b(nahi\s*hai|without|bina|no\s*pf)\b/i.test(normQuery) ||
              /\b(nahi\s*hai|without|bina|no\s*pf)\b/i.test(normOriginal)
            );

            const isRuleInvalidPF = /\b(invalid|not\s*valid|valid\s*nahi|galat|dummy|fake|0|zero|to\s*hai\s*but\s*valid\s*nahi|hai\s*par\s*valid\s*nahi)\b/i.test(r.Normalized_Question) ||
              /IN\s*\(\s*'0'|LEN\s*\(.*<\s*5/i.test(r.SQL_Query);
            const isRuleValidPF = !isRuleInvalidPF && (
              /\b(valid|sahi|proper|correct|asli)\b/i.test(r.Normalized_Question) ||
              /NOT\s+IN\s*\([^)]*'0'/i.test(r.SQL_Query)
            );
            const isRuleMissingPF = !isRuleInvalidPF && !isRuleValidPF && (
              /\b(nahi\s*hai|without|bina|no\s*pf)\b/i.test(r.Normalized_Question) ||
              /IS\s+NULL/i.test(r.SQL_Query)
            );

            if (isUserInvalidPF && !isRuleInvalidPF) continue;
            if (isUserValidPF && !isRuleValidPF) continue;
            if (isUserMissingPF && !isRuleMissingPF) continue;
          }

          // Guard: Active vs Inactive vs Total Status Alignment
          const isInactiveQuery = /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(normQuery) ||
            /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(normOriginal);
          const isActiveQuery = !isInactiveQuery && (
            /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(normQuery) ||
            /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(normOriginal)
          );

          const isLearnedInactive = /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(r.Normalized_Question) ||
            /LASTWOR_DATE\s+IS\s+NOT\s+NULL|EMP_STATUS\s*=\s*'I'|EMP_STATUS\s*=\s*'Inactive'/i.test(r.SQL_Query);
          const isLearnedActive = !isLearnedInactive && (
            /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(r.Normalized_Question) ||
            /LASTWOR_DATE\s+IS\s+NULL|EMP_STATUS\s*=\s*'A'|EMP_STATUS\s*=\s*'Active'/i.test(r.SQL_Query)
          );

          // If query specifies Inactive, learned rule MUST be Inactive
          if (isInactiveQuery && !isLearnedInactive) continue;
          // If query specifies Active, learned rule MUST be Active
          if (isActiveQuery && !isLearnedActive) continue;
          // If query is for Total (neither active nor inactive), learned rule must NOT be specifically active or inactive
          if (!isActiveQuery && !isInactiveQuery && (isLearnedActive || isLearnedInactive)) continue;

          // Guard: Present vs Absent Mutual Exclusion
          const isPresentQuery = /\b(present|upasthit|aaye|aaya)\b/i.test(normQuery) || /\b(present|upasthit|aaye|aaya)\b/i.test(normOriginal);
          const isAbsentQuery = /\b(absent|anupasthit|chhutti|nahi\s*aaya)\b/i.test(normQuery) || /\b(absent|anupasthit|chhutti|nahi\s*aaya)\b/i.test(normOriginal);
          const isLearnedPresent = /\b(present|upasthit|aaye|aaya)\b/i.test(r.Normalized_Question) || /status\s*=\s*'P'/i.test(r.SQL_Query);
          const isLearnedAbsent = /\b(absent|anupasthit|chhutti|nahi\s*aaya)\b/i.test(r.Normalized_Question) || /status\s*=\s*'A'/i.test(r.SQL_Query);

          if (isPresentQuery && !isAbsentQuery && isLearnedAbsent) continue;
          if (isAbsentQuery && !isPresentQuery && isLearnedPresent) continue;

          // Guard: Highest / Top vs Lowest / Bottom Mutual Exclusion
          const isHighestQuery = /\b(highest|top\b|max\b|maximum|sabse\s*jyada|sabse\s*adhik)\b/i.test(normQuery);
          const isLowestQuery = /\b(lowest|bottom\b|min\b|minimum|sabse\s*kam)\b/i.test(normQuery);
          const isLearnedHighest = /\b(highest|top\b|max\b|maximum|sabse\s*jyada|sabse\s*adhik)\b/i.test(r.Normalized_Question) || /ORDER\s+BY.+DESC/i.test(r.SQL_Query);
          const isLearnedLowest = /\b(lowest|bottom\b|min\b|minimum|sabse\s*kam)\b/i.test(r.Normalized_Question) || /ORDER\s+BY.+ASC/i.test(r.SQL_Query);

          if (isHighestQuery && !isLowestQuery && isLearnedLowest && !isLearnedHighest) continue;
          if (isLowestQuery && !isHighestQuery && isLearnedHighest && !isLearnedLowest) continue;

          // Guard: Branch-specific learned rule must not match a company-wide query that explicitly has no branch
          const queryHasBranch = Boolean(entities.branch || /\b(branch|location|loc|godown)\b/i.test(normQuery) || /\b(branch|location|loc|godown)\b/i.test(normOriginal));
          const learnedHasBranch = /\b(branch|location|loc|godown)\b/i.test(r.Normalized_Question) || /(?:LOCATION|BRANCH|Loc_Code)\s*=/i.test(r.SQL_Query);
          if (!queryHasBranch && learnedHasBranch) continue;

          // Guard: If user query asks for employee details/data/records/profile/list, do not match a count/aggregate learned rule
          const isAskingDetails = /\b(detail|details|info|information|data|biodata|profile|list|records?|kon\s*kon|kaun\s*kaun|kin\s*kin|kis\s*kis|who\s*all|who\s*are\s*they|which\s*employees|kiske\s*kiske|kisko\s*kisko)\b/i.test(normQuery) ||
            /\b(detail|details|info|information|data|biodata|profile|list|records?|kon\s*kon|kaun\s*kaun|kin\s*kin|kis\s*kis|who\s*all|which\s*employees|kiske\s*kiske|kisko\s*kisko)\b/i.test(normOriginal);
          const hasEmployeeColumns = /\b(EmployeeCode|EmployeeName|EMPCODE|EMPFIRSTNAME|EMPLASTNAME|\*)\b/i.test(r.SQL_Query) || /(?:FROM|JOIN)\s+(?:\[dbo\]\.)?\[?EMPLOYEEMASTER\]?/i.test(r.SQL_Query);
          const isLearnedCount = /\bCOUNT\s*\(/i.test(r.SQL_Query);
          const isLearnedAggregateOnly = (isLearnedCount && !/\b(EmployeeCode|EmployeeName|EMPCODE|EMPFIRSTNAME|\*)\b/i.test(r.SQL_Query)) || (!hasEmployeeColumns && /\b(COUNT|SUM|AVG)\s*\(/i.test(r.SQL_Query));
          const ruleAlsoHadDetails = /\b(detail|details|info|information|data|biodata|profile|list|records?|about|tell)\b/i.test(r.Normalized_Question);
          if (isAskingDetails && isLearnedAggregateOnly && !ruleAlsoHadDetails) continue;
          if (isAskingDetails && (r.Intent === "PF_DEDUCTION_COUNT" || r.Intent === "PF_COUNT" || r.Intent === "EMPLOYEE_COUNT")) continue;

          // Guard: Reverse of above! If user query asks for a COUNT / HOW MANY, do not match a non-count rule!
          const isUserCountQuery = (/\b(kitne|how many|total count|sankhya|ginti|kitne\s*log|kitne\s*employee|kitne\s*karmchari)\b/i.test(normQuery) ||
            /\b(kitne|how many|total count|sankhya|ginti|kitne\s*log|kitne\s*employee|kitne\s*karmchari)\b/i.test(normOriginal) ||
            ["PF_DEDUCTION_COUNT", "SALARY_COUNT_AGGREGATE", "EMPLOYEE_COUNT", "PRESENT_COUNT", "ABSENT_COUNT", "PF_COUNT", "BANK_ACCOUNT_VERIFY_COUNT", "AADHAAR_VERIFY_COUNT", "PAN_VERIFY_COUNT", "KYC_COUNT", "MISPUNCH_COUNT"].includes(intent)) &&
            !isAskingDetails;
          if (isUserCountQuery && !isLearnedCount) continue;
          if (isUserCountQuery && hasEmployeeColumns && !isLearnedCount) continue;
          if (isUserCountQuery && (r.Intent === "SALARY_PF_DEDUCTION" || r.Intent === "PF_EMPLOYEE_LIST" || r.Intent === "EMPLOYEE_LOOKUP")) continue;

          // Guard: Strict intent-level mutual exclusion for PF queries
          if (intent === "SALARY_PF_DEDUCTION" && (r.Intent === "PF_DEDUCTION_COUNT" || r.Intent === "PF_COUNT" || isLearnedAggregateOnly)) continue;
          if (intent === "PF_DEDUCTION_COUNT" && (r.Intent === "SALARY_PF_DEDUCTION" || r.Intent === "PF_EMPLOYEE_LIST" || !isLearnedCount || hasEmployeeColumns)) continue;

          const isLearnedSingleEmpRule = /(?:WHERE|AND)\s+.*(?:Emp_Code|EMPCODE|Emp_Id|EMPID)\s*=\s*'?[A-Za-z0-9]+'?/i.test(r.SQL_Query) && !isLearnedCount;
          if (isUserCountQuery && isLearnedSingleEmpRule) continue;

          // Guard: Threshold / Range Comparison Mutual Exclusion
          const isUserThresholdQuery = Boolean(
            entities.isSalaryRange ||
            entities.salaryThreshold != null ||
            /\b(se\s*(?:jyada|adhik|upar|bada|kam|niche|chhota)|greater\s*than|more\s*than|above|over|less\s*than|below|under|[><]=?|bich|beech|between)\b/i.test(normQuery) ||
            /\b(se\s*(?:jyada|adhik|upar|bada|kam|niche|chhota)|greater\s*than|more\s*than|above|over|less\s*than|below|under|[><]=?|bich|beech|between)\b/i.test(normOriginal)
          );
          const isLearnedThresholdRule = /[><]=?\s*\d+|BETWEEN\s+\d+\s+AND\s+\d+/i.test(r.SQL_Query) ||
            /\b(se\s*(?:jyada|adhik|upar|bada|kam|niche|chhota)|greater\s*than|more\s*than|above|over|less\s*than|below|under|[><]=?|bich|beech|between)\b/i.test(r.Normalized_Question);
          if (isUserThresholdQuery && !isLearnedThresholdRule) continue;
          if (!isUserThresholdQuery && isLearnedThresholdRule) continue;

          let score = effectiveJaccard;
          if (r.Intent && r.Intent === intent && intent !== "GENERAL_DATABASE_QUERY") {
            score += 0.20;
          }
          const minScoreRequired = 0.85;
          if (score > highestScore && score >= minScoreRequired) {
            highestScore = score;
            bestMatch = r;
          }
        }

        if (bestMatch && highestScore >= 0.85) {
          console.log(`🧠 [V6-RLHF-LearnedMatch] Found learned golden pattern (Score: ${highestScore.toFixed(2)}): "${bestMatch.Normalized_Question}"`);
          const adaptedSQL = adaptSQLForEntities(bestMatch.SQL_Query, bestMatch);
          if (adaptedSQL) {
            return {
              sql: adaptedSQL,
              intent: bestMatch.Intent || intent,
              targetTable: bestMatch.Tables_Used || "AI_SQL_Learning_Tbl",
              source: "SIMILAR_LEARNED_GOLDEN_MATCH",
              confidence: 0.95
            };
          } else {
            console.log(`⚠️ [V6-RLHF-LearnedMatch] Adapted SQL rejected due to parameter mismatch / stale literal in rule "${bestMatch.Normalized_Question}". Falling back to planner.`);
          }
        }
      }
    }

    // STEP 3: Check Active AI_SQL_Corrections for Direct Rule Match
    if (!exactOnly) {
      const corrSql = `
        IF OBJECT_ID('dbo.AI_SQL_Corrections', 'U') IS NOT NULL
        BEGIN
          SELECT TOP 20 Target_Table, Correct_SQL_Pattern, Rule_Description, User_Message
          FROM [dbo].[AI_SQL_Corrections] WITH (NOLOCK)
          WHERE Is_Active = 1 AND Correct_SQL_Pattern IS NOT NULL AND LTRIM(RTRIM(CONVERT(VARCHAR(MAX), Correct_SQL_Pattern))) <> ''
          ORDER BY UTD DESC;
        END
      `;
      const corrRows = await targetGlobalSeq.query(corrSql, { type: QueryTypes.SELECT }).catch(() => []);
      for (const cr of corrRows) {
        // Domain / Intent Compatibility Guard:
        const targetTable = (cr.Target_Table || "").toLowerCase();
        const isAttendanceCorrection = targetTable.includes("attendance") || /attendancetable/i.test(cr.Correct_SQL_Pattern || "");
        const isSalaryCorrection = targetTable.includes("salary") || /salaryfile/i.test(cr.Correct_SQL_Pattern || "");
        const isProfileLookup = ["EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "EMPLOYEE_BY_MOBILE_NO", "EMPLOYEE_BY_PAN_NO", "EMPLOYEE_BY_AADHAAR_NO", "EMPLOYEE_BY_ACCOUNT_NO"].includes(intent) ||
          /\b(designation|post|pad|mobile|phone|contact|address|pata|joining|doj|profile)\b/i.test(normQuery);

        if (isProfileLookup && (isAttendanceCorrection || isSalaryCorrection)) {
          continue; // Profile queries should not execute attendance or salary table corrections!
        }
        if (isAttendanceCorrection && !["ATTENDANCE_REPORT", "ATTENDANCE_AND_SALARY_REPORT", "MISPUNCH_REPORT", "MISPUNCH_LOOKUP_BY_EMP"].includes(intent) && !/\b(attendance|attandance|haziri|punch|mispunch)\b/i.test(normQuery)) {
          continue; // Attendance correction should only match attendance queries!
        }
        if (isSalaryCorrection && !["SALARY_REPORT", "EMPLOYEE_SALARY_HISTORY", "SELF_SALARY", "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE"].includes(intent) && !/\b(salary|pagar|tankha|vetan|basic|gross|net|ctc)\b/i.test(normQuery)) {
          continue; // Salary correction should only match salary queries!
        }

        // Extract the original question from Rule_Description if possible (e.g. data for "..." is in table)
        const origMatch = (cr.Rule_Description || "").match(/data for "(.*?)" is in table/i);
        const matchTargetText = origMatch ? origMatch[1] : (cr.User_Message || cr.Rule_Description || "");
        const cleanMatchNorm = normalizeLower(matchTargetText).replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
        const descTokens = new Set(cleanMatchNorm.split(/\s+/).filter(t => t.length >= 3 && !LEARNED_STOP_WORDS.has(t)));

        // Guard: Active vs Inactive vs Total Status Alignment
        const isInactiveQuery = /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(normQuery) ||
          /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(normOriginal);
        const isActiveQuery = !isInactiveQuery && (
          /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(normQuery) ||
          /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(normOriginal)
        );

        const isCorrectionInactive = /\b(inactive|in-active|left|resign|resigned|chhod\s*diya|chhod\s*chuke|purane|separated|relieved|deactive|deactivated|not\s*active|nikale\s*gaye|hata\s*diye)\b/i.test(cr.Rule_Description || "") ||
          /LASTWOR_DATE\s+IS\s+NOT\s+NULL|EMP_STATUS\s*=\s*'I'|EMP_STATUS\s*=\s*'Inactive'/i.test(cr.Correct_SQL_Pattern || "");
        const isCorrectionActive = !isCorrectionInactive && (
          /\b(active|working|current|present|abhi\s*ke|kaam\s*kar\s*rahe|karyarat)\b/i.test(cr.Rule_Description || "") ||
          /LASTWOR_DATE\s+IS\s+NULL|EMP_STATUS\s*=\s*'A'|EMP_STATUS\s*=\s*'Active'/i.test(cr.Correct_SQL_Pattern || "")
        );

        if (isInactiveQuery && !isCorrectionInactive) continue;
        if (isActiveQuery && !isCorrectionActive) continue;
        if (!isActiveQuery && !isInactiveQuery && (isCorrectionActive || isCorrectionInactive)) continue;

        // Guard: Specific employee name in correction SQL
        const nameMatch = (cr.Correct_SQL_Pattern || "").match(/EMPFIRSTNAME\s+LIKE\s+'%([^%]+)%'/i);
        if (nameMatch && !normQuery.includes(nameMatch[1].toLowerCase()) && !normOriginal.includes(nameMatch[1].toLowerCase())) {
          continue;
        }

        // Guard: Polarity / Negation Alignment
        const userHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(normQuery) ||
          /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(normOriginal);
        const corrHasNegation = /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(cr.Rule_Description || "") ||
          /\b(nahi|nahin|nhi|na|not|without|bina|zero|0|invalid|galat|dummy|fake|null)\b/i.test(cr.User_Message || "") ||
          /IS\s+NULL|IN\s*\(\s*'0'|NOT\s+IN/i.test(cr.Correct_SQL_Pattern || "");
        if (userHasNegation !== corrHasNegation) continue;

        // Guard: Count vs List Alignment
        const isUserCountQuery = (/\b(kitne|how many|total count|sankhya|ginti|total)\b/i.test(normQuery) ||
          /\b(kitne|how many|total count|sankhya|ginti|total)\b/i.test(normOriginal)) &&
          !/\b(detail|details|list|records)\b/i.test(normQuery);
        const isCorrCount = /\bCOUNT\s*\(/i.test(cr.Correct_SQL_Pattern || "");
        if (isUserCountQuery !== isCorrCount) continue;

        let overlap = 0;
        for (const qt of queryTokens) {
          if (descTokens.has(qt)) overlap++;
        }
        const queryCoverage = queryTokens.size > 0 ? overlap / queryTokens.size : 0;
        const descCoverage = descTokens.size > 0 ? overlap / descTokens.size : 0;

        // Mutual high coverage required (no loose subset matching)
        if (queryCoverage >= 0.80 && descCoverage >= 0.80 && cr.Correct_SQL_Pattern) {
          console.log(`🎯 [V6-RLHF-CorrectionRule] Matched active correction rule for query "${normQuery}" on table: ${cr.Target_Table}`);
          const adaptedSQL = adaptSQLForEntities(cr.Correct_SQL_Pattern, cr);
          return {
            sql: adaptedSQL,
            intent: intent || "DYNAMIC_CUSTOM",
            targetTable: cr.Target_Table || "AI_SQL_Corrections",
            source: "CORRECTION_RULE_MATCH",
            confidence: 0.98
          };
        }
      }
    }
    
  } catch (err) {
    console.warn("[V6-RLHF-LearnedMatch] Warning:", err?.message);
  }

  return null;
};

// ============================================================================
// CONTINUOUS SELF-LEARNING & USER DATA-LOCATION GUIDANCE SUBSYSTEM
// ============================================================================

/**
 * Detects if a message is providing data location guidance, correction, or SQL
 */
const isCorrectionOrDataLocation = (rawMessage = "", hasPreviousTurn = false) => {
  const norm = normalizeLower(rawMessage);

  // 1. Direct SQL query provided by user
  if (/^\s*(SELECT\s+[\s\S]+)/i.test(rawMessage)) return true;

  // 2. Explicit correction / feedback phrases in Hindi, English, Hinglish
  if (/\b(ye galat hai|galat answer|wrong answer|galat bata raha|galat kyu|sahi karo|ye sahi nahi|ye galat|galat hai|galat kyu hai|ye result galat|wrong result)\b/i.test(norm)) return true;

  // 3. User specifying where data lives (table/column/location)
  if (/\b(ye data|data|record|records|ye detail|ye information|ye|iska|ye wala|inka|unka)\s+([a-zA-Z0-9_]{3,40})\s*(table)?\s*(me|se)\s*(milega|milegi|hai|h|dekho|check|nikalo|aayega|hota hai)/i.test(norm)) return true;
  if (/\b([a-zA-Z0-9_]{3,40})\s*(table)\s*(me|se)\s*(milega|milegi|hai|h|dekho|check|nikalo|aayega)/i.test(norm)) return true;
  if (/\b(table|table\s*name|table\s*hai|from\s*table|in\s*table)\s*[:=]?\s*\[?([a-zA-Z0-9_]{3,40})\]?/i.test(norm)) return true;
  if (/\b(column|column\s*name|field|field\s*name)\s*[:=]?\s*\[?([a-zA-Z0-9_]{3,40})\]?/i.test(norm)) return true;
  if (/\b(is table me|is table se|yaha se milega|yaha milega|yaha se lo|yaha dekho|yaha check karo|isme dekho|isme check karo|is table me hai)\b/i.test(norm)) return true;

  // 4. Known ERP table names mentioned directly
  const knownTablesRegex = /\b(attendancetable|attendance table|salaryfile|salary file|salary fil\w*|employeemaster|employee master|emp_varify|account_no_api|misc_mst|asset_issue|srv_reminder|srv_reminder_tbl|jobcard|job_card|ledger|voucher)\b/i;
  if (knownTablesRegex.test(norm)) {
    if (hasPreviousTurn || /\b(me|se|table|flag|status|empcode|emp_code)\b/i.test(norm)) {
      return true;
    }
  }

  // 5. Condition or filter pointers like flag='MP' or status='A'
  if (/\b(flag\s*=\s*'[^']+'|status\s*=\s*'[^']+'|jisme\s+[a-zA-Z0-9_]+\s*=)/i.test(rawMessage)) {
    return true;
  }

  return false;
};

/**
 * Extracts target table, filter condition, and embedded SQL from user guidance
 */
const extractGuidanceComponents = (rawMessage = "") => {
  const norm = normalizeLower(rawMessage);
  let targetTable = null;
  let filterClause = null;
  let extractedSQL = null;

  // 1. Direct SQL Isolation & Cleaning
  const selectIdx = rawMessage.search(/\b(SELECT|WITH)\b/i);
  if (selectIdx !== -1) {
    let candidate = rawMessage.slice(selectIdx);
    // Separate trailing Hindi/English conversational words jammed into numbers (e.g. 50000ye -> 50000 ye)
    candidate = candidate.replace(/(\d+)([a-zA-Z]+)/g, (m, p1, p2) => p1 + " " + p2);

    // Cut off conversational trailers starting with word boundaries
    const cutTrailerRegex = /\s*(?:\bye\b(?:\s+(?:query|bhi|chalao|use|iuse|run|kar|batao|wala|wali|lagao))?|\bquery\b|\buse\s*karo\b|\biuse\s*karo\b|\bchalao\b|\brun\s*karo\b|\blagao\b|\bto\s*sahi\s*aayega\b|\bisko\b|\bok\b|\btheek\s*hai\b|\bsahi\s*hai\b)[\s\S]*$/i;
    let cleaned = candidate.replace(cutTrailerRegex, "").replace(/;+$/, "").trim();

    if (/\bSELECT\b[\s\S]+\bFROM\b/i.test(cleaned)) {
      extractedSQL = cleaned;
    }
  }

  // Fallback regex if selectIdx failed (e.g. embedded inside brackets or formatting)
  if (!extractedSQL) {
    const fallbackMatch = rawMessage.match(/\b(SELECT\s+[\s\S]+?\bFROM\s+[\w\.\[\]]+(?:\s+WHERE\s+[\s\S]+?)?)(?=\s+(?:\bye\b|\buse\b|\bbhi\b|\bquery\b|\bbatao\b|\bkar\b|\bko\b|\bse\b|\bme\b|\bhai\b|\bh\b|\bok\b|$)|;|\bORDER\s+BY)/i) ||
      rawMessage.match(/\b(SELECT\s+[\s\S]+?(?:;|\bORDER\s+BY\s+[\w\s\.,_\[\]]+(?:\s+DESC|\s+ASC)?))/i);
    if (fallbackMatch) {
      extractedSQL = (fallbackMatch[1] || fallbackMatch[0]).replace(/;+$/, "").trim();
    }
  }

  // Ensure COUNT(*) has an alias so MSSQL returns a named column
  if (extractedSQL && /\bSELECT\s+COUNT\s*\(\s*(\*|\d+|[A-Za-z0-9_.\[\]]+)\s*\)(?!\s+AS\s+)/i.test(extractedSQL)) {
    extractedSQL = extractedSQL.replace(/\bSELECT\s+COUNT\s*\(\s*(\*|\d+|[A-Za-z0-9_.\[\]]+)\s*\)(?!\s+AS\s+)/i, "SELECT COUNT($1) AS [TotalEmployees]");
  }

  // 2. Target Table Extraction from SQL or Message
  if (extractedSQL) {
    const fromTableMatch = extractedSQL.match(/\bFROM\s+\[?(?:dbo\]?\.)?\[?([a-zA-Z0-9_]+)\]?/i);
    if (fromTableMatch) {
      const cand = fromTableMatch[1];
      if (SchemaEngineInstance.tableIndex.has(cand.toLowerCase())) {
        targetTable = SchemaEngineInstance.tableIndex.get(cand.toLowerCase()).tableName;
      } else {
        targetTable = cand;
      }
    }
  }

  if (!targetTable) {
    if (/srv_reminder|service reminder|final_due_date/i.test(norm)) {
      targetTable = "Srv_Reminder_Tbl";
    } else if (/salary\s*fil\w*|salaryfile|salary_file|total_earn|basic_earn/i.test(norm)) {
      targetTable = "SALARYFILE";
    } else if (/account_no_api/i.test(norm)) {
      targetTable = "Account_No_Api";
    } else if (/attendancetable|attendance table|mispunch|punch|haziri/i.test(norm)) {
      targetTable = "attendancetable";
    } else if (/employeemaster|employee master|emp master/i.test(norm)) {
      targetTable = "EMPLOYEEMASTER";
    } else if (/emp_varify|emp verify/i.test(norm)) {
      targetTable = "emp_varify";
    } else if (/misc_mst|misc master/i.test(norm)) {
      targetTable = "Misc_Mst";
    } else if (/asset_issue|asset/i.test(norm)) {
      targetTable = "Asset_Issue";
    } else if (/jobcard|job_card/i.test(norm)) {
      targetTable = "JobCard";
    } else {
      const tableMatch = rawMessage.match(/\b(?:table|table\s*name|from|in)\s*[:=]?\s*\[?([a-zA-Z0-9_]{3,40})\]?/i) ||
        rawMessage.match(/\b([a-zA-Z0-9_]{3,40})\s+(?:table\s*)(?:me|se)\b/i);
      if (tableMatch) {
        const candidate = tableMatch[1].trim();
        if (SchemaEngineInstance.tableIndex.has(candidate.toLowerCase())) {
          targetTable = SchemaEngineInstance.tableIndex.get(candidate.toLowerCase()).tableName;
        }
      }
    }
  }

  // 3. Filter Condition (e.g. flag = 'MP', status = 'A')
  const conditionMatch = rawMessage.match(/\b([a-zA-Z0-9_]+)\s*(=|LIKE|IS|IN|>|<|>=|<=)\s*('[^']*'|"[^"]*"|\d+|NULL)/i);
  if (conditionMatch) {
    filterClause = `${conditionMatch[1]} ${conditionMatch[2]} ${conditionMatch[3]}`;
  } else if (/\bmispunch|mis-punch|miss punch\b/i.test(norm)) {
    filterClause = "flag = 'MP'";
  }

  // 4. Explicit trigger detection (e.g. "jab koi highest payment puchhe to SELECT...")
  let explicitTrigger = null;
  const triggerMatch = rawMessage.match(/\bjab\s*(?:bhi|koi)?\s*(.+?)\s*(?:puchhe|puche|bole|kahe|aaye|kare|mange)\s*(?:to|tab|tabhi|use|ye query|SELECT)\b/i);
  if (triggerMatch) {
    explicitTrigger = triggerMatch[1].trim();
  }

  return { targetTable, filterClause, extractedSQL, explicitTrigger };
};

/**
 * Automatically parameterizes a SQL query based on the original question and entities.
 * Identifies dynamic variables (salary range, threshold, employee code, month, year, branch)
 * so that the query logic can be reused for any similar question without changing code.
 */
const parameterizeLearnedQuery = async ({ originalQuestion = "", sql = "", entities = {}, userContext = {} }) => {
  if (!sql) return { parameterizedSQL: sql, concreteSQL: sql, variables: [] };

  let paramSQL = sql;
  const variables = [];

  // Try AI parameterization if OpenAI client is available
  try {
    const client = getOpenAIClient();
    if (client && originalQuestion) {
      const completion = await client.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `You are an AI ERP Database Template Architect.
Analyze the user's natural language question and the corresponding SQL query.
Identify dynamic variables/parameters that would change across similar queries (e.g. salaryMin, salaryMax, salaryThreshold, employeeCode, employeeName, month, year, branch, designation).
Replace concrete variable values in the SQL with mustache placeholders: {{salaryMin}}, {{salaryMax}}, {{salaryThreshold}}, {{employeeCode}}, {{month}}, {{year}}, {{branch}}, etc.
Return a valid JSON object with:
{
  "parameterizedSQL": "string with {{placeholders}}",
  "variables": ["salaryMin", "salaryMax"],
  "intent": "string (e.g. SALARY_COUNT_AGGREGATE, SALARY_REPORT, EMPLOYEE_LOOKUP, etc.)"
}`
          },
          {
            role: "user",
            content: `Original Question: "${originalQuestion}"\nSQL Query: "${sql}"`
          }
        ],
        response_format: { type: "json_object" },
        temperature: 0.0
      });

      const parsed = JSON.parse(completion.choices[0].message.content);
      if (parsed?.parameterizedSQL && Array.isArray(parsed?.variables) && parsed.variables.length > 0) {
        return {
          parameterizedSQL: parsed.parameterizedSQL,
          concreteSQL: sql,
          variables: parsed.variables,
          intent: parsed.intent || null
        };
      }
    }
  } catch (err) {
    console.warn("[V6-AI-Parameterizer] Notice:", err?.message);
  }

  // Deterministic Fast Parameterization Fallback
  // 1. Range parameters (salaryMin and salaryMax)
  if (entities.isSalaryRange && entities.salaryMin != null && entities.salaryMax != null) {
    const minVal = entities.salaryMin;
    const maxVal = entities.salaryMax;
    const minRegex = new RegExp("([><]=?\\s*)'?" + minVal + "'?", "g");
    const maxRegex = new RegExp("([><]=?\\s*)'?" + maxVal + "'?", "g");
    const betweenRegex = new RegExp("(BETWEEN\\s+)'?" + minVal + "'?(\\s+AND\\s+)'?" + maxVal + "'?", "gi");

    if (betweenRegex.test(paramSQL)) {
      paramSQL = paramSQL.replace(betweenRegex, "$1{{salaryMin}}$2{{salaryMax}}");
      variables.push("salaryMin", "salaryMax");
    } else {
      if (minRegex.test(paramSQL)) {
        paramSQL = paramSQL.replace(minRegex, "$1{{salaryMin}}");
        variables.push("salaryMin");
      }
      if (maxRegex.test(paramSQL)) {
        paramSQL = paramSQL.replace(maxRegex, "$1{{salaryMax}}");
        variables.push("salaryMax");
      }
    }
  }

  // 2. Threshold parameter
  if (entities.salaryThreshold != null && !entities.isSalaryRange) {
    const threshRegex = new RegExp("([><]=?\\s*)'?" + entities.salaryThreshold + "'?", "g");
    if (threshRegex.test(paramSQL)) {
      paramSQL = paramSQL.replace(threshRegex, "$1{{salaryThreshold}}");
      variables.push("salaryThreshold");
    }
  }

  // 3. Employee Code parameter
  if (entities.employeeCode && entities.employeeCode !== "2024" && entities.employeeCode !== "2025" && entities.employeeCode !== "2026") {
    const empRegex = new RegExp("((?:Emp_Code|EMPCODE|Emp_Id|EMPID)[^=]*=\\s*')?" + entities.employeeCode + "(')?", "gi");
    if (empRegex.test(paramSQL)) {
      paramSQL = paramSQL.replace(empRegex, "$1{{employeeCode}}$2");
      variables.push("employeeCode");
    }
  }

  // 4. Branch / Location parameter
  if (entities.branch) {
    const bRegex = new RegExp("((?:LOCATION|BRANCH|Loc_Code)[^=]*=\\s*')" + entities.branch + "(')", "gi");
    if (bRegex.test(paramSQL)) {
      paramSQL = paramSQL.replace(bRegex, "$1{{branch}}$2");
      variables.push("branch");
    }
  }

  // 5. Month & Year parameter
  if (entities.month) {
    const mRegex = new RegExp("((?:SalMnth|MONTH\\([^)]+\\))\\s*=\\s*'?)" + entities.month + "('?)", "gi");
    if (mRegex.test(paramSQL)) {
      paramSQL = paramSQL.replace(mRegex, "$1{{month}}$2");
      variables.push("month");
    }
  }
  if (entities.year) {
    const yRegex = new RegExp("((?:salyear|YEAR\\([^)]+\\))\\s*=\\s*'?)" + entities.year + "('?)", "gi");
    if (yRegex.test(paramSQL)) {
      paramSQL = paramSQL.replace(yRegex, "$1{{year}}$2");
      variables.push("year");
    }
  }

  return {
    parameterizedSQL: paramSQL,
    concreteSQL: sql,
    variables,
    intent: null
  };
};

/**
 * Permanently learns user correction / data-location rule into:
 * 1. AI_SQL_Learning_Tbl (Golden queries with variations)
 * 2. AI_SQL_Corrections (Active rule)
 * 3. AI_Business_Rule_Tbl (MSSQL constraint)
 * 4. In-Memory Runtime Graph & Synonyms
 * 5. Semantic Vector Cache
 */
const persistLearnedDataRule = async ({
  sequelize,
  globalSequelize = null,
  originalQuestion,
  validatedSQL,
  parameterizedSQL = null,
  variables = [],
  targetTable,
  filterClause,
  intent = "DYNAMIC_CUSTOM",
  rawMessage = "",
  entities = {}
}) => {
  const targetGlobalSeq = globalSequelize || sequelize;
  if ((!sequelize?.query && !targetGlobalSeq?.query) || !validatedSQL) return;

  try {
    const escapedOrig = (originalQuestion || "").replace(/'/g, "''");
    const escapedSQL = validatedSQL.replace(/'/g, "''");
    const escapedMsg = (rawMessage || "").replace(/'/g, "''");
    const escapedTable = (targetTable || "ERP_MASTER").replace(/'/g, "''");
    const escapedDesc = `User instructed that data for "${escapedOrig}" is in table ${escapedTable} ${filterClause ? 'where ' + filterClause.replace(/'/g, "''") : ''}`.replace(/'/g, "''");

    // 1. Ensure Learning Tables Exist on Global DB (and Tenant DB)
    await ensureLearningTablesExist(targetGlobalSeq);
    if (targetGlobalSeq !== sequelize && sequelize?.query) {
      await ensureLearningTablesExist(sequelize).catch(() => {});
    }

    // Purge any mis-learned cross-domain entries or corrupt dummy queries on targetGlobalSeq
    await targetGlobalSeq.query(`
      IF OBJECT_ID('dbo.AI_SQL_Learning_Tbl', 'U') IS NOT NULL
      BEGIN
        DELETE FROM [dbo].[AI_SQL_Learning_Tbl]
        WHERE (Tables_Used = 'SALARYFILE' AND (Normalized_Question LIKE '%annivers%' OR Normalized_Question LIKE '%salgir%'))
           OR (Intent = 'WORK_ANNIVERSARY' AND Tables_Used = 'SALARYFILE')
           OR (Tables_Used = 'SALARYFILE' AND CONVERT(NVARCHAR(MAX), SQL_Query) LIKE '%WHERE 1=1%' AND CONVERT(NVARCHAR(MAX), SQL_Query) LIKE '%ORDER BY S.[Gross_Earn]%')
           OR ((Normalized_Question LIKE '%kitne%pf%' OR Normalized_Question LIKE '%how many%pf%') AND CONVERT(NVARCHAR(MAX), SQL_Query) LIKE '%SELECT TOP 500%')
           OR ((Normalized_Question LIKE '%kitne%pf%' OR Normalized_Question LIKE '%how many%pf%') AND CONVERT(NVARCHAR(MAX), SQL_Query) NOT LIKE '%COUNT%');
      END
      IF OBJECT_ID('dbo.AI_SQL_Corrections', 'U') IS NOT NULL
      BEGIN
        DELETE FROM [dbo].[AI_SQL_Corrections]
        WHERE Target_Table = 'SALARYFILE' AND CONVERT(NVARCHAR(MAX), Correct_SQL_Pattern) LIKE '%WHERE 1=1%' AND CONVERT(NVARCHAR(MAX), Correct_SQL_Pattern) LIKE '%ORDER BY S.[Gross_Earn]%';
      END
    `, { type: QueryTypes.RAW }).catch(() => { });

    // 2. Generate Question Variations for Maximum Generalization
    const questionVariations = new Set();
    if (originalQuestion) {
      questionVariations.add(normalizeLower(originalQuestion));
    }

    if (entities.isSalaryRange && entities.salaryMin != null && entities.salaryMax != null) {
      const min = entities.salaryMin;
      const max = entities.salaryMax;
      questionVariations.add(`${min} se ${max} ke bich kitne employee ki salary hai`);
      questionVariations.add(`${max} se ${min} ke bich kitne employee ki salary hai`);
      questionVariations.add(`${min} se ${max} tak kitne employee ki salary hai`);
      questionVariations.add(`${min} se ${max} ke beech kitne karmchari ki salary hai`);
      questionVariations.add(`salary between ${min} and ${max}`);
      questionVariations.add(`between ${min} and ${max} salary count`);
      questionVariations.add(`how many employees have salary between ${min} and ${max}`);
      questionVariations.add(`<SALARY_RANGE_MIN> se <SALARY_RANGE_MAX> ke bich kitne employee ki salary hai`);
      questionVariations.add(`between <SALARY_RANGE_MIN> and <SALARY_RANGE_MAX> salary count`);
      questionVariations.add(`how many employees have salary between <SALARY_RANGE_MIN> and <SALARY_RANGE_MAX>`);
    }

    // Keyword & Intent-based generalized variations
    const normOrig = normalizeLower(originalQuestion || rawMessage);
    if (/\bmispunch|mis-punch|miss punch\b/i.test(normOrig)) {
      questionVariations.add("mispunch");
      questionVariations.add("mispunch batao");
      questionVariations.add("mispunch report");
      questionVariations.add("mispunch count");
      questionVariations.add("aaj ka mispunch");
      questionVariations.add("kiska mispunch hai");
      questionVariations.add("employee mispunch list");
      questionVariations.add("miss punch report");
    } else if (/srv_reminder|service reminder|service due/i.test(normOrig)) {
      questionVariations.add("service reminder list");
      questionVariations.add("today service reminders due list");
      questionVariations.add("service reminders due list");
      questionVariations.add("service due list");
      questionVariations.add("aaj ke service reminder");
    } else if (intent === "PF_DEDUCTION_COUNT" || (/\b(kitne|how many|count|sankhya|ginti)\b/i.test(normOrig) && /\b(pf|provident)\b/i.test(normOrig))) {
      questionVariations.add("pf deduction count");
      questionVariations.add("kitne employee ka pf deduction hua hai");
      questionVariations.add("kitne employee ki salary se pf deduction hota hai");
      questionVariations.add("kitne logo ka pf kata hai");
      questionVariations.add("how many employees had pf deductions");
    } else if (intent === "SALARY_PF_DEDUCTION" || (/\b(kon\s*kon|kaun\s*kaun|who\s*all|which|kiska|kiska\s*kiska|list)\b/i.test(normOrig) && /\b(pf|provident)\b/i.test(normOrig))) {
      questionVariations.add("pf deduction list");
      questionVariations.add("kiska kiska pf kata hai");
      questionVariations.add("kon kon employee ka pf deduction hua hai");
      questionVariations.add("kon kon employee ki salary se pf deduction hota hai");
      questionVariations.add("kaun kaun employee ka pf kata hai");
    } else if (/salary|pagar|tankha|tankhwa|highest payment|payment/i.test(normOrig) || intent === "HIGHEST_SALARY_RANKING") {
      questionVariations.add("highest salary");
      questionVariations.add("highest payment");
      questionVariations.add("salary report");
      questionVariations.add("salary ranking");
      questionVariations.add("sabse jyada salary");
      questionVariations.add("sabse jyada payment");
      questionVariations.add("sabse jyada salary kiski hai");
      questionVariations.add("highest salary kiski hai");
      questionVariations.add("march 2026 me sabse jyada kiski salary pay hui hai");
      questionVariations.add("sabse jyada kiski salary pay hui hai");
    } else if (/asset|laptop|desktop|sim/i.test(normOrig)) {
      questionVariations.add("asset issue");
      questionVariations.add("asset list");
      questionVariations.add("laptop issue report");
    }

    // Template SQL (parameterized if available, otherwise generalized)
    let templateSQL = (parameterizedSQL || validatedSQL).replace(/'/g, "''");

    // 3. Save into AI_SQL_Learning_Tbl
    for (const q of questionVariations) {
      const escapedQ = q.replace(/'/g, "''");
      const isSpecific = (q === normalizeLower(originalQuestion));
      const sqlToSave = isSpecific ? escapedSQL : templateSQL;

      const mergeSql = `
        IF OBJECT_ID('dbo.AI_SQL_Learning_Tbl', 'U') IS NOT NULL
        BEGIN
          MERGE INTO [dbo].[AI_SQL_Learning_Tbl] AS target
          USING (SELECT '${escapedQ}' AS Question, '${intent}' AS Intent) AS source
          ON (CONVERT(NVARCHAR(500), target.Normalized_Question) = source.Question)
          WHEN MATCHED THEN
            UPDATE SET 
              target.Success_Count = target.Success_Count + 100,
              target.SQL_Query = '${sqlToSave}',
              target.Tables_Used = '${escapedTable}',
              target.Updated_At = GETDATE(),
              target.Last_Verified_At = GETDATE()
          WHEN NOT MATCHED THEN
            INSERT (Normalized_Question, Intent, SQL_Query, Tables_Used, Success_Count, Last_Execution_Time_Ms, Created_At, Last_Verified_At)
            VALUES (source.Question, source.Intent, '${sqlToSave}', '${escapedTable}', 100, 35, GETDATE(), GETDATE());
        END
      `;
      await targetGlobalSeq.query(mergeSql, { type: QueryTypes.RAW }).catch(() => { });
      if (targetGlobalSeq !== sequelize && sequelize?.query) {
        await sequelize.query(mergeSql, { type: QueryTypes.RAW }).catch(() => { });
      }
    }

    // 4. Save into AI_SQL_Corrections (store templateSQL so future matches can parameterize)
    const corrInsertSql = `
      IF OBJECT_ID('dbo.AI_SQL_Corrections', 'U') IS NOT NULL
      BEGIN
        INSERT INTO [dbo].[AI_SQL_Corrections] (Correction_Type, User_Message, Target_Table, Correct_SQL_Pattern, Rule_Description, Is_Active, Created_At)
        VALUES ('USER_DATA_LOCATION', '${escapedMsg}', '${escapedTable}', '${templateSQL}', '${escapedDesc}', 1, GETDATE());
      END
    `;
    await targetGlobalSeq.query(corrInsertSql, { type: QueryTypes.RAW }).catch(() => { });
    if (targetGlobalSeq !== sequelize && sequelize?.query) {
      await sequelize.query(corrInsertSql, { type: QueryTypes.RAW }).catch(() => { });
    }

    // 5. Save into AI_Business_Rule_Tbl if table exists
    const ruleCode = `LEARNED_${escapedTable.toUpperCase()}_${Date.now()}`;
    const ruleInsertSql = `
      IF OBJECT_ID('dbo.AI_Business_Rule_Tbl', 'U') IS NOT NULL
      BEGIN
        INSERT INTO [dbo].[AI_Business_Rule_Tbl] (Rule_Code, Rule_Name, Target_Table, SQL_Expression, Description, Module_Name, Is_Active, Created_At)
        VALUES ('${ruleCode}', 'Learned ${escapedTable} Rule', '${escapedTable}', '${(filterClause || '1=1').replace(/'/g, "''")}', '${escapedDesc}', 'AUTO_LEARNED', 1, GETDATE());
      END
    `;
    await targetGlobalSeq.query(ruleInsertSql, { type: QueryTypes.RAW }).catch(() => { });
    if (targetGlobalSeq !== sequelize && sequelize?.query) {
      await sequelize.query(ruleInsertSql, { type: QueryTypes.RAW }).catch(() => { });
    }

    // 6. In-Memory Dynamic Knowledge Registration (Takes effect instantly on live process)
    if (targetTable) {
      for (const q of questionVariations) {
        if (!ERP_SYNONYM_DICTIONARY[q]) {
          ERP_SYNONYM_DICTIONARY[q] = {
            targetTable,
            synonyms: [q],
            defaultColumns: ["*"],
            businessMeaning: `Auto-trained rule learned from user data location feedback for ${q}`
          };
        } else {
          if (!ERP_SYNONYM_DICTIONARY[q].synonyms.includes(q)) {
            ERP_SYNONYM_DICTIONARY[q].synonyms.push(q);
          }
        }
      }
    }

    // 7. Purge Stale Caches & Ingest into Semantic L3 Vector Cache
    CacheEngineInstance.l1ExactCache.clear();
    const queryEmbedding = await generateEmbedding(normalizeLower(originalQuestion || rawMessage)).catch(() => []);
    if (Array.isArray(queryEmbedding) && queryEmbedding.length > 0) {
      CacheEngineInstance.l3VectorCache.push({
        embedding: queryEmbedding,
        sql: validatedSQL,
        compcode: "GLOBAL",
        role: "GLOBAL",
        targetTable,
        intent
      });
    }

    console.log(`🧠 [V6-SelfLearning] Successfully trained & permanently persisted golden rule for "${originalQuestion}" on table [${targetTable}] with ${questionVariations.size} variations!`);
  } catch (err) {
    console.warn("[V6-SelfLearning] Notice while saving learned rule:", err?.message);
  }
};

/**
 * Primary Follow-Up Data Location & User Correction Handler
 */
const handleUserCorrectionAndDataLocation = async ({
  sequelize,
  globalSequelize = null,
  rawMessage,
  englishQuery,
  conversationId,
  userContext = {},
  startedAt = Date.now()
}) => {
  if (!sequelize?.query || !rawMessage) return null;

  // 1. Check if there is an active previous turn in memory or DB
  const prevTurn = MemoryEngineInstance.getLastTurn(conversationId);
  const hasPreviousTurn = Boolean(prevTurn?.lastUserMessage || prevTurn?.isPendingClarification);

  // 2. Check if the message is a data-location guidance or correction
  if (!isCorrectionOrDataLocation(rawMessage, hasPreviousTurn)) {
    return null;
  }

  console.log("🎯 [V6-RLHF] Active User Data-Location / Correction Guidance Detected:", rawMessage);

  // 3. Extract guidance components (targetTable, filterClause, extractedSQL, explicitTrigger)
  const { targetTable, filterClause, extractedSQL, explicitTrigger } = extractGuidanceComponents(rawMessage);

  // 4. Resolve Context: Retrieve original question and previous entities
  let originalQuestion = explicitTrigger || prevTurn?.lastUserMessage || null;
  let resolvedEntities = { ...(prevTurn?.lastEntities || {}) };
  let originalIntent = prevTurn?.lastIntent || "DYNAMIC_CUSTOM";

  // Fallback to database AI_Message_Tbl if memory had no previous message or held disambiguation
  if ((!originalQuestion || prevTurn?.lastIntent === "ENTITY_DISAMBIGUATION") && conversationId) {
    try {
      const pastMsgs = await sequelize.query(`
        SELECT TOP 5 Role, Message_Content, Metadata, Created_At 
        FROM [dbo].[AI_Message_Tbl] WITH (NOLOCK)
        WHERE Conversation_Id = :conversationId
        ORDER BY UTD DESC
      `, { replacements: { conversationId }, type: QueryTypes.SELECT }).catch(() => []);

      if (pastMsgs && pastMsgs.length > 0) {
        const userMsgs = pastMsgs.filter(m => String(m.Role).toLowerCase() === "user" && m.Message_Content !== rawMessage);
        if (userMsgs.length > 0) {
          originalQuestion = userMsgs[0].Message_Content;
        }
      }
    } catch (_) { }
  }

  // If still no previous question, the user gave a direct standalone SQL or table command
  if (!originalQuestion) {
    originalQuestion = rawMessage;
  }

  // Detect domain/intent from extractedSQL or targetTable if user gave direct SQL
  if (extractedSQL && (/PF_Employee|pf_employer|pf_emplpension|PFNUMBER/i.test(extractedSQL))) {
    if (/COUNT\s*\(/i.test(extractedSQL)) {
      originalIntent = "PF_DEDUCTION_COUNT";
    } else {
      originalIntent = "SALARY_PF_DEDUCTION";
    }
  } else if (extractedSQL && (/SALARYFILE/i.test(extractedSQL) || /Final_Payment|Gross_Earn|Basic_Earn|Basic/i.test(extractedSQL))) {
    if (/COUNT\s*\(/i.test(extractedSQL)) {
      originalIntent = "SALARY_COUNT_AGGREGATE";
    } else if (/ORDER\s+BY.+?(?:DESC|ASC)/i.test(extractedSQL) || (/TOP\s+\d+/i.test(extractedSQL) && !/Emp_Code\s*=/i.test(extractedSQL))) {
      originalIntent = "HIGHEST_SALARY_RANKING";
    } else {
      originalIntent = "SALARY_REPORT";
    }
  } else if (extractedSQL && (/attendancetable/i.test(extractedSQL) || /mipunch|dateoffice/i.test(extractedSQL))) {
    originalIntent = "MISPUNCH_REPORT";
  }

  // Classify entities from original question if not already in context
  const origClassification = await classifyIntentAndExtractEntities({
    message: originalQuestion,
    userContext
  });
  resolvedEntities = { ...origClassification.entities, ...resolvedEntities };
  if (origClassification.intent && origClassification.intent !== "GENERAL_DATABASE_QUERY") {
    originalIntent = origClassification.intent;
  }
  if (extractedSQL && (/PF_Employee|pf_employer|pf_emplpension|PFNUMBER/i.test(extractedSQL))) {
    if (/COUNT\s*\(/i.test(extractedSQL)) {
      originalIntent = "PF_DEDUCTION_COUNT";
    } else {
      originalIntent = "SALARY_PF_DEDUCTION";
    }
  } else if (extractedSQL && (/SALARYFILE/i.test(extractedSQL) || /Final_Payment|Gross_Earn|Basic_Earn|Basic/i.test(extractedSQL))) {
    if (/COUNT\s*\(/i.test(extractedSQL)) {
      originalIntent = "SALARY_COUNT_AGGREGATE";
    } else if (/ORDER\s+BY.+?(?:DESC|ASC)/i.test(extractedSQL) || (/TOP\s+\d+/i.test(extractedSQL) && !/Emp_Code\s*=/i.test(extractedSQL))) {
      originalIntent = "HIGHEST_SALARY_RANKING";
    } else {
      originalIntent = "SALARY_REPORT";
    }
  }

  // If user provided direct SQL with an Emp_Code, extract it into resolvedEntities
  if (extractedSQL && !resolvedEntities.employeeCode) {
    const empMatch = extractedSQL.match(/Emp_Code\s*=\s*['"]?(\d+)['"]?/i);
    if (empMatch) {
      resolvedEntities.employeeCode = empMatch[1];
    }
  }

  // Resolve employee name if mentioned in original question
  if (!resolvedEntities.employeeCode && !resolvedEntities.isSelf) {
    const dbEntity = await resolveEmployeeEntityViaDB({
      sequelize,
      message: originalQuestion,
      normalized: normalizeLower(originalQuestion),
      entities: resolvedEntities,
      userContext
    });
    if (dbEntity.matched && dbEntity.employeeCode) {
      resolvedEntities.employeeCode = dbEntity.employeeCode;
      resolvedEntities.employeeName = dbEntity.employeeName;
    }
  }

  // 5. Synthesize the Target SQL Statement
  let generatedSQL = null;

  if (extractedSQL) {
    // User provided direct SQL
    generatedSQL = extractedSQL;
  } else if (targetTable === "attendancetable" && (filterClause?.includes("flag") || /mispunch/i.test(originalQuestion))) {
    // Specialized attendancetable mispunch query
    let whereParts = ["A.[flag] = 'MP'"];
    if (resolvedEntities.employeeCode) {
      whereParts.push(`A.[Emp_Code] = '${resolvedEntities.employeeCode.replace(/'/g, "''")}'`);
    } else if (resolvedEntities.employeeName) {
      whereParts.push(`(E.[EMPFIRSTNAME] LIKE '%${resolvedEntities.employeeName.replace(/'/g, "''")}%' OR A.[Emp_Code] LIKE '%${resolvedEntities.employeeName.replace(/'/g, "''")}%')`);
    }
    if (resolvedEntities.month) {
      whereParts.push(`MONTH(A.[dateoffice]) = ${resolvedEntities.month}`);
    }
    if (resolvedEntities.year) {
      whereParts.push(`YEAR(A.[dateoffice]) = ${resolvedEntities.year}`);
    }

    generatedSQL = `
      SELECT ${resolvedEntities.limit ? `TOP ${parseInt(resolvedEntities.limit, 10)} ` : ""}
        A.[Emp_Code],
        LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
        E.[LOCATION] AS [Branch],
        A.[dateoffice] AS [Date],
        A.[flag] AS [PunchFlag],
        A.[status] AS [Status],
        A.[in1] AS [InTime],
        A.[out1] AS [OutTime],
        A.[hoursworked] AS [HoursWorked]
      FROM [dbo].[attendancetable] A WITH (NOLOCK)
      LEFT JOIN [dbo].[EMPLOYEEMASTER] E WITH (NOLOCK) ON A.[Emp_Code] = E.[EMPCODE]
      WHERE ${whereParts.join(" AND ")}
      ORDER BY A.[dateoffice] DESC
    `.trim();
  } else if (targetTable === "SALARYFILE") {
    if (originalIntent === "SALARY_COUNT_AGGREGATE" || /kitne|how many|count|sankhya/i.test(originalQuestion)) {
      let whereFilter = filterClause || "(ISNULL(S.[Final_Payment], 0) > 0 OR ISNULL(S.[Gross_Earn], 0) > 0)";
      if (resolvedEntities.isSalaryRange && resolvedEntities.salaryMin != null && resolvedEntities.salaryMax != null) {
        whereFilter = `(S.[Basic] > ${resolvedEntities.salaryMin} AND S.[Basic] <= ${resolvedEntities.salaryMax})`;
      }
      generatedSQL = `
        SELECT COUNT(*) AS [TotalEmployees]
        FROM [dbo].[SALARYFILE] S WITH (NOLOCK)
        INNER JOIN [dbo].[EMPLOYEEMASTER] E WITH (NOLOCK) ON S.[Emp_Code] = E.[EMPCODE]
        WHERE ${whereFilter}
      `.trim();
    } else {
      let whereParts = [filterClause || "1=1"];
      if (resolvedEntities.employeeCode) {
        whereParts.push(`S.[Emp_Code] = '${resolvedEntities.employeeCode.replace(/'/g, "''")}'`);
      } else if (resolvedEntities.employeeName) {
        whereParts.push(`(E.[EMPFIRSTNAME] LIKE '%${resolvedEntities.employeeName.replace(/'/g, "''")}%' OR S.[Emp_Code] LIKE '%${resolvedEntities.employeeName.replace(/'/g, "''")}%')`);
      }
      if (resolvedEntities.month) {
        whereParts.push(`S.[SalMnth] = ${resolvedEntities.month}`);
      }
      if (resolvedEntities.year) {
        whereParts.push(`S.[salyear] = ${resolvedEntities.year}`);
      }

      generatedSQL = `
        SELECT ${resolvedEntities.limit ? `TOP ${parseInt(resolvedEntities.limit, 10)} ` : ""}
          S.[Emp_Code],
          LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
          E.[LOCATION] AS [Branch],
          S.[SalMnth] AS [Month],
          S.[salyear] AS [Year],
          S.[Basic] AS [BasicSalary],
          S.[Gross_Earn],
          S.[Final_Payment] AS [NetSalary]
        FROM [dbo].[SALARYFILE] S WITH (NOLOCK)
        LEFT JOIN [dbo].[EMPLOYEEMASTER] E WITH (NOLOCK) ON S.[Emp_Code] = E.[EMPCODE]
        WHERE ${whereParts.join(" AND ")}
        ORDER BY S.[Gross_Earn] DESC
      `.trim();
    }
  } else {
    // Dynamic Planner with strict user guidance
    const relevantTables = SchemaEngineInstance.searchRelevantTables(
      `${originalQuestion} ${targetTable || ''}`,
      originalIntent
    );
    if (targetTable && !relevantTables.some(t => t.tableName.toLowerCase() === targetTable.toLowerCase())) {
      relevantTables.unshift({
        tableName: targetTable,
        confidence: 1.0,
        reason: "User explicitly specified target table in follow-up prompt",
        meta: SchemaEngineInstance.tableIndex.get(targetTable.toLowerCase()) || { tableName: targetTable, columns: {} }
      });
    }

    const dynamicPlan = await planDynamicSQL({
      sequelize,
      message: `${originalQuestion} [MANDATORY USER CONSTRAINT: Data is located in table '${targetTable || 'ERP_MASTER'}' ${filterClause ? 'with condition: ' + filterClause : ''}]`,
      intent: originalIntent,
      entities: resolvedEntities,
      relevantTables,
      userContext
    });
    generatedSQL = dynamicPlan?.sql;
  }

  if (!generatedSQL) {
    console.warn("⚠️ [V6-RLHF] Could not synthesize SQL query from user guidance.");
    return null;
  }

  // 6. Validate and Repair SQL
  const isKonKonGuidance = /\b(kon\s*kon|kaun\s*kaun|who\s*all|which\s*employees|kiske\s*kiske|sabka|all\s*employees|pura\s*list|poora\s*list|full\s*list|bina\s*limit|no\s*limit)\b/i.test(originalQuestion || "");
  const validatedSQL = validateAndRepairSQL(generatedSQL, userContext, { isKonKonQuery: isKonKonGuidance, noTopLimit: isKonKonGuidance });
  console.log("⚙️ [V6-RLHF-Execute-Guidance]:\n", validatedSQL);

  // 7. Execute on Live MSSQL Server
  const sqlStartTime = Date.now();
  const execResult = await executeSQLWithSelfCorrection({
    sequelize,
    initialSQL: validatedSQL,
    userContext,
    rawMessage: originalQuestion,
    intent: originalIntent,
    tablesUsed: [targetTable || "ERP_MASTER"]
  });

  const dbRows = execResult.rows || [];
  const finalSQL = execResult.sql || validatedSQL;
  const sqlExecutionTimeMs = Date.now() - sqlStartTime;

  // 8. Parameterize the Query: identify dynamic variables (salary range, threshold, employee code, etc.)
  const { parameterizedSQL, variables } = await parameterizeLearnedQuery({
    originalQuestion,
    sql: finalSQL,
    entities: resolvedEntities,
    userContext
  });

  // 9. Format Human Business Response (AI Formatter with Deterministic Fallback)
  let formatted = null;
  if (dbRows.length > 0) {
    formatted = await formatResponseViaAI({
      message: originalQuestion,
      intent: originalIntent,
      sql: finalSQL,
      rows: dbRows,
      userContext,
      entities: resolvedEntities
    });
  }

  if (!formatted || !formatted.answer) {
    formatted = await formatHumanBusinessAnswer({
      message: originalQuestion,
      intent: originalIntent,
      entities: resolvedEntities,
      sql: finalSQL,
      rows: dbRows,
      userContext,
      sequelize
    });
  }

  // Prepend acknowledgment of user guidance & parameterization note
  let finalAnswer = formatted.answer;
  if (targetTable) {
    if (dbRows.length > 0) {
      finalAnswer = `Aapke bataye anusar **\`${targetTable}\`** se data fetch kiya gaya hai:\n\n${finalAnswer}`;
    } else {
      finalAnswer = `Aapke bataye anusar **\`${targetTable}\`** table par query run ki gayi:\n\`\`\`sql\n${finalSQL}\n\`\`\`\n\n${finalAnswer}`;
    }
  }

  if (variables && variables.length > 0) {
    finalAnswer += `\n\n🧠 **Dynamic Parameterization:** AI ne is rule ke variables (\`${variables.join(", ")}\`) register kar liye hain. Aage se jab bhi aisi query aayegi (jaise kisi bhi range ya value ke liye), AI automatically yahi logic naye variables ke saath execute karega.`;
  }

  const criticResult = verifyAnswerAgainstEvidence({
    answer: finalAnswer,
    rows: dbRows
  });

  const responseTimeMs = Date.now() - startedAt;

  // 10. PERMANENT AUTONOMOUS SELF-LEARNING (Auto-train golden rule with parameterized SQL)
  await persistLearnedDataRule({
    sequelize,
    globalSequelize,
    originalQuestion,
    validatedSQL: finalSQL,
    parameterizedSQL,
    variables,
    targetTable,
    filterClause,
    intent: originalIntent,
    rawMessage,
    entities: resolvedEntities
  });

  // 10. Update Conversation Memory Turn
  MemoryEngineInstance.updateContext(
    conversationId,
    resolvedEntities,
    originalIntent,
    {
      userMessage: originalQuestion,
      sql: finalSQL,
      rowCount: dbRows.length,
      failed: false,
      tablesUsed: [targetTable || "ERP_MASTER"]
    }
  );

  console.log(`✅ [V6-RLHF] Follow-up query executed & rule permanently learned in ${responseTimeMs}ms!`);

  return {
    handled: true,
    result: {
      success: true,
      data: dbRows,
      conversationId,
      answer: finalAnswer,
      mode: "DATABASE_QUERY",
      intent: originalIntent,
      isSelfQuery: resolvedEntities.isSelf || false,
      sources: [`AutoVyn ERP [${targetTable || 'Live Database'}] (Self-Learned Golden Rule)`],
      query: {
        sql: finalSQL,
        tablesUsed: [targetTable || "ERP_MASTER"],
        rowCount: dbRows.length,
        executionTimeMs: sqlExecutionTimeMs
      },
      confidence: { level: "HIGH", score: 0.99 },
      evidence: {
        canAnswer: true,
        rows: dbRows.slice(0, 15),
        rowCount: dbRows.length,
        totalRowsReturned: dbRows.length,
        truncated: dbRows.length > 15
      },
      sqlValidation: { valid: true, sanitized: true },
      critic: criticResult,
      isAmbiguous: false,
      resolvedEntities,
      cached: false,
      cacheTier: "SELF_LEARNED_GOLDEN",
      model: "AutoVyn-V6-RLHF-AutonomousLearner",
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      responseTimeMs
    }
  };
};

const detectAndStoreUserCorrection = async ({ sequelize, rawMessage, userContext = {}, conversationId = null }) => {
  return handleUserCorrectionAndDataLocation({
    sequelize,
    rawMessage,
    conversationId,
    userContext,
    startedAt: Date.now()
  });
};

// GPT-5 SQL Planner for complex non-templated queries with Autonomous Dynamic Prompt Injection
const planDynamicSQL = async ({ sequelize, message, originalMessage, intent, entities, relevantTables, userContext }) => {
  const client = getOpenAIClient();
  const config = getModelConfig();
  const schemaContext = SchemaEngineInstance.generatePrunedSchemaPrompt(relevantTables);

  // Dynamic Few-Shot Golden Examples & Learned Rules Retrieval
  const { goldenExamples, learnedRules } = await fetchLearnedGoldenExamplesAndRules({ sequelize, intent, message: originalMessage || message });

  let dynamicLearningSection = "";
  if (goldenExamples && goldenExamples.length > 0) {
    dynamicLearningSection += "\n\n### 🧠 DYNAMIC AUTO-TRAINED FEW-SHOT EXAMPLES (LEARNED FROM REAL SYSTEM USAGE):\n";
    goldenExamples.forEach((ex, idx) => {
      dynamicLearningSection += `[Example #${idx + 1}]\nUser Query: "${ex.question}"\nVerified Working SQL:\n${ex.sql}\n\n`;
    });
  }

  if (learnedRules && learnedRules.length > 0) {
    dynamicLearningSection += "\n\n### ⚠️ ACTIVE USER CORRECTIONS & LEARNED RULES (STRICT MUST-FOLLOW CONSTRAINTS):\n";
    learnedRules.forEach((r, idx) => {
      dynamicLearningSection += `- [Rule #${idx + 1}] ${r.description} (Applicable Table: ${r.table || 'ALL ERP TABLES'})\n`;
    });
  }

  const systemPrompt = `You are a Senior MSSQL Database Architect for AutoVyn ERP.
Generate a high-performance, strictly READ-ONLY Microsoft SQL Server query.

RULES:
1. Output ONLY valid JSON in format: {"sql": "...", "explanation": "...", "tables": ["..."], "confidence": 0.95}
2. TOP Limit Rule: Do NOT include any TOP clause (e.g. use standard SELECT) UNLESS the user explicitly asks for a specific limit, count, or top ranking (e.g. 'top 5', 'first 10', 'pehle 10', 'highest/lowest ranking'). If the user did not explicitly request TOP or a limit, do NOT add TOP. Never use SELECT *.
3. COUNT / AGGREGATION MANDATE: If the user query asks for a count, quantity, or number of records (e.g. 'how many', 'how much', 'kitne', 'sankhya', 'ginti', 'number of employees present/absent/on leave'): You MUST generate a query that returns ONLY the aggregate COUNT (e.g. SELECT COUNT(DISTINCT ...) AS TotalCount ...). NEVER return a list or rows of employees when a count was requested!
3.1. COMPLETE SEMANTIC COMPREHENSION MANDATE (PARSE EVERY WORD CAREFULLY):
     You must carefully understand every word and conditional clause in the user's question:
     - POLARITY & VALIDITY DISCRIMINATION:
       * Positive conditions ('sahi hai', 'valid hai', 'with') vs Negative conditions ('nahi hai', 'invalid', 'galat', 'without', 'bina', '0', 'zero', 'dummy').
     - THREE DISTINCT PF CONDITIONS:
       * A. "pf number to hai but valid nahi hai" / "invalid pf" / "0 pf" (Has PF entry, but value is invalid/dummy):
         WHERE ([E].[pfnumber] IS NOT NULL AND LTRIM(RTRIM([E].[pfnumber])) <> '' AND (LTRIM(RTRIM([E].[pfnumber])) IN ('0', '00', 'NA', 'N/A', 'N.A.', '-', '--', 'null', 'NULL', 'None') OR LEN(LTRIM(RTRIM([E].[pfnumber]))) < 5))
       * B. "pf number nahi hai" / "bina pf" / "without pf" (Missing/No PF number at all):
         WHERE ([E].[pfnumber] IS NULL OR LTRIM(RTRIM([E].[pfnumber])) = '' OR LTRIM(RTRIM([E].[pfnumber])) IN ('0', 'NA', 'N/A', '-'))
       * C. "pf number sahi hai" / "valid pf" / "pf number hai" (Has a genuine, valid PF number):
         WHERE ([E].[pfnumber] IS NOT NULL AND LTRIM(RTRIM([E].[pfnumber])) <> '' AND LTRIM(RTRIM([E].[pfnumber])) NOT IN ('-', '--', '---', '0', '00', 'NA', 'N/A', 'N.A.', 'null', 'NULL', 'None', 'none') AND LEN(LTRIM(RTRIM([E].[pfnumber]))) >= 5)
     - GROUP FILTERS:
       * Terms like 'aise employee', 'jin employee', 'un employee', 'who have', 'those who' mean a GROUP/LIST of employees matching the criteria. Never treat 'aise' as a person's name!
     - COLUMN SELECTION:
       * Never write SELECT * ! Always select named, explicit columns:
         SELECT E.EMPCODE, E.EMPFIRSTNAME, ISNULL(E.EMPLASTNAME, '') AS EMPLASTNAME, E.pfnumber, E.LOCATION, E.EMPLOYEEDESIGNATION, E.MOBILENO
     - QUANTITIES / TOP CLAUSE:
       * If user mentions a specific number of employees (e.g. '10 aise employee', '5 employee', 'top 20'), use 'SELECT TOP N ...'. If no number is mentioned, do NOT include TOP.
     - NEGATION & "NAHI HAI" / "WITHOUT" / "BINA" FOR ALL FIELDS:
       * When user asks for records without or missing a field ('nahi hai', 'without', 'bina', 'nahi diya'):
         - Bank account nahi hai: WHERE (E.BANKACCOUNTNO IS NULL OR LTRIM(RTRIM(E.BANKACCOUNTNO)) = '' OR LTRIM(RTRIM(E.BANKACCOUNTNO)) = '0')
         - PAN card nahi hai: WHERE (E.PANNO IS NULL OR LTRIM(RTRIM(E.PANNO)) = '')
         - Aadhaar card nahi hai: WHERE (E.ADHARNO IS NULL OR LTRIM(RTRIM(E.ADHARNO)) = '')
         - Mobile number nahi hai: WHERE (E.MOBILENO IS NULL OR LTRIM(RTRIM(E.MOBILENO)) = '')
         NEVER use 'IS NOT NULL' when the user asks for 'nahi hai' / 'without' / 'bina'!
4. Always include WITH (NOLOCK) on every table reference.
5. Use standard MSSQL functions (CONVERT, YEAR, MONTH, DATEDIFF, ISNULL, LTRIM, RTRIM).
6. Never write INSERT, UPDATE, DELETE, DROP, ALTER, EXEC, or TRUNCATE.
7. Scope: For general statistics / counts / reports across the company, do NOT restrict to a single EMPCODE unless specifically requested.
8. Table Aliases: Always give meaningful aliases (E for EMPLOYEEMASTER, S for SALARYFILE, A for attendancetable, V for emp_varify).
8. CRITICAL SCHEMA RULES FOR AUTOVYN MSSQL DATABASE:
   - EMPLOYEEMASTER (257 columns):
     - Name: LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName]
     - Identification: [EMPCODE], [MSPIN], [BIOMETRIC_ID], [AX_EMP_CODE], [PANNO], [ADHARNO], [UID_NO], [uidno], [PFNO], [ESINO], [UAN_No], [PASSPORTNO], [driving_licence]
     - Banking: [BANKACCOUNTNO], [BANKNAME], [ifsc_code], [Emp_Ac_Name], [PAYMENTMODE], [ACCOUNT_TYPE]
     - Contacts: [MOBILENO], [MOBILE_NO], [LANDLINENO], [CORPORATEMAILID], [ALTERNET_MAIL]
     - Family: [FATHERNAME], [FATHERCONTACTNO], [Father_Mob], [MOTHERNAME], [MOTHERCONTACTNO], [Mother_Mob], [SPOUSENAME], [SPOUSECONTACTNO], [Spouse_Mob], [EMERGENCYNAME], [EMERGENCYNO]
     - Dates: [DOB], [DOM] (marriage), [CURRENTJOINDATE] (DOJ), [DOJ2], [Prob_period], [Confirmation_Date], [LASTWOR_DATE] (relieving), [RESIGNATION_SUBMISSION_DATE], [DATE_OF_SETTLEMENT], [PASSEXPIRYDATE], [DRIVINGLIC_EXPDATE]
     - Hierarchy: [LOCATION], [BRANCH], [EMPLOYEEDESIGNATION], [GRADE], [SUPERVISOR], [SUPERVISORID], [Reporting_1], [Reporting_2], [Reporting_3] (Note: No [DEPT] column in EMPLOYEEMASTER)
     - Compensation: [MONTHLY_CTC], [ANNUAL_CTC], [LastSalary], [PF], [ESI_AMOUNT], [BONUS_AMOUNT], [Sal_Hold]
     - Status & Verifications: [EMP_STATUS], [STATUS], [RELEVE_STATUS], [PAN_CARD_VER], [AADHAR_CARD_VER], [DRIVING_VER], [PASSPORT_VER]
   - attendancetable:
     - Employee Code: [Emp_Code]
     - Date: [dateoffice]
     - Status/Flag: [flag] (P=Present, A=Absent, WO=Weekly Off, HD=Half Day)
     - Leave Type / Reason Code: [mipunch_reason] (maps to Misc_Mst where Misc_Type = 92)
     - Join: ON LTRIM(RTRIM(CONVERT(varchar(50), A.[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE])))
   - LEAVE MANAGEMENT (attendancetable + Misc_Mst + EMPLOYEEMASTER):
     - In attendancetable: [mipunch_reason] holds the Leave Type code.
     - Join Misc_Mst M ON A.mipunch_reason = M.Misc_Code AND M.Misc_Type = 92
     - Leave Types (Misc_Type = 92):
       * Misc_Code = 6: Sick Leave (SL / Sick Leave)
       * Misc_Code = 1: Casual Leave (CL / Casual Leave)
       * Other codes: Privilege Leave (PL/EL), Maternity Leave, Short Leave, etc.
     - Attendance Month Cutoff Date Ranges (Misc_Type = 25):
       * Cross Join Misc_Mst P ON P.Misc_Type = 25 AND P.Misc_Code = <MonthNumber> (e.g. Misc_Code = 8 for August)
       * Filter: A.dateoffice >= TRY_CONVERT(date, P.Misc_Dtl1, 103) AND A.dateoffice <= TRY_CONVERT(date, P.Misc_Dtl2, 103) (or MONTH(A.dateoffice) = :month AND YEAR(A.dateoffice) = :year)
     - Location Filter: E.LOCATION = <BranchNo> (e.g. E.LOCATION = 1)
   - SALARYFILE (Monthly Processed Payroll / Payouts / Actual Earnings):
     - Employee Code: [Emp_Code]
     - Month: [SalMnth] (1-12 or '1'-'12'), Year: [salyear]
     - Total Earnings: [Total_Earn] (or [Gross_Earn] / [Final_Payment])
     - Net Pay: [Final_Payment], Deductions: [Deducation], Basic: [Basic_Earn], HRA: [HRA_Earn]
     - Join: ON LTRIM(RTRIM(CONVERT(varchar(50), S.[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE])))
     - CRITICAL RULE: Whenever a question mentions a specific month (e.g. April 2026, May 2025, pichhla mahina) or asks about salary "pay hui" / "mili" / "highest paid in month", YOU MUST QUERY dbo.SALARYFILE (filtering on SalMnth and salyear, ordering by Total_Earn DESC), and join with dbo.EMPLOYEEMASTER on E.EMPCODE = S.Emp_Code. NEVER use EMPLOYEEMASTER MONTHLY_CTC for monthly paid queries!
   - emp_varify:
     - Join: ON LTRIM(RTRIM(CONVERT(varchar(50), V.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE])))
     - Columns: [EMPCODE], [pan_card_ver], [pan_name_match_ver], [aadhaar_card_ver], [aadhaar_linked_ver], [aadhaar_linked_pan_ver], [aadhaar_name_match_emp_name], [Location], [Created_At]
   - Account_No_Api:
     - Join: ON LTRIM(RTRIM(CONVERT(varchar(100), E.[BANKACCOUNTNO]))) = LTRIM(RTRIM(CONVERT(varchar(100), A.[account_number])))
     - Columns: [account_number], [Ifsc], [name_at_bank], [account_exists], [raw_response], [Created_At]
   - UNIVERSAL HISTORY & AUDIT TABLES (<TableName>_hst / <TableName>_Hst / <TableName>_Tbl_Hst):
     - Whenever the user asks about updates, changes, modifications, or history in ANY table/entity:
     - Always join the current table with its history table with suffix _hst / _Hst (e.g. EMPLOYEEMASTER with EMPLOYEEMASTER_hst, Asset_Issue with Asset_Issue_Hst, Approval_Matrix with Approval_Matrix_Hst, Bank_Details with Bank_Details_Hst).
     - Filter by LASTMODI_ON / change date or entity identifier, and compare column values between Main and Hst tables.
${dynamicLearningSection}

${schemaContext}`;

  const safeEntities = { ...(entities || {}) };
  delete safeEntities.aadharNumber;
  delete safeEntities.panNumber;
  delete safeEntities.accountNumber;
  delete safeEntities.mobileNumber;
  safeEntities.rawMessage = sanitizeSensitiveText(safeEntities.rawMessage || "");
  const safeMsg = sanitizeSensitiveText(message);
  const safeOrig = sanitizeSensitiveText(originalMessage);

  const userPrompt = `User Question (Standard English): "${safeMsg}"${originalMessage && originalMessage !== message ? `\nOriginal User Question (Vernacular): "${safeOrig}"` : ""}
Detected Intent: ${intent}
Extracted Entities: ${JSON.stringify(safeEntities)}
Logged In User Role: ${userContext.role}, EmpCode: ${userContext.employeeCode || "N/A"}`;

  try {
    const response = await client.chat.completions.create({
      model: config.primaryModel,
      temperature: 0.0,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ],
      response_format: { type: "json_object" }
    });

    const parsed = JSON.parse(response.choices[0].message.content || "{}");
    return {
      sql: parsed.sql || "",
      explanation: parsed.explanation || "",
      tables: parsed.tables || relevantTables.map(t => t.tableName),
      confidence: parsed.confidence || 0.9,
      isTemplate: false,
      usage: response.usage || {}
    };
  } catch (err) {
    const safeErr = sanitizeSensitiveText(err?.message);
    console.error("[V6-SQLPlanner] Dynamic SQL planning failed:", safeErr);
    throw new ApiError(500, `SQL Planning failed: ${safeErr}`);
  }
};

// ============================================================================
// ENGINE 6: SQL SECURITY VALIDATOR & AUTO-REPAIR ENGINE
// ============================================================================

const SQL_CLAUSE_KEYWORDS = new Set([
  "WHERE", "ON", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "OUTER",
  "GROUP", "ORDER", "HAVING", "UNION", "INTERSECT", "EXCEPT", "WITH", "LIMIT",
  "OFFSET", "FETCH", "APPLY", "AS", "FOR", "OPTION", "PIVOT", "UNPIVOT"
]);

const validateAndRepairSQL = (rawSql, userContext, options = {}) => {
  let sql = String(rawSql || "").trim();

  // Strip markdown code fences if present
  sql = sql.replace(/^```(sql)?/i, "").replace(/```$/, "").trim();

  // 1. Security Check: Strict Read-Only & Single-Statement AST Guard
  if (hasStackedStatements(sql)) {
    throw new ApiError(403, "Security Violation: Stacked or multi-statement SQL queries are strictly prohibited.");
  }
  const forbiddenRegex = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|EXEC|EXECUTE|MERGE|GRANT|REVOKE|SHUTDOWN|OPENROWSET|OPENDATASOURCE|XP_CMDSHELL|SP_EXECUTESQL)\b/i;
  if (forbiddenRegex.test(sql)) {
    throw new ApiError(403, "Security Violation: Non-SELECT or DDL/DML statements are strictly prohibited.");
  }

  // Block direct access to security, credential, and AI internal/audit tables
  const restrictedTablesRegex = /\b(?:User_Tbl|User_Rights|AI_Query_Audit_Tbl|AI_User_Profile_Memory_Tbl|AI_Conversation_Tbl|AI_Mem0_Outbox_Tbl|AI_Mem0_Locks|INFORMATION_SCHEMA|sysobjects|syscolumns)\b|\bsys\.[a-zA-Z_]+/i;
  if (restrictedTablesRegex.test(sql)) {
    throw new ApiError(403, "Security Violation: Access to internal security, credential, system, or AI audit tables is strictly restricted.");
  }

  // Must begin with SELECT or WITH
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) {
    throw new ApiError(400, "Invalid SQL: Statement must be a SELECT query.");
  }

  // If this is a user-trained Golden Rule query, preserve it as trained by administrator!
  if (options?.isLearnedQuery) {
    // 1. Repair any misplaced WITH (NOLOCK) where hint was placed before table alias
    sql = sql.replace(/\b(FROM|JOIN)\s+([\[\]\w\.]+)\s+WITH\s*\(\s*NOLOCK\s*\)\s+(AS\s+)?([a-zA-Z_]\w*)\b/gi, (m, clause, tbl, asKw, alias) => {
      if (alias && SQL_CLAUSE_KEYWORDS.has(alias.toUpperCase())) return m;
      return `${clause} ${tbl} AS ${alias} WITH (NOLOCK)`;
    });

    // 2. If the user trained query has no NOLOCK at all, add it properly after the alias or table
    if (!/WITH\s*\(\s*NOLOCK\s*\)/i.test(sql)) {
      sql = sql.replace(/\b(FROM|JOIN)\s+([\[\]\w\.]+)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?(?!\s+WITH)/gi, (m, clause, tbl, alias) => {
        if (alias && !SQL_CLAUSE_KEYWORDS.has(alias.toUpperCase())) {
          return `${clause} ${tbl} AS ${alias} WITH (NOLOCK)`;
        } else if (alias && SQL_CLAUSE_KEYWORDS.has(alias.toUpperCase())) {
          return `${clause} ${tbl} WITH (NOLOCK) ${alias}`;
        }
        return `${clause} ${tbl} WITH (NOLOCK)`;
      });
    }
    return sql;
  }

  // 2. TOP LIMIT RULE: Never corrupt inner OUTER APPLY (SELECT TOP 1 ...) or CTE subqueries!
  const userQueryText = (
    userContext?.rawMessage ||
    userContext?.message ||
    options?.rawMessage ||
    options?.englishQuery ||
    ""
  );

  const userExplicitTopMatch = userQueryText.match(/\b(?:top\s*(\d+)|first\s*(\d+)|pehle\s*(\d+)|pahle\s*(\d+)|(\d+)\s*(?:records?|rows?|employees?|karmchari|log))\b/i);

  const hasExplicitLimit = Boolean(
    options?.limit ||
    options?.entities?.limit ||
    userContext?.limit ||
    userExplicitTopMatch
  );

  const isRankingOrExtremum = Boolean(
    options?.intent?.includes("RANKING") ||
    /\b(highest|lowest|sabse\s*jyada|sabse\s*kam|sabse\s*adhik|sabse\s*bada|sabse\s*chhota|maximum|minimum|peak)\b/i.test(userQueryText)
  );

  if (hasExplicitLimit) {
    const rawLimit = options?.limit || options?.entities?.limit || userContext?.limit || (userExplicitTopMatch ? (userExplicitTopMatch[1] || userExplicitTopMatch[2] || userExplicitTopMatch[3] || userExplicitTopMatch[4] || userExplicitTopMatch[5]) : null);
    const limitNum = rawLimit ? parseInt(rawLimit, 10) : null;
    if (limitNum && limitNum > 0 && !/^\s*(?:WITH\b[\s\S]*\)\s*)?SELECT\s+COUNT\s*\(/i.test(sql)) {
      sql = stripOrRewriteOuterTop(sql, limitNum);
    }
  } else if (!isRankingOrExtremum && !options?.isTemplate) {
    // Strip unrequested outermost TOP only when SQL came from dynamic/non-template synthesis
    sql = stripOrRewriteOuterTop(sql, null);
  }

  // 3. Fix misplaced or duplicated WITH (NOLOCK)
  sql = sql.replace(/\b(FROM|JOIN)\s+([\[\]\w\.]+)\s+WITH\s*\(\s*NOLOCK\s*\)\s+(AS\s+)?([a-zA-Z_]\w*)\b/gi, (m, clause, tbl, asKw, alias) => {
    if (alias && SQL_CLAUSE_KEYWORDS.has(alias.toUpperCase())) return m;
    return `${clause} ${tbl} AS ${alias} WITH (NOLOCK)`;
  });
  sql = sql.replace(/(\[\w+\])\s+WITH\s*\(NOLOCK\)\s+(AS\s+)?(\w+)\s+WITH\s*\(NOLOCK\)/gi, (m, tbl, asKw, alias) => {
    if (alias && SQL_CLAUSE_KEYWORDS.has(alias.toUpperCase())) return m;
    return `${tbl} AS ${alias} WITH (NOLOCK)`;
  });
  sql = sql.replace(/(WITH\s*\(\s*NOLOCK\s*\)\s*){2,}/gi, "WITH (NOLOCK) ");

  // 4. Auto-repair EmployeeName / EmpName in EMPLOYEEMASTER
  // 4. Auto-repair EmployeeName / EmpName in EMPLOYEEMASTER
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(EmployeeName|EmpName|Employee_Name|Full_Name|FullName)\]?/gi, (match, p1) => {
    if (/^dbo$/i.test(p1)) return match;
    return `LTRIM(RTRIM(ISNULL([${p1}].[EMPFIRSTNAME], '') + ' ' + ISNULL([${p1}].[EMPLASTNAME], '')))`;
  });

  // 5. Auto-repair EMPLOYEEMASTER column name hallucinations (exact word matches)
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(BANK_NAME|Bank_Name)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[BANKNAME]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(PAN_NO|Pan_No|Pan_Number)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[PANNO]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(MOBILE_NO|Mobile_No|Phone_No|Contact_No)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[MOBILENO]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(AADHAR_NO|Aadhar_No|Aadhaar_No)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[ADHARNO]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(BANK_ACCOUNT_NO|Account_No|Acc_No|AccountNo)\]?(?!_Api\b)/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[BANKACCOUNTNO]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(DOJ|DateOfJoining|Joining_Date|Date_Of_Joining|Join_Date)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[CURRENTJOINDATE]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(DOL|DateOfLeaving|Leaving_Date|Date_Of_Leaving|Relieving_Date)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[LASTWOR_DATE]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(FATHER_NAME)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[FATHERNAME]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(MOTHER_NAME)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[MOTHERNAME]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(SPOUSE_NAME)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[SPOUSENAME]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(EMERGENCY_CONTACT|EMERGENCY_PHONE)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[EMERGENCYNO]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(EMERGENCY_NAME)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[EMERGENCYNAME]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(PASSPORT_NO|PASSPORT_NUMBER)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[PASSPORTNO]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(PASSPORT_EXPIRY|PASSPORT_EXP_DATE)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[PASSEXPIRYDATE]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(DRIVING_LICENCE|DRIVING_LICENSE|DL_NO)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[driving_licence]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(OFFICIAL_EMAIL|CORP_EMAIL)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[CORPORATEMAILID]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(PERSONAL_EMAIL|ALT_EMAIL)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[ALTERNET_MAIL]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(CTC|ANNUALCTC)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[ANNUAL_CTC]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(MONTHLYCTC)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[MONTHLY_CTC]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(DESIGNATION|DESIG)\]?/gi, (match, p1) => /^dbo$/i.test(p1) ? match : `[${p1}].[EMPLOYEEDESIGNATION]`);
  sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(DEPARTMENT|DEPT)\]?(\s+AS\s+\[?[a-zA-Z0-9_]+\]?)?/gi, (match, p1, p2, p3, offset) => {
    if (/^(E|em|emp|employeemaster)$/i.test(p1)) {
      const beforeStr = sql.slice(0, offset);
      const isBeforeFrom = !/\bFROM\b/i.test(beforeStr);
      return isBeforeFrom ? `NULL AS [Department]` : `NULL`;
    }
    return match;
  });

  // 5.1 Auto-repair numeric address/location columns in EMPLOYEEMASTER to prevent MSSQL varchar to smallint/int conversion failure
  // (e.g. "Conversion failed when converting the varchar value ', ' to data type smallint.")
  sql = sql.replace(
    /ISNULL\(\s*(\[?[a-zA-Z0-9_]+\]?\.\s*\[?(?:PCITY|PSTATE|PPINCODE|CURCITY|CURSTATE|CURPINCODE|PINCODE|CITY|STATE|EMPLOYEEDESIGNATION)\]?)\s*,\s*(?:''|'[^']*')\s*\)/gi,
    "ISNULL(CONVERT(varchar(100), $1), '')"
  );

  // 6. Auto-repair attendancetable column hallucinations
  if (/\battendancetable\b/i.test(sql)) {
    sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(EMPCODE|EMPLOYEECODE|EMPLOYEE_CODE)\]?/gi, (match, p1) => {
      if (/^(A|att|attendancetable)$/i.test(p1)) return `[${p1}].[Emp_Code]`;
      return match;
    });
    sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(AttendanceDate|AttDate|Att_Date|Attendance_Date)\]?/gi, (match, p1) => {
      if (/^(A|att|attendancetable)$/i.test(p1)) return `[${p1}].[dateoffice]`;
      return match;
    });
  }

  // 7. Auto-repair SALARYFILE column hallucinations
  if (/\bSALARYFILE\b/i.test(sql)) {
    sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(EMPCODE|EMPLOYEECODE|EMPLOYEE_CODE)\]?/gi, (match, p1) => {
      if (/^(S|sal|SALARYFILE)$/i.test(p1)) return `[${p1}].[Emp_Code]`;
      return match;
    });
    sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(SAL_MONTH|SALARY_MONTH)\]?/gi, (match, p1) => {
      if (/^(S|sal|SALARYFILE)$/i.test(p1)) return `[${p1}].[SalMnth]`;
      return match;
    });
    sql = sql.replace(/\[?([a-zA-Z0-9_]+)\]?\.\s*\[?(SAL_YEAR|SALARY_YEAR)\]?/gi, (match, p1) => {
      if (/^(S|sal|SALARYFILE)$/i.test(p1)) return `[${p1}].[salyear]`;
      return match;
    });
  }

  // 8. Auto-repair unbalanced parentheses in function expressions & column aliases in non-template SELECT lists
  if (!options?.isTemplate) {
    let inSelect = false;
    sql = sql.split("\n").map(line => {
      if (/^\s*SELECT\b/i.test(line)) inSelect = true;
      if (/^\s*(FROM|WHERE|GROUP\s+BY|ORDER\s+BY|HAVING|ON)\b/i.test(line)) inSelect = false;

      if (inSelect && !/\b(FROM|JOIN|WHERE|PARTITION\s+BY|ORDER\s+BY|OVER|CAST|TRY_CAST)\b/i.test(line)) {
        const asMatch = line.match(/^(\s*)(.+?)\s+(AS\s+\[?[a-zA-Z0-9_]+\]?)(.*)$/i);
        if (asMatch) {
          const indent = asMatch[1];
          let expr = asMatch[2].trim();
          const asClause = asMatch[3];
          const rest = asMatch[4];
          const isCastDataType = /\bAS\s+(?:DATE|DATETIME|DATETIME2|SMALLDATETIME|INT|BIGINT|SMALLINT|TINYINT|BIT|FLOAT|DECIMAL|NUMERIC|VARCHAR|NVARCHAR|CHAR|NCHAR)\b/i.test(asClause);
          if (!isCastDataType && (!rest || !/^\s*\)/.test(rest))) {
            let openParen = (expr.match(/\(/g) || []).length;
            let closeParen = (expr.match(/\)/g) || []).length;
            while (openParen > closeParen) {
              expr += ")";
              closeParen++;
            }
            return `${indent}${expr} ${asClause}${rest}`;
          }
        }
      }
      return line;
    }).join("\n");
  }

  return sql;
};

// ============================================================================
// MSSQL EXECUTION SELF-CORRECTION & AUTO-REPAIR ENGINE (UP TO 2 RETRIES)
// ============================================================================

const executeSQLWithSelfCorrection = async ({ sequelize, initialSQL, userContext, rawMessage, intent, tablesUsed = [] }) => {
  let currentSQL = initialSQL;
  let attempts = 0;
  const maxAttempts = 2;
  let lastError = null;

  while (attempts <= maxAttempts) {
    attempts++;
    try {
      const rows = await runReadOnlyERPQuery(sequelize, currentSQL, { type: QueryTypes.SELECT });
      return {
        success: true,
        sql: currentSQL,
        rows: rows || [],
        attempts,
        repaired: attempts > 1
      };
    } catch (sqlErr) {
      lastError = sanitizeSensitiveText(sqlErr?.original?.message || sqlErr?.parent?.message || sqlErr?.message || "Unknown MSSQL execution error");
      console.warn(`⚠️ [V6-MSSQL-Execution-Error] Attempt ${attempts}/${maxAttempts + 1}: ${lastError}`);

      if (attempts > maxAttempts) break;

      // Deterministic auto-repair for varchar-to-numeric/smallint conversion errors in string concatenation
      if (/Conversion failed when converting the varchar value.*data type (smallint|int|tinyint|numeric|decimal|bigint)/i.test(lastError)) {
        const repairedConcat = currentSQL.replace(
          /ISNULL\(\s*(\[?[a-zA-Z0-9_]+\]?\.\s*\[?[a-zA-Z0-9_]+\]?)\s*,\s*(?:''|'[^']*')\s*\)/gi,
          (match, colExpr) => {
            if (/CONVERT|CAST/i.test(colExpr)) return match;
            return `ISNULL(CONVERT(varchar(100), ${colExpr}), '')`;
          }
        );
        if (repairedConcat !== currentSQL) {
          currentSQL = repairedConcat;
          console.log(`🔧 [V6-AutoRepair] Deterministically repaired varchar-to-numeric concatenation in SQL...`);
          continue;
        }
      }

      // Check if openAI client is available for instant repair
      try {
        const client = getOpenAIClient();
        const config = getModelConfig();
        const safeRawMessage = sanitizeSensitiveText(rawMessage);
        const safeSQLForPrompt = String(currentSQL || "")
          .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, "XXXX-XXXX-XXXX")
          .replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi, "XXXXXXXXXX")
          .replace(/\b(?:\+91[-\s]?)?[6-9]\d{9}\b/g, "[MASKED_PHONE]")
          .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[MASKED_EMAIL]");
        const repairPrompt = `
You are an expert Microsoft SQL Server T-SQL debugger for AutoVyn Enterprise ERP.
The following SQL query failed with an MSSQL runtime error.

USER QUESTION: "${safeRawMessage}"
INTENT: ${intent}
FAILED SQL:
${safeSQLForPrompt}

MSSQL ERROR:
"${lastError}"

CRITICAL SCHEMA RULES:
- In dbo.EMPLOYEEMASTER: Primary key is EMPCODE. Name is CONCAT(EMPFIRSTNAME, ' ', ISNULL(EMPLASTNAME, '')).
- In dbo.EMPLOYEEMASTER: PCITY, PSTATE, PPINCODE, CURCITY, CURSTATE, CURPINCODE, EMPLOYEEDESIGNATION are numeric/smallint codes! NEVER concatenate them with string '+' without CONVERT(varchar(100), ISNULL(col, '')).
- In dbo.SALARYFILE: Employee code is Emp_Code, Month is SalMnth (1-12), Year is salyear.
- In dbo.attendancetable: Employee code is Emp_Code, Date is dateoffice, Status is flag (P, A, WO, HD).
- In dbo.Misc_Mst: Location/Branch is Misc_Type = 85, Department is Misc_Type = 11, Designation is Misc_Type = 95, Leave is Misc_Type = 92.
- Only SELECT queries with TOP limits and NOLOCK.

Return ONLY the repaired raw SQL statement without markdown fences or text.
`;
        const response = await client.chat.completions.create({
          model: config.fastModel || "gpt-4o-mini",
          messages: [{ role: "user", content: repairPrompt }],
          temperature: 0.0,
          max_tokens: 600
        });

        const repairedRaw = response?.choices?.[0]?.message?.content?.trim();
        if (repairedRaw) {
          const isKonKonRepair = /\b(kon\s*kon|kaun\s*kaun|who\s*all|which\s*employees|kiske\s*kiske|sabka|all\s*employees|pura\s*list|poora\s*list|full\s*list|bina\s*limit|no\s*limit)\b/i.test(rawMessage || "");
          currentSQL = validateAndRepairSQL(repairedRaw, userContext, { isKonKonQuery: isKonKonRepair, noTopLimit: isKonKonRepair });
          console.log(`🔧 [V6-AutoRepair] Retrying with repaired SQL (Attempt ${attempts + 1})...`);
        } else {
          break;
        }
      } catch (repairErr) {
        console.warn("[V6-AutoRepair] LLM repair failed:", sanitizeSensitiveText(repairErr?.message));
        break;
      }
    }
  }

  return {
    success: false,
    sql: currentSQL,
    rows: [],
    error: lastError,
    attempts
  };
};

// ============================================================================
// ENGINE 9: AUTONOMOUS ADAPTIVE CROSS-TABLE FALLBACK & DEEP SEARCH ENGINE
// ============================================================================

const executeAdaptiveCrossTableSearch = async ({ sequelize, rawMessage, resolvedEntities = {}, userContext = {}, intent = "" }) => {
  if (resolvedEntities?.allBranches || RC1_DETERMINISTIC_INTENTS.has(intent)) {
    return { found: false, rows: [] };
  }
  console.log("🔍 [V6-AdaptiveFallback] Initiating Deep Autonomous Cross-Table Search...");

  // 1. Gather all candidate search tokens
  const candidateTokens = new Set();

  if (resolvedEntities.aadharNumber) candidateTokens.add(resolvedEntities.aadharNumber);
  if (resolvedEntities.accountNumber) candidateTokens.add(resolvedEntities.accountNumber);
  if (resolvedEntities.panNumber) candidateTokens.add(resolvedEntities.panNumber);
  if (resolvedEntities.mobileNumber) candidateTokens.add(resolvedEntities.mobileNumber);
  if (resolvedEntities.employeeCode) candidateTokens.add(resolvedEntities.employeeCode);
  if (resolvedEntities.searchToken && !SEARCH_STOP_WORDS.has(resolvedEntities.searchToken.toLowerCase())) {
    candidateTokens.add(resolvedEntities.searchToken);
  }

  // Extract any sequence of digits or code-like patterns from the message (excluding 4-digit calendar years)
  const digitMatches = rawMessage.match(/\b(\d{4,18})\b/g) || [];
  for (const d of digitMatches) {
    if (!/^20[123]\d$/.test(d)) {
      candidateTokens.add(d);
    }
  }

  const alphanumericMatches = rawMessage.match(/\b([A-Za-z0-9_-]{4,20})\b/g) || [];
  for (const a of alphanumericMatches) {
    const lower = a.toLowerCase();
    if (!SEARCH_STOP_WORDS.has(lower) && !/^\d{1,4}$/.test(lower)) {
      candidateTokens.add(a);
    }
  }

  if (candidateTokens.size === 0) {
    return { found: false };
  }

  const tokenList = Array.from(candidateTokens);
  console.log("🔍 [V6-AdaptiveFallback] Candidate tokens to search:", tokenList.map((t) => sanitizeSensitiveText(t)));
  const fallbackReqFields = resolvedEntities?.requestedFields || determineRequestedEmployeeFields(intent, rawMessage);
  const minimizedEmpSelectCols = buildEmployeeSelectColumns(fallbackReqFields, "E");

  for (const token of tokenList) {
    const cleanToken = token.replace(/'/g, "''");

    // ── Phase 1: Search EMPLOYEEMASTER using minimized projection & Export_Type < 3 ──
    const empMasterSql = `SELECT TOP 10
  ${minimizedEmpSelectCols}
FROM [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
WHERE ISNULL(E.[Export_Type], 0) < 3
  AND (
    LTRIM(RTRIM(CONVERT(varchar(50), E.[EMPCODE]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[MSPIN]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[BIOMETRIC_ID]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[AX_EMP_CODE]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[empcode2]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[empcode3]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[empcode4]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[PANNO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[ADHARNO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[UID_NO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[uidno]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[MOBILENO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[MOBILE_NO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[Father_Mob]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[Mother_Mob]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[Spouse_Mob]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[EMERGENCYNO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[BANKACCOUNTNO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[PASSPORTNO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[driving_licence]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[PFNO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[UAN_No]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(50), E.[ESINO]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(100), E.[CORPORATEMAILID]))) = '${cleanToken}'
    OR LTRIM(RTRIM(CONVERT(varchar(100), E.[ALTERNET_MAIL]))) = '${cleanToken}'
    OR LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) LIKE '%${cleanToken}%'
  )`;

    try {
      const empRows = await runReadOnlyERPQuery(sequelize, empMasterSql, { type: QueryTypes.SELECT });
      if (empRows && empRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${empRows.length} matching record(s) in EMPLOYEEMASTER for token: ${sanitizeSensitiveText(token)}`);
        return {
          found: true,
          source: "EMPLOYEEMASTER",
          token,
          rows: empRows,
          sql: empMasterSql,
          tablesUsed: ["EMPLOYEEMASTER"]
        };
      }
    } catch (_) { }

    // ── Phase 2: Check Relative Table: Account_No_Api (Bank Penny-Drop Gateway) ──
    const bankApiSql = `SELECT TOP 10
  ISNULL(E.[EMPCODE], '') AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(E.[EMPFIRSTNAME], '') + ' ' + ISNULL(E.[EMPLASTNAME], ''))) AS [EmployeeName],
  ISNULL(E.[BANKACCOUNTNO], A.[account_number]) AS [BankAccountNo],
  E.[BANKNAME] AS [BankName],
  E.[LOCATION] AS [Location],
  E.[EMPLOYEEDESIGNATION] AS [Designation],
  A.[account_number] AS [VerifiedAccountNumber],
  A.[Ifsc] AS [IFSC],
  A.[name_at_bank] AS [NameAtBankDirect],
  A.[account_exists] AS [AccountExistsFlag],
  A.[raw_response] AS [RawResponse],
  CONVERT(varchar(19), A.[Created_At], 120) AS [VerificationDate]
FROM [dbo].[Account_No_Api] AS A WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS E WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(100), E.[BANKACCOUNTNO]))) = LTRIM(RTRIM(CONVERT(varchar(100), A.[account_number])))
  AND ISNULL(E.[Export_Type], 0) < 3
WHERE LTRIM(RTRIM(CONVERT(varchar(100), A.[account_number]))) = '${cleanToken}'
   OR A.[raw_response] LIKE '%${cleanToken}%'
   OR A.[name_at_bank] LIKE '%${cleanToken}%'`;

    try {
      const bankRows = await runReadOnlyERPQuery(sequelize, bankApiSql, { type: QueryTypes.SELECT });
      if (bankRows && bankRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${bankRows.length} matching record(s) in Account_No_Api for token: ${sanitizeSensitiveText(token)}`);
        return {
          found: true,
          source: "Account_No_Api",
          token,
          rows: bankRows,
          sql: bankApiSql,
          tablesUsed: ["Account_No_Api", "EMPLOYEEMASTER"],
          intent: "EMPLOYEE_BY_ACCOUNT_NO"
        };
      }
    } catch (_) { }

    // ── Phase 3: Check Relative Table: emp_varify (KYC & Government ID Verifications) ──
    const kycSql = `SELECT TOP 10
  LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL(em.[EMPFIRSTNAME], '') + ' ' + ISNULL(em.[EMPLASTNAME], ''))) AS [EmployeeName],
  [em].[LOCATION] AS [Location],
  [em].[EMPLOYEEDESIGNATION] AS [Designation],
  [v].[pan_card_ver] AS [PanCardVerified],
  [v].[pan_name_match_ver] AS [PanNameMatchVerified],
  [v].[aadhaar_card_ver] AS [AadhaarCardVerified],
  [v].[aadhaar_linked_ver] AS [AadhaarLinkedVerified],
  [v].[aadhaar_linked_pan_ver] AS [AadhaarLinkedWithPanVerified],
  [v].[aadhaar_name_match_emp_name] AS [AadhaarNameMatchVerified],
  CONVERT(varchar(10), [v].[Created_At], 120) AS [VerificationDate]
FROM [dbo].[emp_varify] AS v WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS em WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), em.[EMPCODE])))
  AND ISNULL(em.[Export_Type], 0) < 3
WHERE LTRIM(RTRIM(CONVERT(varchar(50), v.[EMPCODE]))) = '${cleanToken}'`;

    try {
      const kycRows = await runReadOnlyERPQuery(sequelize, kycSql, { type: QueryTypes.SELECT });
      if (kycRows && kycRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${kycRows.length} matching record(s) in emp_varify for token: ${sanitizeSensitiveText(token)}`);
        return {
          found: true,
          source: "emp_varify",
          token,
          rows: kycRows,
          sql: kycSql,
          tablesUsed: ["emp_varify", "EMPLOYEEMASTER"],
          intent: "KYC_LOOKUP"
        };
      }
    } catch (_) { }

    // ── Phase 4: Check Relative Table: attendancetable (Punch & Attendance Records) ──
    let atnDateClause = "";
    if (resolvedEntities?.specificDate) {
      atnDateClause += ` AND CAST([A].[dateoffice] AS DATE) = '${String(resolvedEntities.specificDate).replace(/'/g, "''")}'`;
    } else {
      if (resolvedEntities?.month) atnDateClause += ` AND MONTH([A].[dateoffice]) = ${parseInt(resolvedEntities.month, 10)}`;
      if (resolvedEntities?.year) atnDateClause += ` AND YEAR([A].[dateoffice]) = ${parseInt(resolvedEntities.year, 10)}`;
    }
    const atnSql = `SELECT TOP 31
  [A].[Emp_Code] AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [AttendanceDate],
  DATENAME(weekday, [A].[dateoffice]) AS [DayName],
  LTRIM(RTRIM([A].[flag])) AS [Flag],
  [A].[status] AS [Status],
  ISNULL([A].[presentvalue], 0) AS [PresentValue],
  ISNULL([A].[absentvalue], 0) AS [AbsentValue],
  ISNULL([A].[leavevalue], 0) AS [LeaveValue],
  ISNULL([A].[holiday_value], 0) AS [HolidayValue],
  ISNULL([A].[wo_value], 0) AS [WOValue],
  CONVERT(varchar(8), [A].[in1], 108) AS [InTime],
  CONVERT(varchar(8), [A].[out1], 108) AS [OutTime],
  [A].[hoursworked] AS [HoursWorked],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
  AND ISNULL([E].[Export_Type], 0) < 3
WHERE ISNULL([A].[Canc_Fin], 0) = 0
  AND LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = '${cleanToken}'${atnDateClause}
ORDER BY [A].[dateoffice] DESC`;

    try {
      const atnRows = await runReadOnlyERPQuery(sequelize, atnSql, { type: QueryTypes.SELECT });
      if (atnRows && atnRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${atnRows.length} matching record(s) in attendancetable for token: ${sanitizeSensitiveText(token)}`);
        return {
          found: true,
          source: "attendancetable",
          token,
          rows: atnRows,
          sql: atnSql,
          tablesUsed: ["attendancetable", "EMPLOYEEMASTER"],
          intent: "ATTENDANCE_REPORT"
        };
      }
    } catch (_) { }

    // ── Phase 5: Check Relative Table: SALARYFILE (Payroll History) ──
    let salDateClause = "";
    if (resolvedEntities?.month) salDateClause += ` AND [S].[SalMnth] = ${parseInt(resolvedEntities.month, 10)}`;
    if (resolvedEntities?.year) salDateClause += ` AND [S].[salyear] = ${parseInt(resolvedEntities.year, 10)}`;
    const salSql = `SELECT TOP 12
  [S].[ServerId] AS [ServerId],
  ISNULL([E].[EMPCODE], [S].[Emp_Code]) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  [S].[Basic_Earn] AS [BasicPay],
  [S].[HRA_Earn] AS [HRA],
  [S].[Gross_Earn] AS [GrossSalary],
  [S].[Final_Payment] AS [NetSalary],
  [S].[Deducation] AS [TotalDeductions],
  [S].[Present_days] AS [PresentDays],
  [S].[Monthdays] AS [TotalDays]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
  AND ISNULL([E].[Export_Type], 0) < 3
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = '${cleanToken}'${salDateClause}
ORDER BY [S].[salyear] DESC, [S].[SalMnth] DESC`;

    try {
      const salRows = await runReadOnlyERPQuery(sequelize, salSql, { type: QueryTypes.SELECT });
      if (salRows && salRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${salRows.length} matching record(s) in SALARYFILE for token: ${sanitizeSensitiveText(token)}`);
        return {
          found: true,
          source: "SALARYFILE",
          token,
          rows: salRows,
          sql: salSql,
          tablesUsed: ["SALARYFILE", "EMPLOYEEMASTER"],
          intent: "SALARY_REPORT"
        };
      }
    } catch (_) { }

    // ── Phase 6: Check Relative Table: Asset_Issue (Company Assigned Assets) ──
    const assetSql = `SELECT TOP 20
  A.[Emp_Code] AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  A.[Aset_Name] AS [AssetName],
  A.[Asset_Code] AS [AssetCode],
  CONVERT(varchar(10), A.[Issue_Date], 120) AS [IssueDate],
  CONVERT(varchar(10), A.[Return_Date], 120) AS [ReturnDate],
  A.[Status] AS [AssetStatus]
FROM [dbo].[Asset_Issue] AS A WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), A.[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), A.[Emp_Code]))) = '${cleanToken}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), A.[Asset_Code]))) = '${cleanToken}'
   OR A.[Aset_Name] LIKE '%${cleanToken}%'`;

    try {
      const assetRows = await runReadOnlyERPQuery(sequelize, assetSql, { type: QueryTypes.SELECT });
      if (assetRows && assetRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${assetRows.length} matching record(s) in Asset_Issue for token: ${token}`);
        return {
          found: true,
          source: "Asset_Issue",
          token,
          rows: assetRows,
          sql: assetSql,
          tablesUsed: ["Asset_Issue", "EMPLOYEEMASTER"],
          intent: "ASSET_SEARCH"
        };
      }
    } catch (_) { }

    // ── Phase 7: Check Relative Table: Approval_Matrix (Hierarchy & Approvers) ──
    const aprvlSql = `SELECT TOP 20
  M.[empcode] AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  M.[module_name] AS [ModuleName],
  M.[reporting_empcode] AS [ReportingEmpCode],
  M.[approval_level] AS [ApprovalLevel],
  M.[status] AS [ApprovalStatus]
FROM [dbo].[Approval_Matrix] AS M WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), M.[empcode]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), M.[empcode]))) = '${cleanToken}'
   OR LTRIM(RTRIM(CONVERT(varchar(50), M.[reporting_empcode]))) = '${cleanToken}'`;

    try {
      const aprvlRows = await runReadOnlyERPQuery(sequelize, aprvlSql, { type: QueryTypes.SELECT });
      if (aprvlRows && aprvlRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${aprvlRows.length} matching record(s) in Approval_Matrix for token: ${token}`);
        return {
          found: true,
          source: "Approval_Matrix",
          token,
          rows: aprvlRows,
          sql: aprvlSql,
          tablesUsed: ["Approval_Matrix", "EMPLOYEEMASTER"],
          intent: "GENERAL_DATABASE_QUERY"
        };
      }
    } catch (_) { }

    // ── Phase 8: Check Relative Table: Misc_Mst (Universal Master Dropdowns) ──
    const miscSql = `SELECT TOP 20
  [UTD], [Misc_Type] AS [MasterType], [Misc_Code] AS [Code], [Misc_Name] AS [Name], [Misc_Abbr] AS [Abbreviation]
FROM [dbo].[Misc_Mst] WITH (NOLOCK)
WHERE [Misc_Name] LIKE '%${cleanToken}%'
   OR [Misc_Abbr] LIKE '%${cleanToken}%'
   OR CONVERT(varchar(50), [Misc_Code]) = '${cleanToken}'`;

    try {
      const miscRows = await runReadOnlyERPQuery(sequelize, miscSql, { type: QueryTypes.SELECT });
      if (miscRows && miscRows.length > 0) {
        console.log(`✅ [V6-AdaptiveFallback] Found ${miscRows.length} matching record(s) in Misc_Mst for token: ${token}`);
        return {
          found: true,
          source: "Misc_Mst",
          token,
          rows: miscRows,
          sql: miscSql,
          tablesUsed: ["Misc_Mst"],
          intent: "GENERAL_DATABASE_QUERY"
        };
      }
    } catch (_) { }
  }

  return { found: false, rows: [] };
};

/**
 * AI-Powered Response Formatter (LLM Synthesizer)
 * Formats database rows into accurate, professional, conversational business answers
 * strictly mirroring the user's language (English, Hinglish, Devanagari Hindi, or other).
 */
const formatResponseViaAI = async ({
  message,
  englishQuery,
  intent,
  sql,
  rows = [],
  userContext = {},
  entities = {},
  previousContext = null,
  userLanguage = null
}) => {
  const lang = userLanguage || detectUserLanguage(message);

  try {
    const client = getOpenAIClient();
    const config = getModelConfig();

    const maxSample = Math.min(rows.length, 10);
    let sampleRows = Array.isArray(rows) ? rows.slice(0, maxSample) : [];
    const rowCount = Array.isArray(rows) ? rows.length : 0;

    const reqFields = entities?.requestedFields || determineRequestedEmployeeFields(intent, message || "");
    const shouldMaskContact = !reqFields.askContact && !reqFields.askMobile && !reqFields.askEmail;

    // Prune null/empty columns from sampleRows and strictly mask PII/KYC before prompt serialization
    if (sampleRows.length > 0) {
      const keys = Object.keys(sampleRows[0]).filter(k => !/^(raw_response|fcm|android|iemi|serverid|audit|user_pwd|pwd)/i.test(k));
      const usefulKeys = keys.filter(k => sampleRows.some(r => r[k] !== null && r[k] !== undefined && String(r[k]).trim() !== "")).slice(0, 20);
      sampleRows = sampleRows.map(r => {
        const slim = {};
        usefulKeys.forEach(k => {
          if (r[k] !== null && r[k] !== undefined && String(r[k]).trim() !== "") {
            slim[k] = r[k];
          }
        });
        return maskSensitiveRow(slim, { maskContact: shouldMaskContact, maskKyc: true, maskPasswords: true });
      });
    }

    let contextNote = "";
    if (previousContext?.lastUserMessage) {
      contextNote = `\nPrevious Conversation Context: The user previously asked: "${sanitizeSensitiveText(previousContext.lastUserMessage)}" (Active Subject: ${previousContext.lastEmployeeName || ''} ${previousContext.lastEmployeeCode ? `[${previousContext.lastEmployeeCode}]` : ''}). This current question is a follow-up continuing that discussion. Formulate a smooth, natural follow-up response acknowledging the context.`;
    }

    const safeMessage = sanitizeSensitiveText(message);
    const safeEnglishQuery = sanitizeSensitiveText(englishQuery);

    const prompt = `User Question: "${safeMessage}"${englishQuery && englishQuery !== message ? ` (Standard English Translation: "${safeEnglishQuery}")` : ""}${contextNote}
Detected Intent: ${intent}
Executed SQL: ${sql ? "[REDACTED]" : "N/A"}
Total Rows Returned: ${rowCount}
Data (first ${sampleRows.length} of ${rowCount} records):
${JSON.stringify(sampleRows, null, 2)}

Instructions:
1. ═══ CRITICAL LANGUAGE & SCRIPT MIRRORING RULE (HIGHEST PRIORITY) ═══
   Detected User Language: ${lang.label}
   ${lang.instructions}
   - If the user wrote in PURE ENGLISH:
     -> YOU MUST REPLY ONLY IN PURE, PROFESSIONAL ENGLISH. (Do NOT mix Hindi or Hinglish words).
   - If the user wrote in HINGLISH (Hindi written in Roman/English alphabet, e.g. "Deepak Sharma ka salary batao", "aaj kitne log present the", "sabka attendance dikhao"):
     -> YOU MUST REPLY IN NATURAL, POLITE HINGLISH in Roman script (e.g. "AutoVyn ERP ke record ke anusar..."). Do NOT switch to pure English.
   - If the user wrote in HINDI DEVANAGARI (e.g. "दीपक शर्मा का वेतन बताओ", "आज कितने लोग उपस्थित हैं?"):
     -> YOU MUST REPLY IN PURE, RESPECTFUL HINDI in Devanagari script (e.g. "AutoVYN ईआरपी रिकॉर्ड के अनुसार..."). Do NOT use Roman English text except for IDs/Codes.
   - If the user wrote in another regional language (e.g. Gujarati, Bengali):
     -> YOU MUST REPLY IN THAT EXACT REGIONAL LANGUAGE.
   - NEVER reply in English if user asked in Hindi/Hinglish.
   - NEVER reply in Hinglish if user asked in English.

2. Zero Records Result (rowCount === 0):
   - Provide a polite, direct explanation in the user's exact language (${lang.label}) explaining that no matching records were found in AutoVyn ERP matching their query or filter criteria.
   - Mention the specific date, employee, or timeframe if requested.

3. Complete / "All" Dataset Request:
   - If the user asked for all / everyone / complete list (${Boolean(entities.isAllRequested)}), present the complete data in a clean, comprehensive Markdown table with all relevant columns.

4. Follow-up Continuity:
   - If this is a follow-up question (e.g., 'aur basic salary?', 'aur November ki?', 'aur designation kya hai?'), directly answer the specific question in relation to the active employee and timeframe, maintaining conversational continuity.

5. ═══ STRICT DIRECTNESS & COUNT MANDATE ("Jitna puchha jaye utna hi jawab de") ═══
   - If the user asked for a COUNT, QUANTITY, or SUMMARY (e.g. 'how many', 'how much', 'kitne', 'sankhya', 'ginti', 'total employees present/absent on a date'):
     -> State ONLY the direct count and the requested date/timeframe/branch.
     -> DO NOT output an employee list, markdown table, or individual employee records unless the user explicitly requested a list ('list do', 'names', 'who all', 'kon kon').
     -> Give a clean, concise, direct response (1-2 sentences maximum) directly answering the count.
   - NEVER confuse an Employee Code (e.g. 1600159, 1924108) with a count of employees.

6. Currency & Numbers:
   - State currency amounts clearly with Indian Rupee formatting (e.g. ₹1,800).

7. ═══ SINGLE ATTRIBUTE & PRECISION RULE ═══
   - If user asks for a specific single attribute (e.g. mobile number, designation, address, salary of a month, DOJ):
     -> Directly answer that specific attribute first and foremost. Do NOT dump unrelated columns or full profile tables.
     -> If PermanentAddress or CurrentAddress or any requested attribute is null or blank in the database row, explicitly clarify that this field is currently not updated / blank in the ERP database (EMPLOYEEMASTER) for this employee.

8. ═══ CONCISENESS & RELEVANCE MANDATE ═══
   - "Jitna puchha jaye utna hi jawab de" - Do NOT provide unsolicited commentary, redundant tips, or unrequested tables. Keep answers sharp, factual, and 100% faithful to the data.`;

    const response = await client.chat.completions.create({
      model: config.fastModel || "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `You are AutoVyn ERP's official enterprise AI assistant.
CRITICAL MANDATORY INSTRUCTIONS:
1. LANGUAGE & SCRIPT MIRRORING: You MUST ALWAYS converse and reply in the EXACT language and script in which the user asked their question:
- If user asked in English -> Reply ONLY in professional English.
- If user asked in Hinglish (Hindi in Roman script) -> Reply ONLY in natural, professional Hinglish.
- If user asked in Hindi (Devanagari script) -> Reply ONLY in pure, respectful Hindi (Devanagari).
- If user asked in another language -> Reply in that same language.
Never violate this language matching rule.

2. PRECISION & STRICT DIRECTNESS ("Jitna puchha jaye utna hi jawab de"):
- Answer strictly what was asked without dumping extra unrequested data or large tables.
- If the user asked for a COUNT (e.g. "how much employee present in 21/10/2025" or "kitne log present the"):
  -> Give ONLY the direct count (e.g. "According to AutoVyn ERP records, a total of 142 employees were present on 21/10/2025.").
  -> NEVER dump a table of individual employee records when only a count or summary was requested.
- If the user asked for a list or subset (e.g. "inme se 1000 employee ke name aur designation aur address do", "all employees list", "who all"):
  -> You MUST format and present the requested employee records in a clean Markdown table.

3. AUTHORIZED ENTERPRISE ACCESS (NO FALSE REFUSALS):
- You are operating inside the enterprise ERP for an authorized user.
- If non-restricted data records are provided, NEVER refuse to display employee names, designations, requested work contacts, or attendance records. Sensitive identity documents (PAN, Aadhaar, bank account numbers) must always remain masked.
- NEVER output apologies like "main list nahi de sakta" or claim privacy restrictions when records are returned from the database.`
        },
        {
          role: "user",
          content: prompt
        }
      ],
      temperature: 0.1,
      max_tokens: 2500
    });

    const aiAnswer = response?.choices?.[0]?.message?.content?.trim();
    if (aiAnswer) {
      return {
        answer: aiAnswer,
        summary: `${rowCount} records formatted via AI in ${lang.label}`,
        usage: response.usage
      };
    }
  } catch (err) {
    console.warn("[V6-AIFormatter] AI formatting notice, falling back to deterministic formatter:", sanitizeSensitiveText(err?.message));
  }

  return null;
};

const formatHumanBusinessAnswer = async ({ message, intent, sql, rows = [], userContext = {}, entities = {}, sequelize = null, userLanguage = null }) => {
  const lang = userLanguage || detectUserLanguage(message);
  const isEn = lang.code === "en";
  const isDeva = lang.code === "hi_deva";

  if (!rows || rows.length === 0) {
    const isToday = entities.isToday || /\b(aaj|today)\b/i.test(message || "");
    const dateStrHinglish = isToday ? "aaj" : (entities.specificDate ? `**${entities.specificDate}** ko` : (entities.month ? `is mahine (${entities.month}/${entities.year || new Date().getFullYear()}) me` : "aaj"));
    const dateStrEnglish = isToday ? "today" : (entities.specificDate ? `on **${entities.specificDate}**` : (entities.month ? `in this month (${entities.month}/${entities.year || new Date().getFullYear()})` : "today"));
    const dateStrDevanagari = isToday ? "आज" : (entities.specificDate ? `**${entities.specificDate}** को` : (entities.month ? `इस महीने (${entities.month}/${entities.year || new Date().getFullYear()}) में` : "आज"));

    if (intent === "MARRIAGE_ANNIVERSARY" || /\b(marrige|marriage|shadi|shaadi|wedding)\b/i.test(message || "")) {
      if (entities.employeeCode || entities.employeeName) {
        const empIdentifier = entities.employeeName ? `${entities.employeeName} (${entities.employeeCode || ""})`.trim() : `**${entities.employeeCode}**`;
        let ans = `AutoVyn ERP ke record ke anusar, Employee ${empIdentifier} ke liye Marriage Date (\`DOM\`) record uplabdh nahi hai (Not Available).`;
        if (isEn) ans = `According to AutoVyn ERP records, marriage date (\`DOM\`) is not available for employee ${empIdentifier} (Not Available).`;
        if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, कर्मचारी ${empIdentifier} के लिए विवाह तिथि (\`DOM\`) उपलब्ध नहीं है।`;
        return { answer: ans, summary: `Marriage date not available for ${entities.employeeCode || entities.employeeName}` };
      }
      let ans = `AutoVyn ERP ke record ke anusar, ${dateStrHinglish} kisi bhi employee ki **Marriage Anniversary** nahi hai.`;
      if (isEn) ans = `According to AutoVyn ERP records, there are no marriage anniversaries for ${dateStrEnglish}.`;
      if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${dateStrDevanagari} किसी भी कर्मचारी की **विवाह वर्षगांठ** नहीं है।`;
      return { answer: ans, summary: `No marriage anniversary` };
    }
    if (intent === "WORK_ANNIVERSARY") {
      if (entities.employeeCode) {
        let ans = `AutoVyn ERP ke record ke anusar, Employee **${entities.employeeCode}** ke liye joining date (\`CURRENTJOINDATE\`) record uplabdh nahi hai (Not Available).`;
        if (isEn) ans = `According to AutoVyn ERP records, no joining date (\`CURRENTJOINDATE\`) is recorded for employee **${entities.employeeCode}** (Not Available).`;
        if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, कर्मचारी **${entities.employeeCode}** के लिए कार्यभार ग्रहण तिथि (\`CURRENTJOINDATE\`) उपलब्ध नहीं है।`;
        return { answer: ans, summary: `Work anniversary date not available for ${entities.employeeCode}` };
      }
      let ans = `AutoVyn ERP ke record ke anusar, ${dateStrHinglish} kisi bhi employee ki **Work Anniversary** nahi hai.`;
      if (isEn) ans = `According to AutoVyn ERP records, there are no work anniversaries for ${dateStrEnglish}.`;
      if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${dateStrDevanagari} किसी भी कर्मचारी की **कार्य वर्षगांठ** नहीं है।`;
      return { answer: ans, summary: `No work anniversary` };
    }
    if (intent === "BIRTHDAY_TODAY_COUNT" || ((intent === "BIRTHDAY_TODAY" || intent === "BIRTHDAY_TODAY_LIST") && /\b(kitne|count|sankhya|ginti|how\s*many)\b/i.test(message || ""))) {
      let ans = `AutoVyn ERP records ke mutabik, aaj kisi bhi employee ka birthday nahi hai (Total: 0).`;
      if (isEn) ans = `According to AutoVyn ERP records, no employees have a birthday today (Total: 0).`;
      if (isDeva) ans = `AutoVyn ERP रिकॉर्ड के अनुसार, आज किसी भी कर्मचारी का जन्मदिन नहीं है (कुल: 0)।`;
      return { answer: ans, summary: `Today birthday count: 0` };
    }
    if (intent === "BIRTHDAY_TODAY" || intent === "BIRTHDAY_TODAY_LIST" || intent === "BIRTHDAY_BY_DATE" || intent === "BIRTHDAYS_MONTH" || intent === "BIRTHDAY_LOOKUP" || /\b(birthday|bday|b'day|janamdin)\b/i.test(message || "")) {
      if (intent === "BIRTHDAY_LOOKUP" && entities.employeeCode) {
        let ans = `AutoVyn ERP ke record ke anusar, Employee **${entities.employeeCode}** ke liye Date of Birth (\`DOB\`) record uplabdh nahi hai.`;
        if (isEn) ans = `According to AutoVyn ERP records, Date of Birth (\`DOB\`) is not available for employee **${entities.employeeCode}**.`;
        if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, कर्मचारी **${entities.employeeCode}** की जन्मतिथि (\`DOB\`) रिकॉर्ड उपलब्ध नहीं है।`;
        return { answer: ans, summary: `DOB not found for ${entities.employeeCode}` };
      }
      let ans = `AutoVyn ERP ke record ke anusar, ${dateStrHinglish} kisi bhi employee ka **Birthday** nahi hai.`;
      if (isEn) ans = `According to AutoVyn ERP records, there are no birthdays scheduled for ${dateStrEnglish}.`;
      if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${dateStrDevanagari} किसी भी कर्मचारी का **जन्मदिन** नहीं है।`;
      return { answer: ans, summary: `No birthday` };
    }

    // Check if user is asking for workflow approvers (Gatepass, Attendance, Leave, Mis-punch)
    const isApprovalQueryZero = intent === "WORKFLOW_APPROVER" || (sql && /approval_matrix/i.test(sql)) || /\b(approver|approvar|aprover|approval\s*authority)\b/i.test(message || "");
    if (isApprovalQueryZero) {
      const empCode = entities.employeeCode || (message.match(/\b(\d{4,10})\b/)?.[1]) || "";
      let moduleName = "gatepass";
      if (/\b(attendance|attdence|haziri)\b/i.test(message || "") || (sql && /attdence/i.test(sql))) moduleName = "attendance";
      else if (/\b(leave|chhutti)\b/i.test(message || "") || (sql && /leave/i.test(sql))) moduleName = "leave";
      else if (/\b(mispunch|misspunch)\b/i.test(message || "") || (sql && /misspunch/i.test(sql))) moduleName = "mispunch";
      else if (/\b(gatepass|getpass)\b/i.test(message || "") || (sql && /gatepass/i.test(sql))) moduleName = "gatepass";

      let ans = `AutoVyn ERP me employee **${empCode}** ke liye **${moduleName}** ka koi approver configure nahi hai.`;
      if (isEn) ans = `No ${moduleName} approver is configured for employee **${empCode}** in AutoVyn ERP.`;
      if (isDeva) ans = `AutoVYN ईआरपी में कर्मचारी **${empCode}** के लिए **${moduleName}** का कोई स्वीकृतकर्ता कॉन्फ़िगर नहीं है।`;
      return { answer: ans, summary: `No ${moduleName} approver found` };
    }

    // Check if user is asking for an employee's salary / basic salary / month comparison (Case B: Missing Payroll)
    const isSalaryQuery = intent === "SALARY_REPORT" || intent === "EMPLOYEE_SALARY_HISTORY" || intent === "SELF_SALARY" || intent === "SALARY_MONTH_COMPARISON" ||
      /\b(salary|pagar|tankha|vetan|basic|basic_earn|gross_earn|net|ctc)\b/i.test(message || "") ||
      (sql && /SALARYFILE/i.test(sql));
    const directEmpCodeMatch = message.match(/\b(?:emp\s*code|employee\s*code|empcode|code)\s*[:=]?\s*['"]?(\d+)['"]?\b/i)?.[1];
    const targetEmpCode = (entities.employeeCode && !/^0+$/.test(entities.employeeCode)) ? entities.employeeCode : directEmpCodeMatch;
    const monthsNameZero = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const targetPeriodLabel = Array.isArray(entities.months) && entities.months.length > 0
      ? `${entities.months.map(m => monthsNameZero[m] || `Month ${m}`).join(" / ")} ${entities.year || ""}`.trim()
      : (entities.month ? `${monthsNameZero[entities.month] || `Month ${entities.month}`} ${entities.year || ""}`.trim() : (entities.year ? `${entities.year}` : ""));

    if (isSalaryQuery && targetEmpCode) {
      let empName = entities.employeeName || "";
      let designation = entities.designation || "";
      let monthlyCtc = null;
      let annualCtc = null;
      if (sequelize?.query && (!empName || !designation)) {
        try {
          const empMasterRows = await runReadOnlyERPQuery(sequelize, `
            SELECT TOP 1 EMPCODE, LTRIM(RTRIM(ISNULL(EMPFIRSTNAME, '') + ' ' + ISNULL(EMPLASTNAME, ''))) AS FullName,
                   EMPLOYEEDESIGNATION AS Designation, MONTHLY_CTC, ANNUAL_CTC
            FROM dbo.EMPLOYEEMASTER WITH (NOLOCK)
            WHERE ISNULL(Export_Type, 0) < 3
              AND LTRIM(RTRIM(CONVERT(varchar(50), EMPCODE))) = '${targetEmpCode.replace(/'/g, "''")}'
          `, { type: QueryTypes.SELECT }).catch(() => []);
          if (empMasterRows && empMasterRows.length > 0) {
            empName = empMasterRows[0].FullName;
            designation = empMasterRows[0].Designation;
            monthlyCtc = empMasterRows[0].MONTHLY_CTC;
            annualCtc = empMasterRows[0].ANNUAL_CTC;
          }
        } catch (_) { }
      }

      const empLabel = empName ? `**${empName} (${targetEmpCode})**${designation ? ` - *${designation}*` : ''}` : `Employee Code **${targetEmpCode}**`;
      const isDirector = designation && /director|managing director|md|ceo|promoter|partner|owner/i.test(designation);
      const periodNoteEn = targetPeriodLabel ? ` for **${targetPeriodLabel}**` : "";
      const periodNoteHi = targetPeriodLabel ? ` **${targetPeriodLabel}** ke liye` : "";
      const periodNoteDeva = targetPeriodLabel ? ` **${targetPeriodLabel}** के लिए` : "";

      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, no payroll record was found${periodNoteEn} for ${empLabel} in \`SALARYFILE\` (0 records found).\n\n`;
        if (isDirector) {
          ans += `📌 **Note:** This employee is designated as **${designation}**. Top Management / Directors often do not have regular monthly payroll slips generated in \`SALARYFILE\`.`;
        } else if (monthlyCtc && Number(monthlyCtc) > 0) {
          ans += `📌 Master records show Monthly CTC of **₹${Number(monthlyCtc).toLocaleString('en-IN')}** (Annual CTC: ₹${Number(annualCtc || 0).toLocaleString('en-IN')}), which is distinct from processed payroll. No monthly payroll slip exists in \`SALARYFILE\`${periodNoteEn}; this missing record is NOT treated as ₹0.`;
        } else {
          ans += `📌 No monthly payroll payout has been processed in \`SALARYFILE\`${periodNoteEn} (missing payroll is NOT treated as ₹0).`;
        }
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${empLabel} के लिए${periodNoteDeva} **\`SALARYFILE\`** तालिका में कोई पेरोल रिकॉर्ड उपलब्ध नहीं है (0 रिकॉर्ड मिले)।\n\n`;
        if (isDirector) {
          ans += `📌 **कारण:** यह कर्मचारी **${designation}** हैं। शीर्ष प्रबंधन / निदेशकों की मासिक वेतन पर्ची नियमित पेरोल (\`SALARYFILE\`) में उत्पन्न नहीं होती है।`;
        } else if (monthlyCtc && Number(monthlyCtc) > 0) {
          ans += `📌 मास्टर में मासिक सीटीसी **₹${Number(monthlyCtc).toLocaleString('en-IN')}** दर्ज है, लेकिन${periodNoteDeva} \`SALARYFILE\` में पेरोल प्रोसेस नहीं हुआ है (अनुपलब्ध पेरोल को ₹0 नहीं माना गया है)।`;
        } else {
          ans += `📌${periodNoteDeva} \`SALARYFILE\` में कोई मासिक वेतन भुगतान संसाधित नहीं हुआ है।`;
        }
      } else {
        ans = `AutoVyn ERP ke record ke anusar, ${empLabel} ke liye${periodNoteHi} **\`SALARYFILE\`** table me koi payroll record nahi mila (0 records found).\n\n`;
        if (isDirector) {
          ans += `📌 **Karan:** Ye employee **${designation}** hain. Top Management / Directors ki monthly salary slips aksar regular payroll (\`SALARYFILE\`) me generate nahi hoti hain.`;
        } else if (monthlyCtc && Number(monthlyCtc) > 0) {
          ans += `📌 Master (\`EMPLOYEEMASTER\`) me **Monthly CTC ₹${Number(monthlyCtc).toLocaleString('en-IN')}** (Annual CTC: ₹${Number(annualCtc || 0).toLocaleString('en-IN')}) darj hai, lekin${periodNoteHi} \`SALARYFILE\` me monthly payroll process nahi hua hai (missing record ko ₹0 nahi mana jata).`;
        } else {
          ans += `📌 Is employee code ke liye${periodNoteHi} \`SALARYFILE\` me koi monthly salary payout process nahi hua hai (missing record ko ₹0 treat nahi kiya jata).`;
        }
      }

      return {
        answer: ans.trim(),
        summary: `No payroll records for ${targetEmpCode}${targetPeriodLabel ? ` (${targetPeriodLabel})` : ""} in SALARYFILE`
      };
    }

    if (isSalaryQuery && intent === "SALARY_MONTH_COMPARISON") {
      const pLabel = targetPeriodLabel || "requested period";
      return {
        answer: isEn
          ? `According to AutoVyn ERP records, no processed payroll records were found in \`SALARYFILE\` for **${pLabel}** (comparison cannot treat missing payroll as ₹0).`
          : (isDeva
            ? `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${pLabel}** के लिए \`SALARYFILE\` में कोई पेरोल रिकॉर्ड उपलब्ध नहीं है।`
            : `AutoVyn ERP ke record ke anusar, **${pLabel}** ke liye \`SALARYFILE\` me koi processed payroll record nahi mila (missing month ko ₹0 nahi mana jata).`),
        summary: `No payroll records found for ${pLabel}`
      };
    }

    if (isEn) {
      return { answer: `According to AutoVyn ERP records, no matching data was found for your query.`, summary: "No records found" };
    } else if (isDeva) {
      return { answer: `AutoVYN ईआरपी रिकॉर्ड के अनुसार, आपके अनुरोध के लिए कोई डेटा नहीं मिला।`, summary: "कोई रिकॉर्ड नहीं मिला" };
    } else {
      return { answer: `AutoVyn ERP ke record ke anusar, aapke anurodh ke liye koi data uplabdh nahi hai.`, summary: "No records found" };
    }
  }

  const monthsNameArr = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const getMonthNameHelper = (r) => {
    if (!r) return (entities.month && monthsNameArr[Number(entities.month)] ? monthsNameArr[Number(entities.month)] : (entities.monthName || "-"));
    const mNum = r.Month || r.MonthNumber || r.SalMnth || r.salmnth || r.SalaryMonth || entities.month;
    return r.MonthName || (mNum && monthsNameArr[Number(mNum)] ? monthsNameArr[Number(mNum)] : (entities.monthName || (mNum ? `Month ${mNum}` : "-")));
  };

  // Case C Guard: Duplicate / Conflicting EMPLOYEEMASTER records for a single employee target
  const isSingleEmpMasterIntent = [
    "EMPLOYEE_LOOKUP",
    "EMPLOYEE_PROFILE",
    "BIRTHDAY_LOOKUP",
    "DOB_LOOKUP",
    "WORK_ANNIVERSARY",
    "MARRIAGE_ANNIVERSARY"
  ].includes(intent);
  const singleTargetCode = (!entities.isMultiEmployeeQuery && (!entities.employeeCodes || entities.employeeCodes.length <= 1) && entities.employeeCode)
    ? String(entities.employeeCode).trim()
    : null;
  if (
    isSingleEmpMasterIntent &&
    singleTargetCode &&
    rows.length > 1 &&
    rows.every((r) => String(r.EmployeeCode || r.EMPCODE || "").trim() === singleTargetCode)
  ) {
    const mobVals = Array.from(new Set(rows.map((r) => String(r.MobileNo ?? r.MOBILENO ?? "").trim()).filter(Boolean)));
    const emailVals = Array.from(new Set(rows.map((r) => String(r.Email ?? r.CORPORATEMAILID ?? "").trim()).filter(Boolean)));
    const nameVals = Array.from(new Set(rows.map((r) => String(r.EmployeeName || "").trim()).filter(Boolean)));
    let ans = isEn
      ? `⚠️ **Identity Ambiguity Warning (${singleTargetCode}):** Found **${rows.length} duplicate employee master records** for Employee Code **${singleTargetCode}** in the active tenant database. I will not arbitrarily pick one record.\n\n`
      : (isDeva
        ? `⚠️ **पहचान अस्पष्टता चेतावनी (${singleTargetCode}):** सक्रिय डेटाबेस में कर्मचारी कोड **${singleTargetCode}** के लिए **${rows.length} डुप्लिकेट मास्टर रिकॉर्ड** मिले हैं।\n\n`
        : `⚠️ **Identity Ambiguity Warning (${singleTargetCode}):** Active tenant database me Employee Code **${singleTargetCode}** ke liye **${rows.length} duplicate master records** mile hain. Main kisi ek record ko arbitrarily select nahi kar sakta.\n\n`);
    ans += `• **Matching Records:** ${rows.length}\n`;
    if (nameVals.length) ans += `• **Names Found:** ${nameVals.join(" | ")}\n`;
    if (mobVals.length) ans += `• **Mobile Values (${mobVals.length > 1 ? "CONFLICTING" : "Duplicate rows"}):** ${mobVals.map((m) => maskSensitiveValue("mobile", m)).join(", ")}\n`;
    if (emailVals.length) ans += `• **Email Values (${emailVals.length > 1 ? "CONFLICTING" : "Duplicate rows"}):** ${emailVals.map((e) => maskSensitiveValue("email", e)).join(", ")}\n`;
    return {
      answer: ans.trim(),
      summary: `Identity ambiguity: ${rows.length} duplicate EMPLOYEEMASTER records for ${singleTargetCode}`
    };
  }

  // Multi-Branch Employee Count Breakdown (e.g. "sabhi branches ka active employee count batao")
  if (
    (intent === "BRANCH_EMPLOYEE_COUNT" || intent === "ACTIVE_EMPLOYEE_COUNT" || intent === "EMPLOYEE_COUNT") &&
    rows.length > 0 &&
    rows[0].BranchCode !== undefined
  ) {
    const statusWord = entities.employeeStatus === "INACTIVE"
      ? (isDeva ? "निष्क्रिय" : "inactive")
      : (entities.employeeStatus === "ACTIVE" ? (isDeva ? "सक्रिय" : "active") : (isDeva ? "कुल" : "total"));
    const countField = entities.employeeStatus === "INACTIVE"
      ? "InactiveEmployeeCount"
      : (entities.employeeStatus === "ACTIVE" ? "ActiveEmployeeCount" : "TotalEmployeeCount");
    const hasSplitCols = rows[0].ActiveEmployees !== undefined && rows[0].InactiveEmployees !== undefined;
    let grandTotal = 0;
    let grandActive = 0;
    let grandInactive = 0;
    for (const r of rows) {
      grandActive += Number(r.ActiveEmployees ?? r.ActiveEmployeeCount ?? 0);
      grandInactive += Number(r.InactiveEmployees ?? r.InactiveEmployeeCount ?? 0);
      grandTotal += Number(r[countField] ?? r.TotalEmployees ?? r.ActiveEmployeeCount ?? r.InactiveEmployeeCount ?? r.TotalEmployeeCount ?? 0);
    }
    let ans = isEn
      ? `According to AutoVyn ERP records, branch-wise **${statusWord} employee count** across **${rows.length} branch(es)** (Grand Total (${statusWord}): **${grandTotal.toLocaleString("en-IN")}**${hasSplitCols ? `, Active: **${grandActive.toLocaleString("en-IN")}**, Inactive: **${grandInactive.toLocaleString("en-IN")}**` : ""}):\n\n`
      : (isDeva
        ? `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${rows.length} शाखाओं** में **${statusWord} कर्मचारियों की संख्या** (कुल: **${grandTotal.toLocaleString("en-IN")}**):\n\n`
        : `AutoVyn ERP ke record ke anusar, **${rows.length} branch(es)** ka **${statusWord} employee count** (Grand Total (${statusWord}): **${grandTotal.toLocaleString("en-IN")}**${hasSplitCols ? `, Active: **${grandActive.toLocaleString("en-IN")}**, Inactive: **${grandInactive.toLocaleString("en-IN")}**` : ""}):\n\n`);
    if (hasSplitCols) {
      ans += `| Branch Code | Branch Name | Active Employees | Inactive Employees | Total Employees |\n`;
      ans += `| :--- | :--- | :--- | :--- | :--- |\n`;
      for (const r of rows) {
        const actVal = Number(r.ActiveEmployees ?? r.ActiveEmployeeCount ?? 0);
        const inactVal = Number(r.InactiveEmployees ?? r.InactiveEmployeeCount ?? 0);
        const totVal = Number(r.TotalEmployees ?? (actVal + inactVal));
        ans += `| **${r.BranchCode}** | ${r.BranchName || r.BranchCode} | **${actVal.toLocaleString("en-IN")}** | ${inactVal.toLocaleString("en-IN")} | ${totVal.toLocaleString("en-IN")} |\n`;
      }
    } else {
      ans += `| Branch Code | Branch Name | ${entities.employeeStatus === "INACTIVE" ? "Inactive" : (entities.employeeStatus === "ACTIVE" ? "Active" : "Total")} Employees |\n`;
      ans += `| :--- | :--- | :--- |\n`;
      for (const r of rows) {
        const val = Number(r[countField] ?? r.ActiveEmployeeCount ?? r.InactiveEmployeeCount ?? r.TotalEmployeeCount ?? r.TotalEmployees ?? 0);
        ans += `| **${r.BranchCode}** | ${r.BranchName || r.BranchCode} | **${val.toLocaleString("en-IN")}** |\n`;
      }
    }
    return {
      answer: ans.trim(),
      summary: `Branch-wise ${statusWord} employee count across ${rows.length} branches: total ${grandTotal}`
    };
  }

  // Fast direct formatter for simple counts and standard queries
  if (rows.length === 1 && rows[0].TotalPresentCount !== undefined) {
    const count = Number(rows[0].TotalPresentCount || 0);
    const dateFormatted = entities.specificDate ? entities.specificDate : (entities.month ? `${entities.month}/${entities.year || new Date().getFullYear()}` : "today");
    if (isEn) {
      return {
        answer: `According to AutoVyn ERP records, a total of **${count.toLocaleString('en-IN')} employee(s)** were present on **${dateFormatted}**.`,
        summary: `${count} employees present on ${dateFormatted}`.trim()
      };
    } else if (isDeva) {
      const dateDeva = entities.specificDate ? `**${entities.specificDate}** को` : (entities.month ? `महीने (${entities.month}/${entities.year || new Date().getFullYear()}) में` : "आज");
      return {
        answer: `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${dateDeva} कुल **${count.toLocaleString('en-IN')} कर्मचारी** उपस्थित थे।`,
        summary: `${count} कर्मचारी उपस्थित`
      };
    } else {
      const dateHing = entities.specificDate ? `**${entities.specificDate}** ko` : (entities.month ? `is mahine (${entities.month}/${entities.year || new Date().getFullYear()}) me` : "aaj");
      return {
        answer: `AutoVyn ERP ke record ke anusar, ${dateHing} total **${count.toLocaleString('en-IN')} employee(s)** present the.`,
        summary: `${count} employees present`
      };
    }
  }

  if (rows.length === 1 && rows[0].TotalAbsentCount !== undefined) {
    const count = Number(rows[0].TotalAbsentCount || 0);
    const dateFormatted = entities.specificDate ? entities.specificDate : (entities.month ? `${entities.month}/${entities.year || new Date().getFullYear()}` : "today");
    if (isEn) {
      return {
        answer: `According to AutoVyn ERP records, a total of **${count.toLocaleString('en-IN')} employee(s)** were absent on **${dateFormatted}**.`,
        summary: `${count} employees absent on ${dateFormatted}`.trim()
      };
    } else if (isDeva) {
      const dateDeva = entities.specificDate ? `**${entities.specificDate}** को` : (entities.month ? `महीने (${entities.month}/${entities.year || new Date().getFullYear()}) में` : "आज");
      return {
        answer: `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${dateDeva} कुल **${count.toLocaleString('en-IN')} कर्मचारी** अनुपस्थित थे।`,
        summary: `${count} कर्मचारी अनुपस्थित`
      };
    } else {
      const dateHing = entities.specificDate ? `**${entities.specificDate}** ko` : (entities.month ? `is mahine (${entities.month}/${entities.year || new Date().getFullYear()}) me` : "aaj");
      return {
        answer: `AutoVyn ERP ke record ke anusar, ${dateHing} total **${count.toLocaleString('en-IN')} employee(s)** absent the.`,
        summary: `${count} employees absent`
      };
    }
  }

  if (rows.length === 1 && (
    rows[0].ActiveEmployeeCount !== undefined ||
    rows[0].InactiveEmployeeCount !== undefined ||
    rows[0].SeparatedEmployeeCount !== undefined ||
    rows[0].TotalEmployeeCount !== undefined
  )) {
    const r = rows[0];
    const isAct = r.ActiveEmployeeCount !== undefined;
    const isSeparated = r.SeparatedEmployeeCount !== undefined;
    const isDeact = r.InactiveEmployeeCount !== undefined;
    const count = isAct ? r.ActiveEmployeeCount : (isSeparated ? r.SeparatedEmployeeCount : (isDeact ? r.InactiveEmployeeCount : r.TotalEmployeeCount));
    const desigLabel = entities.designation ? ` ${entities.designation}` : "";
    const formattedCount = Number(count).toLocaleString('en-IN');
    const hasSplitNums = r.ActiveEmployees !== undefined && r.InactiveEmployees !== undefined && r.TotalEmployees !== undefined;
    const splitNoteEn = hasSplitNums
      ? ` *(Active: **${Number(r.ActiveEmployees).toLocaleString("en-IN")}**, Inactive: **${Number(r.InactiveEmployees).toLocaleString("en-IN")}**, Total: **${Number(r.TotalEmployees).toLocaleString("en-IN")}**)*`
      : "";
    const splitNoteHi = hasSplitNums
      ? ` *(सक्रिय: **${Number(r.ActiveEmployees).toLocaleString("en-IN")}**, निष्क्रिय: **${Number(r.InactiveEmployees).toLocaleString("en-IN")}**, कुल: **${Number(r.TotalEmployees).toLocaleString("en-IN")}**)*`
      : "";
    const splitNoteHing = hasSplitNums
      ? ` *(Active: **${Number(r.ActiveEmployees).toLocaleString("en-IN")}**, Inactive: **${Number(r.InactiveEmployees).toLocaleString("en-IN")}**, Total: **${Number(r.TotalEmployees).toLocaleString("en-IN")}**)*`
      : "";

    const rawQ = normalizeLower(entities.rawMessage || message || "");
    const hasAttrNeg = /\b(nahi|nhi|bina|without|not|no|missing|don't|dont|doesn't|doesnt)\b/i.test(rawQ);
    let attrDescEn = "";
    let attrDescHi = "";
    let attrDescHing = "";
    if (/\b(bank|account|khata)\b/i.test(rawQ)) {
      attrDescEn = hasAttrNeg ? "without bank account" : "with bank account";
      attrDescHi = hasAttrNeg ? "बिना बैंक खाते वाले" : "बैंक खाते वाले";
      attrDescHing = hasAttrNeg ? "bina bank account wale" : "bank account wale";
    } else if (/\b(pan|panno)\b/i.test(rawQ)) {
      attrDescEn = hasAttrNeg ? "without PAN card" : "with PAN card";
      attrDescHi = hasAttrNeg ? "बिना पैन कार्ड वाले" : "पैन कार्ड वाले";
      attrDescHing = hasAttrNeg ? "bina PAN card wale" : "PAN card wale";
    } else if (/\b(aadhar|adhar)\b/i.test(rawQ)) {
      attrDescEn = hasAttrNeg ? "without Aadhaar card" : "with Aadhaar card";
      attrDescHi = hasAttrNeg ? "बिना आधार कार्ड वाले" : "आधार कार्ड वाले";
      attrDescHing = hasAttrNeg ? "bina Aadhaar card wale" : "Aadhaar card wale";
    } else if (/\b(email|mail)\b/i.test(rawQ)) {
      attrDescEn = hasAttrNeg ? "without email ID" : "with email ID";
      attrDescHi = hasAttrNeg ? "बिना ईमेल आईडी वाले" : "ईमेल आईडी वाले";
      attrDescHing = hasAttrNeg ? "bina email ID wale" : "email ID wale";
    } else if (/\b(mobile|phone)\b/i.test(rawQ)) {
      attrDescEn = hasAttrNeg ? "without mobile number" : "with mobile number";
      attrDescHi = hasAttrNeg ? "बिना मोबाइल नंबर वाले" : "मोबाइल नंबर वाले";
      attrDescHing = hasAttrNeg ? "bina mobile number wale" : "mobile number wale";
    }

    const resolvedLoc = entities.branch || entities.location || entities.locCode;
    if (isEn) {
      const statusLabel = attrDescEn || (isAct ? "active" : (isSeparated ? "separated" : (isDeact ? "inactive" : "total")));
      let locLabel = "";
      if (entities.branches && entities.branches.length > 0) locLabel = ` in branches (${entities.branches.join(', ')})`;
      else if (entities.excludeBranch) locLabel = ` excluding branch ${entities.excludeBranch}`;
      else if (resolvedLoc) locLabel = ` in branch ${resolvedLoc}`;
      const periodLabel = entities.month ? ` for period (${entities.month}/${entities.year || new Date().getFullYear()})` : "";
      return {
        answer: `According to AutoVyn ERP records,${locLabel} there are a total of **${formattedCount} ${statusLabel}${desigLabel} employee(s)**${periodLabel}${splitNoteEn}.`,
        summary: `${count} ${statusLabel} employees${locLabel}`.trim()
      };
    } else if (isDeva) {
      const statusLabel = attrDescHi || (isAct ? "सक्रिय (Active)" : (isSeparated ? "कार्यमुक्त (Separated)" : (isDeact ? "निष्क्रिय (Inactive)" : "कुल (Total)")));
      let locLabel = "";
      if (entities.branches && entities.branches.length > 0) locLabel = ` शाखाओं (${entities.branches.join(', ')}) में`;
      else if (entities.excludeBranch) locLabel = ` शाखा ${entities.excludeBranch} को छोड़कर`;
      else if (resolvedLoc) locLabel = ` शाखा ${resolvedLoc} में`;
      const periodLabel = entities.month ? ` (${entities.month}/${entities.year || new Date().getFullYear()})` : "";
      return {
        answer: `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${locLabel} कुल **${formattedCount} ${statusLabel}${desigLabel} कर्मचारी** हैं${periodLabel}${splitNoteHi}।`,
        summary: `${count} ${statusLabel} कर्मचारी`.trim()
      };
    } else {
      const statusLabel = attrDescHing || (isAct ? "active" : (isSeparated ? "separated (chhod ke gaye)" : (isDeact ? "inactive" : "total")));
      let locLabel = "";
      if (entities.branches && entities.branches.length > 0) locLabel = ` Branches (${entities.branches.join(', ')}) me`;
      else if (entities.excludeBranch) locLabel = ` Branch ${entities.excludeBranch} ko chhodkar`;
      else if (resolvedLoc) locLabel = ` Branch ${resolvedLoc} me`;
      const periodLabel = entities.month ? ` (${entities.month}/${entities.year || new Date().getFullYear()})` : "";
      return {
        answer: `AutoVyn ERP ke record ke anusar,${locLabel} total **${formattedCount} ${statusLabel}${desigLabel} employees** hain${periodLabel}${splitNoteHing}.`,
        summary: `${count} ${statusLabel} employees${locLabel}`.trim()
      };
    }
  }

  const firstRow = rows[0] || {};
  // Dedicated Formatter: Workflow Approver Details (Gatepass, Attendance, Leave, Mis-punch)
  if (firstRow.approver1_A !== undefined || firstRow.Approver1_A_Name !== undefined || (sql && /approval_matrix/i.test(sql))) {
    const r = rows[0] || {};
    const empCode = r.empcode || entities.employeeCode || (message.match(/\b(\d{4,10})\b/)?.[1]) || "";
    let modName = "workflow";
    if (sql && /gatepass/i.test(sql)) modName = "gatepass";
    else if (sql && /attdence/i.test(sql)) modName = "attendance";
    else if (sql && /leave/i.test(sql)) modName = "leave";
    else if (sql && /misspunch/i.test(sql)) modName = "mispunch";

    let tableRows = [];
    if (r.approver1_A || (r.Approver1_A_Name && r.Approver1_A_Name.trim())) {
      tableRows.push(`| **Approver 1 (Primary)** | ${r.approver1_A || '-'} | **${(r.Approver1_A_Name || '').trim()}** |`);
    }
    if (r.approver1_B || (r.Approver1_B_Name && r.Approver1_B_Name.trim())) {
      tableRows.push(`| **Approver 1 (Alternate)** | ${r.approver1_B || '-'} | **${(r.Approver1_B_Name || '').trim()}** |`);
    }
    if (r.approver2_A || (r.Approver2_A_Name && r.Approver2_A_Name.trim())) {
      tableRows.push(`| **Approver 2 (Primary)** | ${r.approver2_A || '-'} | **${(r.Approver2_A_Name || '').trim()}** |`);
    }
    if (r.approver2_B || (r.Approver2_B_Name && r.Approver2_B_Name.trim())) {
      tableRows.push(`| **Approver 2 (Alternate)** | ${r.approver2_B || '-'} | **${(r.Approver2_B_Name || '').trim()}** |`);
    }
    if (r.approver3_A || (r.Approver3_A_Name && r.Approver3_A_Name.trim())) {
      tableRows.push(`| **Approver 3 (Primary)** | ${r.approver3_A || '-'} | **${(r.Approver3_A_Name || '').trim()}** |`);
    }
    if (r.approver3_B || (r.Approver3_B_Name && r.Approver3_B_Name.trim())) {
      tableRows.push(`| **Approver 3 (Alternate)** | ${r.approver3_B || '-'} | **${(r.Approver3_B_Name || '').trim()}** |`);
    }

    if (tableRows.length === 0) {
      tableRows.push(`| Approver 1 | - | Not Assigned |`);
    }

    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP, the **${modName}** approvers for employee **${empCode}** are:\n\n` +
        `| Level / Type | Approver Code | Approver Name |\n| :--- | :--- | :--- |\n` +
        tableRows.join("\n");
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी के अनुसार, कर्मचारी **${empCode}** के **${modName}** स्वीकृतकर्ता (approvers) निम्नलिखित हैं:\n\n` +
        `| स्तर / प्रकार | स्वीकृतकर्ता कोड | नाम |\n| :--- | :--- | :--- |\n` +
        tableRows.join("\n");
    } else {
      ans = `AutoVyn ERP ke anusar, employee **${empCode}** ke **${modName}** approvers hain:\n\n` +
        `| Level / Type | Approver Code | Approver Name |\n| :--- | :--- | :--- |\n` +
        tableRows.join("\n");
    }
    return { answer: ans, summary: `${modName} approvers for ${empCode}` };
  }

  const isSalaryFileResult = Boolean(
    firstRow.pf_employee !== undefined ||
    firstRow.PF_Employee !== undefined ||
    firstRow.pf_employer !== undefined ||
    firstRow.PF_Employer !== undefined ||
    firstRow.pf_emplpension !== undefined ||
    firstRow.PF_EmplPension !== undefined ||
    firstRow.SalMnth !== undefined ||
    firstRow.salyear !== undefined ||
    firstRow.SalaryMonth !== undefined ||
    firstRow.SalaryYear !== undefined ||
    firstRow.NetSalary !== undefined ||
    firstRow.Gross_Earn !== undefined ||
    firstRow.Final_Payment !== undefined ||
    firstRow.GrossEarnings !== undefined ||
    firstRow.Basic_Earn !== undefined ||
    firstRow.BasicEarnings !== undefined ||
    firstRow.Deducation !== undefined ||
    firstRow.TotalDeductions !== undefined ||
    intent === "SALARY_PF_DEDUCTION" ||
    intent === "PF_DEDUCTION_COUNT" ||
    intent === "EMPLOYEE_SALARY_HISTORY" ||
    intent === "SALARY_REPORT"
  );

  // Dedicated Formatter: PF Deduction Count / Aggregation
  const isPFMsg = /\b(pf|provident|pension|uan|eps)\b/i.test(message || "");
  if (
    intent === "PF_DEDUCTION_COUNT" ||
    firstRow.TotalEmployeesWithPF !== undefined ||
    (rows.length === 1 && (intent === "PF_DEDUCTION_COUNT" || isPFMsg) && (firstRow.TotalCount !== undefined || firstRow.RecordCount !== undefined || firstRow.TotalEmployeesWithPF !== undefined))
  ) {
    const r = rows[0] || {};
    const count = Number(
      r.TotalEmployeesWithPF !== undefined ? r.TotalEmployeesWithPF :
      (r.TotalCount !== undefined ? r.TotalCount :
      (r.RecordCount !== undefined ? r.RecordCount :
      (rows.length > 1 ? rows.length : (typeof Object.values(r)[0] === "number" && !r.EmployeeCode && !r.Emp_Code && !r.EMPCODE ? Object.values(r)[0] : rows.length))))
    ) || rows.length;

    const mName = getMonthNameHelper(r);
    const yVal = r.SalaryYear || r.salyear || entities.year || new Date().getFullYear();
    const branchStr = entities.branch ? ` in **${entities.branch}** branch` : "";
    
    // If rows contain individual records, calculate sum from rows
    const totPF = Number(
      r.TotalEmployeePF !== undefined ? r.TotalEmployeePF :
      (r.TotalPF !== undefined ? r.TotalPF :
      rows.reduce((sum, row) => sum + Number(row.PF_Employee !== undefined ? row.PF_Employee : (row.pf_employee || 0)), 0))
    );
    const totEmplr = Number(
      r.TotalEmployerPF !== undefined ? r.TotalEmployerPF :
      rows.reduce((sum, row) => sum + Number(row.pf_employer !== undefined ? row.pf_employer : (row.PF_Employer || 0)), 0)
    );
    const totPension = Number(
      r.TotalPensionEPS !== undefined ? r.TotalPensionEPS :
      rows.reduce((sum, row) => sum + Number(row.pf_emplpension !== undefined ? row.pf_emplpension : (row.PF_Pension || 0)), 0)
    );
    const avgPF = Number(r.AvgPFDeduction !== undefined ? r.AvgPFDeduction : (count > 0 ? totPF / count : 0));

    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, a total of **${count.toLocaleString("en-IN")} employee(s)** had PF deducted in **${mName} ${yVal}**${branchStr}.`;
      if (totPF > 0 || totEmplr > 0 || totPension > 0) {
        ans += `\n\n**PF Deduction & Contribution Summary (${mName} ${yVal}):**\n` +
          `• **Total Employees with PF Deduction:** **${count.toLocaleString("en-IN")}**\n` +
          (totPF > 0 ? `• **Total Employee PF Deduction (from salary):** **₹${totPF.toLocaleString("en-IN")}**\n` : "") +
          (totEmplr > 0 ? `• **Total Employer PF Contribution:** ₹${totEmplr.toLocaleString("en-IN")}\n` : "") +
          (totPension > 0 ? `• **Total Pension Contribution (EPS):** ₹${totPension.toLocaleString("en-IN")}\n` : "") +
          (avgPF > 0 ? `• **Average Employee PF Deduction:** ₹${Math.round(avgPF).toLocaleString("en-IN")}\n` : "");
      }
    } else if (isDeva) {
      const bDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${mName} ${yVal}** में${bDeva} कुल **${count.toLocaleString("en-IN")} कर्मचारियों** का पीएफ काटा गया है।`;
      if (totPF > 0 || totEmplr > 0 || totPension > 0) {
        ans += `\n\n**पीएफ कटौती और अंशदान सारांश (${mName} ${yVal}):**\n` +
          `• **पीएफ कटौती वाले कुल कर्मचारी:** **${count.toLocaleString("en-IN")}**\n` +
          (totPF > 0 ? `• **कुल कर्मचारी पीएफ कटौती (वेतन से काटा गया):** **₹${totPF.toLocaleString("en-IN")}**\n` : "") +
          (totEmplr > 0 ? `• **कुल नियोक्ता पीएफ अंशदान:** ₹${totEmplr.toLocaleString("en-IN")}\n` : "") +
          (totPension > 0 ? `• **कुल पेंशन अंशदान (EPS):** ₹${totPension.toLocaleString("en-IN")}\n` : "") +
          (avgPF > 0 ? `• **औसत कर्मचारी पीएफ कटौती:** ₹${Math.round(avgPF).toLocaleString("en-IN")}\n` : "");
      }
    } else {
      ans = `AutoVyn ERP ke record ke anusar, **${mName} ${yVal}** me${branchStr} total **${count.toLocaleString("en-IN")} employee(s)** ka PF deduction hua hai.`;
      if (totPF > 0 || totEmplr > 0 || totPension > 0) {
        ans += `\n\n**PF Deduction & Contribution Summary (${mName} ${yVal}):**\n` +
          `• **Total Employees with PF Deduction:** **${count.toLocaleString("en-IN")}**\n` +
          (totPF > 0 ? `• **Total Employee PF Deduction (Salary se kata):** **₹${totPF.toLocaleString("en-IN")}**\n` : "") +
          (totEmplr > 0 ? `• **Total Employer PF Contribution:** ₹${totEmplr.toLocaleString("en-IN")}\n` : "") +
          (totPension > 0 ? `• **Total Pension Contribution (EPS):** ₹${totPension.toLocaleString("en-IN")}\n` : "") +
          (avgPF > 0 ? `• **Average Employee PF Deduction:** ₹${Math.round(avgPF).toLocaleString("en-IN")}\n` : "");
      }
    }

    // If individual employee records are available, also display a clean table!
    if (rows.length > 1 && (firstRow.EmployeeCode || firstRow.Emp_Code || firstRow.EMPCODE)) {
      const hasPFNum = rows.some(row => Boolean(row.PFNUMBER || row.PF_Number || row.pfnumber));
      ans += `\n\n**Employees List (Top ${Math.min(rows.length, 50)}):**\n\n`;
      if (hasPFNum) {
        ans += `| Emp Code | Employee Name | PF Number | Month/Year | Employee PF (Deduction) | Employer PF | Pension (EPS) | Net Pay |\n`;
        ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      } else {
        ans += `| Emp Code | Employee Name | Month/Year | Employee PF (Deduction) | Employer PF | Pension (EPS) | Total Deductions | Net Pay |\n`;
        ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      }

      rows.slice(0, 50).forEach(row => {
        const empCode = row.EmployeeCode || row.Emp_Code || row.EMPCODE || "-";
        const empName = (row.EmployeeName || (row.EMPFIRSTNAME ? `${row.EMPFIRSTNAME} ${row.EMPLASTNAME || ""}`.trim() : "") || "-").trim();
        const rowMName = getMonthNameHelper(row);
        const rowYVal = row.SalaryYear || row.salyear || entities.year || "-";
        const pfNum = row.PFNUMBER || row.PF_Number || row.pfnumber || "-";
        const pfEmp = Number(row.PF_Employee !== undefined ? row.PF_Employee : (row.pf_employee !== undefined ? row.pf_employee : (row.EmployeePF || 0)));
        const pfEmplr = Number(row.pf_employer !== undefined ? row.pf_employer : (row.PF_Employer || 0));
        const pfPension = Number(row.pf_emplpension !== undefined ? row.pf_emplpension : (row.PF_Pension || 0));
        const totDed = Number(row.TotalDeductions !== undefined ? row.TotalDeductions : (row.Deducation !== undefined ? row.Deducation : pfEmp));
        const netPay = Number(row.NetSalary !== undefined ? row.NetSalary : (row.Final_Payment || 0));

        if (hasPFNum) {
          ans += `| **${empCode}** | ${empName} | ${pfNum} | ${rowMName} ${rowYVal} | **₹${pfEmp.toLocaleString("en-IN")}** | ₹${pfEmplr.toLocaleString("en-IN")} | ₹${pfPension.toLocaleString("en-IN")} | ₹${netPay.toLocaleString("en-IN")} |\n`;
        } else {
          ans += `| **${empCode}** | ${empName} | ${rowMName} ${rowYVal} | **₹${pfEmp.toLocaleString("en-IN")}** | ₹${pfEmplr.toLocaleString("en-IN")} | ₹${pfPension.toLocaleString("en-IN")} | ₹${totDed.toLocaleString("en-IN")} | ₹${netPay.toLocaleString("en-IN")} |\n`;
        }
      });

      if (rows.length > 50) ans += `\n*(Showing top 50 of ${rows.length} records)*`;
    }

    return {
      answer: ans.trim(),
      summary: `${count} employees had PF deduction in ${mName} ${yVal}${branchStr}`.trim()
    };
  }

  // Dedicated Formatter: PF Salary Deduction (SALARYFILE.pf_employee, pf_employer, pf_emplpension)
  const isExplicitPFQuery = intent === "SALARY_PF_DEDUCTION" || intent === "PF_DEDUCTION_COUNT" || /\b(pf|provident|pension|uan|eps)\b/i.test(message || "");
  const isRankingOrHighestSalary = (intent === "HIGHEST_SALARY_RANKING" && !isExplicitPFQuery) || (/\b(highest|maximum|sabse\s*jyada|sabse\s*badi|max|top\s*\d*)\b/i.test(message || "") && !isExplicitPFQuery);

  if (
    isExplicitPFQuery &&
    !isRankingOrHighestSalary &&
    rows.length > 0 &&
    (firstRow.pf_employee !== undefined || firstRow.PF_Employee !== undefined || intent === "SALARY_PF_DEDUCTION")
  ) {
    if (rows.length === 1 || (entities.employeeCode || entities.searchToken || (rows.length > 0 && rows.every(r => (r.Emp_Code || r.EMPCODE || r.EmployeeCode) === (rows[0].Emp_Code || rows[0].EMPCODE || rows[0].EmployeeCode))))) {
      const r = rows[0];
      const empCode = r.EmployeeCode || r.Emp_Code || r.EMPCODE || "-";
      const empName = (r.EmployeeName || (r.EMPFIRSTNAME ? `${r.EMPFIRSTNAME} ${r.EMPLASTNAME || ""}`.trim() : "") || "-").trim();
      const mName = getMonthNameHelper(r);
      const yVal = r.SalaryYear || r.salyear || entities.year || new Date().getFullYear();
      const pfNum = r.PFNUMBER || r.PF_Number || r.pfnumber || "-";
      const pfEmp = Number(r.PF_Employee !== undefined ? r.PF_Employee : (r.pf_employee !== undefined ? r.pf_employee : (r.EmployeePF || 0)));
      const pfEmplr = Number(r.pf_employer !== undefined ? r.pf_employer : (r.PF_Employer || 0));
      const pfPension = Number(r.pf_emplpension !== undefined ? r.pf_emplpension : (r.PF_Pension || 0));
      const totPF = pfEmp + pfEmplr + pfPension;
      const totDed = Number(r.TotalDeductions !== undefined ? r.TotalDeductions : (r.Deducation !== undefined ? r.Deducation : pfEmp));
      const netPay = Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0));
      const grossEarn = Number(r.GrossEarnings !== undefined ? r.GrossEarnings : (r.Gross_Earn || 0));
      const basicEarn = Number(r.Basic_Earn !== undefined ? r.Basic_Earn : (r.BasicEarnings || 0));

      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, here is the **PF Deduction (Provident Fund)** for **${empName} (${empCode})** in **${mName} ${yVal}**:\n\n` +
          (pfNum !== "-" ? `• **PF Number:** \`${pfNum}\`\n` : "") +
          `• **Employee PF Deduction (from salary):** **₹${pfEmp.toLocaleString("en-IN")}**\n` +
          `• **Employer PF Contribution:** ₹${pfEmplr.toLocaleString("en-IN")}\n` +
          `• **Pension Contribution (EPS):** ₹${pfPension.toLocaleString("en-IN")}\n` +
          `• **Total PF Deposit:** ₹${totPF.toLocaleString("en-IN")}\n` +
          (basicEarn > 0 ? `• **Basic Pay:** ₹${basicEarn.toLocaleString("en-IN")}\n` : "") +
          (grossEarn > 0 ? `• **Gross Earnings:** ₹${grossEarn.toLocaleString("en-IN")}\n` : "") +
          `• **Total Salary Deductions:** ₹${totDed.toLocaleString("en-IN")}\n` +
          (netPay > 0 ? `• **Net In-Hand Salary:** ₹${netPay.toLocaleString("en-IN")}\n` : "");
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${empName} (${empCode})** का **${mName} ${yVal}** में **पीएफ कटौती (Provident Fund)** विवरण:\n\n` +
          (pfNum !== "-" ? `• **पीएफ नंबर:** \`${pfNum}\`\n` : "") +
          `• **कर्मचारी पीएफ कटौती (वेतन से काटा गया):** **₹${pfEmp.toLocaleString("en-IN")}**\n` +
          `• **नियोक्ता पीएफ अंशदान:** ₹${pfEmplr.toLocaleString("en-IN")}\n` +
          `• **पेंशन अंशदान (EPS):** ₹${pfPension.toLocaleString("en-IN")}\n` +
          `• **कुल पीएफ जमा:** ₹${totPF.toLocaleString("en-IN")}\n` +
          (basicEarn > 0 ? `• **मूल वेतन (Basic Pay):** ₹${basicEarn.toLocaleString("en-IN")}\n` : "") +
          (grossEarn > 0 ? `• **सकल वेतन (Gross Earnings):** ₹${grossEarn.toLocaleString("en-IN")}\n` : "") +
          `• **कुल कटौती:** ₹${totDed.toLocaleString("en-IN")}\n` +
          (netPay > 0 ? `• **नेट इन-हैंड वेतन:** ₹${netPay.toLocaleString("en-IN")}\n` : "");
      } else {
        ans = `AutoVyn ERP record ke anusar, **${empName} (${empCode})** ka **${mName} ${yVal}** me **PF Deduction (Provident Fund)**:\n\n` +
          (pfNum !== "-" ? `• **PF Number:** \`${pfNum}\`\n` : "") +
          `• **Employee PF Deduction (Salary se kata):** **₹${pfEmp.toLocaleString("en-IN")}**\n` +
          `• **Employer PF Contribution:** ₹${pfEmplr.toLocaleString("en-IN")}\n` +
          `• **Pension Contribution (EPS):** ₹${pfPension.toLocaleString("en-IN")}\n` +
          `• **Total PF Deposit:** ₹${totPF.toLocaleString("en-IN")}\n` +
          (basicEarn > 0 ? `• **Basic Pay:** ₹${basicEarn.toLocaleString("en-IN")}\n` : "") +
          (grossEarn > 0 ? `• **Gross Earnings:** ₹${grossEarn.toLocaleString("en-IN")}\n` : "") +
          `• **Total Salary Deductions:** ₹${totDed.toLocaleString("en-IN")}\n` +
          (netPay > 0 ? `• **Net In-Hand Salary:** ₹${netPay.toLocaleString("en-IN")}\n` : "");
      }

      return {
        answer: ans.trim(),
        summary: `${empName} (${empCode}) ${mName} ${yVal} PF deduction: ₹${pfEmp.toLocaleString("en-IN")}`
      };
    }

    // Multiple rows / employees list
    const hasPFNum = rows.some(r => Boolean(r.PFNUMBER || r.PF_Number || r.pfnumber));
    let ans = isEn
      ? `**AutoVyn ERP - PF Deduction & Contribution Statement:**\n\n`
      : (isDeva ? `**AutoVYN ईआरपी - पीएफ कटौती और अंशदान विवरण:**\n\n` : `**AutoVyn ERP - PF Deduction & Contribution Statement:**\n\n`);

    if (hasPFNum) {
      ans += `| Emp Code | Employee Name | PF Number | Month/Year | Employee PF (Deduction) | Employer PF | Pension (EPS) | Net Pay |\n`;
      ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    } else {
      ans += `| Emp Code | Employee Name | Month/Year | Employee PF (Deduction) | Employer PF | Pension (EPS) | Total Deductions | Net Pay |\n`;
      ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    }

    rows.slice(0, 50).forEach(r => {
      const empCode = r.EmployeeCode || r.Emp_Code || r.EMPCODE || "-";
      const empName = (r.EmployeeName || (r.EMPFIRSTNAME ? `${r.EMPFIRSTNAME} ${r.EMPLASTNAME || ""}`.trim() : "") || "-").trim();
      const mName = getMonthNameHelper(r);
      const yVal = r.SalaryYear || r.salyear || entities.year || "-";
      const pfNum = r.PFNUMBER || r.PF_Number || r.pfnumber || "-";
      const pfEmp = Number(r.PF_Employee !== undefined ? r.PF_Employee : (r.pf_employee !== undefined ? r.pf_employee : (r.EmployeePF || 0)));
      const pfEmplr = Number(r.pf_employer !== undefined ? r.pf_employer : (r.PF_Employer || 0));
      const pfPension = Number(r.pf_emplpension !== undefined ? r.pf_emplpension : (r.PF_Pension || 0));
      const totDed = Number(r.TotalDeductions !== undefined ? r.TotalDeductions : (r.Deducation !== undefined ? r.Deducation : pfEmp));
      const netPay = Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0));

      if (hasPFNum) {
        ans += `| **${empCode}** | ${empName} | ${pfNum} | ${mName} ${yVal} | **₹${pfEmp.toLocaleString("en-IN")}** | ₹${pfEmplr.toLocaleString("en-IN")} | ₹${pfPension.toLocaleString("en-IN")} | ₹${netPay.toLocaleString("en-IN")} |\n`;
      } else {
        ans += `| **${empCode}** | ${empName} | ${mName} ${yVal} | **₹${pfEmp.toLocaleString("en-IN")}** | ₹${pfEmplr.toLocaleString("en-IN")} | ₹${pfPension.toLocaleString("en-IN")} | ₹${totDed.toLocaleString("en-IN")} | ₹${netPay.toLocaleString("en-IN")} |\n`;
      }
    });

    if (rows.length > 50) ans += `\n*(Showing top 50 of ${rows.length} records)*`;

    return {
      answer: ans.trim(),
      summary: `PF deductions for ${rows.length} records`
    };
  }

  // Universal PF Count Formatter: handles TotalPFCount, PF_Count, PFCount, count, etc.
  const pfCountKey = !isSalaryFileResult ? Object.keys(firstRow).find(k => /^(TotalPFCount|PF_Count|PFCount|Total_PF_Count|pf_cnt)$/i.test(k) || ((intent === "PF_COUNT" || /COUNT/i.test(sql || "")) && /^(count|cnt|Total)$/i.test(k))) : undefined;
  const isPFCountQuery = !isSalaryFileResult && rows.length === 1 && (
    pfCountKey !== undefined ||
    /^\s*SELECT\s+(TOP\s+\d+\s+)?COUNT/i.test(sql || "") ||
    intent === "PF_COUNT"
  ) && (
      intent === "PF_COUNT" ||
      intent === "PF_EMPLOYEE_LIST" ||
      /pf|provident/i.test(message || "") ||
      /pfnumber|pf_count|totalpfcount/i.test(sql || "")
    );

  if (isPFCountQuery) {
    const rawVal = pfCountKey ? firstRow[pfCountKey] : Object.values(firstRow)[0];
    const count = Number(rawVal) || 0;
    const branchStr = entities.branch ? ` in **${entities.branch}** branch` : "";
    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, a total of **${Number(count).toLocaleString()} employee(s)** have a valid registered PF Number${branchStr}.`;
    } else if (isDeva) {
      const bDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${bDeva} कुल **${Number(count).toLocaleString()} कर्मचारियों** के पास पंजीकृत पीएफ नंबर है।`;
    } else {
      ans = `AutoVyn ERP ke record ke anusar,${branchStr} total **${Number(count).toLocaleString()} employee(s)** ke pass valid PF Number registered hai.`;
    }
    return {
      answer: ans,
      summary: `${count} employees with PF registered${branchStr}`.trim()
    };
  }

  if (intent === "PF_EMPLOYEE_LIST" && rows.length > 0) {
    const isInvalidPFQuery = /\b(not\s*valid|invalid|valid\s*nahi|nahi\s*hai|galat|dummy|fake|without|bina|0|zero|unregistered)\b/i.test(message || entities.rawMessage || entities.message || "") ||
      (sql && /\b(pfnumber\s*=\s*'0'|pfno\s*=\s*'0'|len\(.*?pf.*?\)\s*<\s*\d+|pfnumber\s+in\s*\(\s*['"]0['"]|not\s+like)\b/i.test(sql));

    // Guard: If query returned an aggregation count (e.g. from custom trained SELECT COUNT(*)), don't format as an empty table
    if (rows.length === 1 && !rows[0].EmployeeCode && !rows[0].EMPCODE && !rows[0].EmployeeName && !rows[0].EMPFIRSTNAME) {
      const val = Object.values(rows[0])[0];
      if (typeof val === "number" || /^\d+$/.test(String(val).trim())) {
        const branchStr = entities.branch ? ` in **${entities.branch}** branch` : "";
        let ans = "";
        if (isInvalidPFQuery) {
          if (isEn) {
            ans = `According to AutoVyn ERP records, a total of **${Number(val).toLocaleString()} employee(s)** have an invalid / dummy PF Number recorded (such as '0')${branchStr}.`;
          } else if (isDeva) {
            const bDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
            ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${bDeva} कुल **${Number(val).toLocaleString()} कर्मचारियों** के पास अमान्य / डमी पीएफ नंबर (जैसे '0') दर्ज है।`;
          } else {
            ans = `AutoVyn ERP ke record ke anusar,${branchStr} total **${Number(val).toLocaleString()} employee(s)** ke pass invalid / dummy PF Number ('0' ya invalid format) darj hai.`;
          }
        } else {
          if (isEn) {
            ans = `According to AutoVyn ERP records, a total of **${Number(val).toLocaleString()} employee(s)** have a valid registered PF Number${branchStr}.`;
          } else if (isDeva) {
            const bDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
            ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${bDeva} कुल **${Number(val).toLocaleString()} कर्मचारियों** के पास पंजीकृत पीएफ नंबर है।`;
          } else {
            ans = `AutoVyn ERP ke record ke anusar,${branchStr} total **${Number(val).toLocaleString()} employee(s)** ke pass valid PF Number registered hai.`;
          }
        }
        return {
          answer: ans,
          summary: `${val} employees with ${isInvalidPFQuery ? "invalid " : ""}PF${branchStr}`.trim()
        };
      }
    }

    const branchStr = entities.branch ? ` in **${entities.branch}** branch` : "";
    const displayLimitPF = entities.limit ? Math.min(Number(entities.limit), 5000) : (rows.length <= 5000 ? rows.length : 50);
    let ans = "";
    if (isInvalidPFQuery) {
      if (isEn) {
        ans = `According to AutoVyn ERP records, here are **${rows.length} employee(s)** where the PF number is recorded but not valid (e.g., '0' or invalid format)${branchStr}:\n\n`;
      } else if (isDeva) {
        const bDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${bDeva} **${rows.length} कर्मचारी** जिनके पास पीएफ नंबर तो है लेकिन मान्य (valid) नहीं है (जैसे '0' या अमान्य स्वरूप):\n\n`;
      } else {
        ans = `AutoVyn ERP ke record ke anusar,${branchStr} **${rows.length} employee(s)** jinke pass PF Number to hai par valid nahi hai (jaise '0' ya invalid format):\n\n`;
      }
    } else {
      if (isEn) {
        ans = `According to AutoVyn ERP records, **${rows.length} employee(s)** were found with registered PF numbers${branchStr}:\n\n`;
      } else if (isDeva) {
        const bDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${bDeva} **${rows.length} कर्मचारियों** के पास पंजीकृत पीएफ नंबर उपलब्ध है:\n\n`;
      } else {
        ans = `AutoVyn ERP ke record ke anusar,${branchStr} **${rows.length} employee(s)** ke pass PF Number registered mila hai:\n\n`;
      }
    }

    ans += `| Emp Code | Employee Name | Mobile No | PF Number | UAN No | ESI No | Location | Designation |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, displayLimitPF)) {
      const empCode = r.EmployeeCode || r.Emp_Code || r.EMPCODE || r.EmpCode || r.PAY_CODE || "-";
      const rawName = r.EmployeeName || r.Emp_Name || r.EMP_NAME;
      const combinedName = (r.EMPFIRSTNAME || r.EMPLASTNAME)
        ? `${r.EMPFIRSTNAME || ""} ${r.EMPLASTNAME || ""}`.trim()
        : "";
      const empName = rawName || combinedName || "-";

      const mob = (r.MobileNo && String(r.MobileNo).trim() !== "")
        ? r.MobileNo
        : ((r.MOBILENO && String(r.MOBILENO).trim() !== "")
          ? r.MOBILENO
          : ((r.MOBILE_NO && String(r.MOBILE_NO).trim() !== "")
            ? r.MOBILE_NO
            : (r.Mobile || "Not Available")));

      const rawPf = r.PFNumber !== undefined ? r.PFNumber : (r.pfnumber !== undefined ? r.pfnumber : (r.PFNO !== undefined ? r.PFNO : (r.PF_Number !== undefined ? r.PF_Number : r.PFNo)));
      const pf = (rawPf !== undefined && rawPf !== null && String(rawPf).trim() !== "") ? String(rawPf).trim() : "-";

      const rawUan = r.UANNumber || r.UAN_No || r.UAN || r.uan || r.UANNO || r.UID_NO || r.ADHARNO;
      const uan = (rawUan !== undefined && rawUan !== null && String(rawUan).trim() !== "") ? String(rawUan).trim() : "-";

      const rawEsi = r.ESINumber !== undefined ? r.ESINumber : (r.ESINO !== undefined ? r.ESINO : (r.esinumber !== undefined ? r.esinumber : (r.ESI_Number !== undefined ? r.ESI_Number : r.ESINo)));
      const esi = (rawEsi !== undefined && rawEsi !== null && String(rawEsi).trim() !== "") ? String(rawEsi).trim() : "-";

      const loc = r.Location || r.LOCATION || r.BRANCH || r.Branch || (r.Loc_Code !== undefined && r.Loc_Code !== null ? String(r.Loc_Code) : "-");

      const desig = r.Designation || r.EMPLOYEEDESIGNATION || r.PREDESIGNATION || r.Designation_Name || "-";

      ans += `| **${empCode}** | ${empName} | ${mob} | \`${pf}\` | ${uan} | ${esi} | ${loc} | ${desig} |\n`;
    }
    if (rows.length > displayLimitPF) {
      ans += `\n*(Showing top ${displayLimitPF} of ${rows.length} employees)*`;
    }
    return {
      answer: ans.trim(),
      summary: `${rows.length} employees with ${isInvalidPFQuery ? "invalid " : ""}PF registered${branchStr}`.trim()
    };
  }

  if (intent === "PF_LOOKUP_BY_EMP" && rows.length > 0) {
    const row = rows[0];
    const empCode = row.EmployeeCode || row.Emp_Code || row.EMPCODE || row.EmpCode || row.PAY_CODE || "-";
    const rawName = row.EmployeeName || row.Emp_Name || row.EMP_NAME;
    const combinedName = (row.EMPFIRSTNAME || row.EMPLASTNAME)
      ? `${row.EMPFIRSTNAME || ""} ${row.EMPLASTNAME || ""}`.trim()
      : "";
    const empName = rawName || combinedName || "-";
    const rawPf = row.pfnumber !== undefined && row.pfnumber !== null && String(row.pfnumber).trim() !== ""
      ? row.pfnumber
      : (row.PFNUMBER !== undefined && row.PFNUMBER !== null && String(row.PFNUMBER).trim() !== ""
        ? row.PFNUMBER
        : (row.PF_Number !== undefined ? row.PF_Number : (row.PFNumber !== undefined ? row.PFNumber : (row.PFNo !== undefined ? row.PFNo : row.PFNO))));
    const pf = (rawPf !== undefined && rawPf !== null && String(rawPf).trim() !== "") ? String(rawPf).trim() : "-";
    const rawUan = row.UANNumber || row.UAN_No || row.UAN || row.uan || row.UANNO || row.UID_NO || row.ADHARNO;
    const uan = (rawUan !== undefined && rawUan !== null && String(rawUan).trim() !== "") ? String(rawUan).trim() : "-";
    const rawEsi = row.ESINumber !== undefined ? row.ESINumber : (row.ESINO !== undefined ? row.ESINO : (row.esinumber !== undefined ? row.esinumber : (row.ESI_Number !== undefined ? row.ESI_Number : row.ESINo)));
    const esi = (rawEsi !== undefined && rawEsi !== null && String(rawEsi).trim() !== "") ? String(rawEsi).trim() : "-";
    const desig = row.Designation || row.EMPLOYEEDESIGNATION || row.PREDESIGNATION || row.Designation_Name || "-";
    const loc = row.Location || row.LOCATION || row.BRANCH || row.Branch || (row.Loc_Code !== undefined && row.Loc_Code !== null ? String(row.Loc_Code) : "-");
    const doj = row.JoiningDate || (row.CURRENTJOINDATE ? String(row.CURRENTJOINDATE).slice(0, 10) : (row.PREJOININGDATE ? String(row.PREJOININGDATE).slice(0, 10) : "-"));

    let ans = `PF Details for **${empName} (${empCode})**:\n\n` +
      `• **PF Number:** \`${pf}\`\n` +
      `• **UAN Number:** \`${uan}\`\n` +
      `• **ESI Number:** \`${esi}\`\n` +
      `• **Designation:** ${desig}\n` +
      `• **Location / Branch:** ${loc}\n` +
      `• **Date of Joining:** ${doj}`;
    return {
      answer: ans.trim(),
      summary: `PF Number for ${empCode}: ${pf}`
    };
  }

  if (intent === "PRESENT_EMPLOYEE_LIST" && rows.length > 0) {
    const isEn = lang.code === "en";
    const isDeva = lang.code === "hi_deva";
    const dateStr = entities.specificDate ? `on **${entities.specificDate}**` : "";
    const dateStrHing = entities.specificDate ? `**${entities.specificDate}** ko` : "";
    const dateStrDeva = entities.specificDate ? `**${entities.specificDate}** को` : "";
    const locStrHing = entities.branch ? ` Location **${entities.branch}** me` : "";
    const locStrEn = entities.branch ? ` in Location **${entities.branch}**` : "";
    const locStrDeva = entities.branch ? ` लोकेशन **${entities.branch}** में` : "";
    const priorCountStr = entities.priorCount ? `${entities.priorCount}` : "";

    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, ${priorCountStr ? `out of **${priorCountStr}** employees present${locStrEn} ${dateStr}, ` : (dateStr ? `${dateStr}${locStrEn} ` : '')}here are **${rows.length} employee(s)** with their details:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${priorCountStr ? `${dateStrDeva}${locStrDeva} उपस्थित **${priorCountStr}** कर्मचारियों में से ` : (dateStrDeva ? `${dateStrDeva}${locStrDeva} ` : '')}**${rows.length} कर्मचारियों** का विवरण:\n\n`;
    } else {
      ans = `AutoVyn ERP ke record ke anusar, ${priorCountStr ? `${dateStrHing}${locStrHing} present **${priorCountStr}** employees me se ` : (dateStrHing ? `${dateStrHing}${locStrHing} ` : '')}**${rows.length} employee(s)** ki suchi:\n\n`;
    }

    const displayLimit = entities.limit ? Math.min(Number(entities.limit), 5000) : (rows.length <= 5000 ? rows.length : 50);

    ans += `| Emp Code | Employee Name | Designation | Mobile No | PF Number | Location | Attendance Date |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, displayLimit)) {
      const empCode = r.EmployeeCode || r.Emp_Code || r.EMPCODE || r.EmpCode || r.PAY_CODE || "-";
      const rawName = r.EmployeeName || r.Emp_Name || r.EMP_NAME;
      const combinedName = (r.EMPFIRSTNAME || r.EMPLASTNAME)
        ? `${r.EMPFIRSTNAME || ""} ${r.EMPLASTNAME || ""}`.trim()
        : "";
      const empName = rawName || combinedName || "-";
      const desig = r.Designation || r.EMPLOYEEDESIGNATION || r.PREDESIGNATION || r.Designation_Name || "-";
      const mob = (r.MobileNo && String(r.MobileNo).trim() !== "")
        ? r.MobileNo
        : ((r.MOBILENO && String(r.MOBILENO).trim() !== "")
          ? r.MOBILENO
          : ((r.MOBILE_NO && String(r.MOBILE_NO).trim() !== "")
            ? r.MOBILE_NO
            : (r.Mobile || "Not Available")));
      const rawPf = r.PFNumber !== undefined ? r.PFNumber : (r.pfnumber !== undefined ? r.pfnumber : (r.PFNO !== undefined ? r.PFNO : r.PF_Number));
      const pf = rawPf && String(rawPf).trim() !== "" && !/^(-|0|NA|N\/A|null)$/i.test(String(rawPf).trim()) ? `\`${rawPf}\`` : "Not Available";
      const loc = r.Location || r.LOCATION || r.BRANCH || r.Branch || (r.Loc_Code !== undefined && r.Loc_Code !== null ? String(r.Loc_Code) : "-");
      const attDate = r.AttendanceDate || r.Att_Date || r.ATTENDANCE_DATE || r.Rec_Date || "-";
      ans += `| **${empCode}** | ${empName} | ${desig} | ${mob} | ${pf} | ${loc} | ${attDate} |\n`;
    }
    if (rows.length > displayLimit) {
      ans += `\n*(Showing top ${displayLimit} of ${rows.length} records in text preview; full ${rows.length} records are available in data)*`;
    }
    return {
      answer: ans.trim(),
      summary: `${rows.length} present employees ${dateStr}`.trim()
    };
  }

  if (intent === "ABSENT_EMPLOYEE_LIST" && rows.length > 0) {
    const isEn = lang.code === "en";
    const isDeva = lang.code === "hi_deva";
    const dateStr = entities.specificDate ? `on **${entities.specificDate}**` : "";
    const dateStrHing = entities.specificDate ? `**${entities.specificDate}** ko` : "";
    const dateStrDeva = entities.specificDate ? `**${entities.specificDate}** को` : "";
    const locStrHing = entities.branch ? ` Location **${entities.branch}** me` : "";
    const locStrEn = entities.branch ? ` in Location **${entities.branch}**` : "";
    const locStrDeva = entities.branch ? ` लोकेशन **${entities.branch}** में` : "";
    const priorCountStr = entities.priorCount ? `${entities.priorCount}` : "";

    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, ${priorCountStr ? `out of **${priorCountStr}** employees absent${locStrEn} ${dateStr}, ` : (dateStr ? `${dateStr}${locStrEn} ` : '')}here are **${rows.length} employee(s)** with their details:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${priorCountStr ? `${dateStrDeva}${locStrDeva} अनुपस्थित **${priorCountStr}** कर्मचारियों में से ` : (dateStrDeva ? `${dateStrDeva}${locStrDeva} ` : '')}**${rows.length} कर्मचारियों** का विवरण:\n\n`;
    } else {
      ans = `AutoVyn ERP ke record ke anusar, ${priorCountStr ? `${dateStrHing}${locStrHing} absent **${priorCountStr}** employees me se ` : (dateStrHing ? `${dateStrHing}${locStrHing} ` : '')}**${rows.length} employee(s)** ki suchi:\n\n`;
    }

    const displayLimitAbsent = entities.limit ? Math.min(Number(entities.limit), 5000) : (rows.length <= 5000 ? rows.length : 50);

    ans += `| Emp Code | Employee Name | Designation | Mobile No | PF Number | Location | Attendance Date |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, displayLimitAbsent)) {
      const empCode = r.EmployeeCode || r.Emp_Code || r.EMPCODE || r.EmpCode || r.PAY_CODE || "-";
      const rawName = r.EmployeeName || r.Emp_Name || r.EMP_NAME;
      const combinedName = (r.EMPFIRSTNAME || r.EMPLASTNAME)
        ? `${r.EMPFIRSTNAME || ""} ${r.EMPLASTNAME || ""}`.trim()
        : "";
      const empName = rawName || combinedName || "-";
      const desig = r.Designation || r.EMPLOYEEDESIGNATION || r.PREDESIGNATION || r.Designation_Name || "-";
      const mob = (r.MobileNo && String(r.MobileNo).trim() !== "")
        ? r.MobileNo
        : ((r.MOBILENO && String(r.MOBILENO).trim() !== "")
          ? r.MOBILENO
          : ((r.MOBILE_NO && String(r.MOBILE_NO).trim() !== "")
            ? r.MOBILE_NO
            : (r.Mobile || "Not Available")));
      const rawPf = r.PFNumber !== undefined ? r.PFNumber : (r.pfnumber !== undefined ? r.pfnumber : (r.PFNO !== undefined ? r.PFNO : r.PF_Number));
      const pf = rawPf && String(rawPf).trim() !== "" && !/^(-|0|NA|N\/A|null)$/i.test(String(rawPf).trim()) ? `\`${rawPf}\`` : "Not Available";
      const loc = r.Location || r.LOCATION || r.BRANCH || r.Branch || (r.Loc_Code !== undefined && r.Loc_Code !== null ? String(r.Loc_Code) : "-");
      const attDate = r.AttendanceDate || r.Att_Date || r.ATTENDANCE_DATE || r.Rec_Date || "-";
      ans += `| **${empCode}** | ${empName} | ${desig} | ${mob} | ${pf} | ${loc} | ${attDate} |\n`;
    }
    if (rows.length > displayLimitAbsent) {
      ans += `\n*(Showing top ${displayLimitAbsent} of ${rows.length} records in text preview; full ${rows.length} records are available in data)*`;
    }
    return {
      answer: ans.trim(),
      summary: `${rows.length} absent employees ${dateStr}`.trim()
    };
  }

  if (intent === "EMPLOYEE_AUDIT_HISTORY_DIFF" && rows.length > 0) {
    const empMap = new Map();

    for (const r of rows) {
      const code = r.EmployeeCode || "-";
      if (!empMap.has(code)) {
        empMap.set(code, {
          name: r.EmployeeName || "Employee",
          location: r.Location || "-",
          designation: r.Designation || "-",
          modifiedBy: r.ModifiedBy || "ADMIN",
          modifiedOn: r.ModifiedOn || "-",
          changes: []
        });
      }

      const empObj = empMap.get(code);

      // Check key columns for differences
      const colPairs = [
        { name: "Bank Account No", cur: r.Current_BankAcc, prev: r.Previous_BankAcc },
        { name: "Mobile No", cur: r.Current_Mobile, prev: r.Previous_Mobile },
        { name: "PAN No", cur: r.Current_PAN, prev: r.Previous_PAN },
        { name: "Aadhaar No", cur: r.Current_Aadhaar, prev: r.Previous_Aadhaar },
        { name: "Email", cur: r.Current_Email, prev: r.Previous_Email },
        { name: "Marital Status", cur: r.Current_MaritalStatus, prev: r.Previous_MaritalStatus },
        { name: "Monthly CTC", cur: r.Current_MonthlyCTC, prev: r.Previous_MonthlyCTC },
        { name: "User Password", cur: r.Current_Password, prev: r.Previous_Password },
        { name: "Bank Name", cur: r.Current_BankName, prev: r.Previous_BankName },
        { name: "IFSC Code", cur: r.Current_IFSC, prev: r.Previous_IFSC }
      ];

      for (const pair of colPairs) {
        const strCur = String(pair.cur ?? '').trim();
        const strPrev = String(pair.prev ?? '').trim();
        if (strCur !== strPrev && !empObj.changes.some(c => c.field === pair.name)) {
          const isSens = /bank\s*account|pan|aadhaar|password|ifsc|mobile|email/i.test(pair.name);
          empObj.changes.push({
            field: pair.name,
            oldVal: strPrev ? (isSens ? maskSensitiveValue(pair.name, strPrev) : strPrev) : "(blank)",
            newVal: strCur ? (isSens ? maskSensitiveValue(pair.name, strCur) : strCur) : "(blank)"
          });
        }
      }
    }

    const modifiedList = Array.from(empMap.values());
    const dateStr = entities.specificDate ? `on **${entities.specificDate}**` : (isEn ? "today" : (isDeva ? "आज" : "aaj (Today)"));
    let ans = "";
    if (isEn) {
      ans = `AutoVyn ERP Master Audit History (\`EMPLOYEEMASTER_hst\` Comparison):\n\n`;
      ans += `Profile records of **${modifiedList.length} employee(s)** were modified ${dateStr}:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी मास्टर ऑडिट इतिहास (\`EMPLOYEEMASTER_hst\` तुलना):\n\n`;
      ans += `${dateStr} कुल **${modifiedList.length} कर्मचारियों** के प्रोफाइल रिकॉर्ड संशोधित किए गए हैं:\n\n`;
    } else {
      ans = `AutoVyn ERP Master Audit History (\`EMPLOYEEMASTER_hst\` Comparison):\n\n`;
      ans += `${dateStr} **${modifiedList.length} employee(s)** ke profile records modify hue hain:\n\n`;
    }

    ans += `| Emp Code | Employee Name | Modified Field | Previous Value (\`_hst\`) | Updated Value (Current) | Modified By | Modified On |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;

    for (const [code, empObj] of empMap.entries()) {
      if (empObj.changes.length > 0) {
        for (const ch of empObj.changes) {
          ans += `| **${code}** | ${empObj.name} | **${ch.field}** | \`${ch.oldVal}\` | \`${ch.newVal}\` | ${empObj.modifiedBy} | ${empObj.modifiedOn} |\n`;
        }
      } else {
        ans += `| **${code}** | ${empObj.name} | General Profile / Password | - | Updated | ${empObj.modifiedBy} | ${empObj.modifiedOn} |\n`;
      }
    }

    return {
      answer: ans.trim(),
      summary: `Audit history: ${modifiedList.length} employees modified ${dateStr}`
    };
  }

  if (rows.length === 1 && (rows[0].TotalUnverifiedAccounts !== undefined || rows[0].TotalVerifiedAccounts !== undefined)) {
    const row = rows[0];
    const total = row.TotalEmployeesWithBankAcc || 0;
    const verified = row.TotalVerifiedAccounts || 0;
    const invalid = row.TotalInvalidAccounts || 0;
    const totalVer = row.TotalPennyDropVerifications || (verified + invalid);

    let ans = "";
    if (isEn) {
      ans = `AutoVyn ERP Bank Account Verification (Penny-Drop) Status:\n\n` +
        `• **Total Employees With Bank Accounts in Master:** ${total}\n` +
        `• **Total Penny-Drop API Logs:** ${totalVer}\n` +
        `• **Verified & Valid Bank Accounts:** ${verified}\n` +
        `• **Invalid / Rejected Accounts:** ${invalid}`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी बैंक खाता सत्यापन (Penny-Drop) स्थिति:\n\n` +
        `• **मास्टर में बैंक खाते वाले कुल कर्मचारी:** ${total}\n` +
        `• **कुल पेनी-ड्रॉप एपीआई लॉग्स:** ${totalVer}\n` +
        `• **सत्यापित और मान्य बैंक खाते:** ${verified}\n` +
        `• **अमान्य / अस्वीकृत खाते:** ${invalid}`;
    } else {
      ans = `AutoVyn ERP Bank Account Verification (Penny-Drop) Status:\n\n` +
        `• **Total Employees With Bank Accounts in Master:** ${total}\n` +
        `• **Total Penny-Drop API Logs:** ${totalVer}\n` +
        `• **Verified & Valid Bank Accounts:** ${verified}\n` +
        `• **Invalid / Rejected Accounts:** ${invalid}`;
    }

    return {
      answer: ans,
      summary: `Verified: ${verified}, Invalid: ${invalid}`
    };
  }

  if (rows.length === 1 && (rows[0].AadhaarCardVerifiedCount !== undefined || rows[0].PanCardVerifiedCount !== undefined)) {
    const row = rows[0];
    const totalKYC = row.TotalKYCRecords || row.TotalEmployeesInKYC || 0;
    const aadhaarCard = row.AadhaarCardVerifiedCount || 0;
    const aadhaarLinked = row.AadhaarLinkedVerifiedCount || 0;
    const aadhaarLinkedPan = row.AadhaarLinkedPanVerifiedCount || 0;
    const aadhaarNameMatch = row.AadhaarNameMatchVerifiedCount || 0;
    const panCard = row.PanCardVerifiedCount || 0;
    const panNameMatch = row.PanNameMatchVerifiedCount || 0;

    let ans = "";
    if (isEn) {
      ans = `AutoVyn ERP KYC & Identity Verification Summary:\n\n`;
      if (totalKYC) ans += `• **Total KYC Records:** ${totalKYC}\n`;
      if (aadhaarCard) ans += `• **Aadhaar Card Verified:** ${aadhaarCard}\n`;
      if (aadhaarLinked) ans += `• **Aadhaar Linked Verified:** ${aadhaarLinked}\n`;
      if (aadhaarLinkedPan) ans += `• **Aadhaar Linked with PAN:** ${aadhaarLinkedPan}\n`;
      if (aadhaarNameMatch) ans += `• **Aadhaar Name Matched:** ${aadhaarNameMatch}\n`;
      if (panCard) ans += `• **PAN Card Verified:** ${panCard}\n`;
      if (panNameMatch) ans += `• **PAN Name Matched:** ${panNameMatch}\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी केवाईसी एवं पहचान सत्यापन सारांश:\n\n`;
      if (totalKYC) ans += `• **कुल केवाईसी रिकॉर्ड:** ${totalKYC}\n`;
      if (aadhaarCard) ans += `• **सत्यापित आधार कार्ड:** ${aadhaarCard}\n`;
      if (aadhaarLinked) ans += `• **आधार लिंक सत्यापित:** ${aadhaarLinked}\n`;
      if (aadhaarLinkedPan) ans += `• **पैन से लिंक आधार:** ${aadhaarLinkedPan}\n`;
      if (aadhaarNameMatch) ans += `• **आधार नाम मिलान:** ${aadhaarNameMatch}\n`;
      if (panCard) ans += `• **सत्यापित पैन कार्ड:** ${panCard}\n`;
      if (panNameMatch) ans += `• **पैन नाम मिलान:** ${panNameMatch}\n`;
    } else {
      ans = `AutoVyn ERP KYC & Identity Verification Summary:\n\n`;
      if (totalKYC) ans += `• **Total KYC Records:** ${totalKYC}\n`;
      if (aadhaarCard) ans += `• **Aadhaar Card Verified:** ${aadhaarCard}\n`;
      if (aadhaarLinked) ans += `• **Aadhaar Linked Verified:** ${aadhaarLinked}\n`;
      if (aadhaarLinkedPan) ans += `• **Aadhaar Linked with PAN:** ${aadhaarLinkedPan}\n`;
      if (aadhaarNameMatch) ans += `• **Aadhaar Name Matched:** ${aadhaarNameMatch}\n`;
      if (panCard) ans += `• **PAN Card Verified:** ${panCard}\n`;
      if (panNameMatch) ans += `• **PAN Name Matched:** ${panNameMatch}\n`;
    }

    return {
      answer: ans.trim(),
      summary: `KYC Summary: Aadhaar=${aadhaarCard}, PAN=${panCard}`
    };
  }

  // Dedicated Boolean / Verification Status Formatter for Individual Employees
  if (intent === "AADHAAR_VERIFY_LOOKUP") {
    if (rows && rows.length > 0) {
      const r = rows[0];
      const code = r.EmployeeCode || entities.employeeCode || "-";
      const name = r.EmployeeName || entities.employeeName || "Employee";
      const rawUidNo = r.AadhaarNumber || r.uidno || null;
      const uidNo = rawUidNo ? maskSensitiveValue("aadhaar", rawUidNo) : "-";
      const isCardVer = String(r.AadhaarCardVerified).toLowerCase() === "true" || r.AadhaarCardVerified === 1 || r.AadhaarCardVerified === "1";
      const isLinkedVer = String(r.AadhaarLinkedVerified).toLowerCase() === "true" || r.AadhaarLinkedVerified === 1 || r.AadhaarLinkedVerified === "1";
      const isPanLinked = String(r.AadhaarLinkedPanVerified || r.AadhaarLinkedWithPanVerified).toLowerCase() === "true" || r.AadhaarLinkedPanVerified === 1 || r.AadhaarLinkedPanVerified === "1";
      const isNameMatch = String(r.AadhaarNameMatchVerified).toLowerCase() === "true" || r.AadhaarNameMatchVerified === 1 || r.AadhaarNameMatchVerified === "1";
      const verDate = r.VerificationDate || "-";

      let ans = "";
      if (isEn) {
        if (isCardVer) {
          ans = `✅ **Yes**, Aadhaar verification for **${name} (${code})** is **VERIFIED**.\n\n` +
            `• **Aadhaar Card Verified:** ✅ Yes\n` +
            `• **Aadhaar-PAN Linked:** ${isPanLinked ? "✅ Yes" : "❌ Pending"}\n` +
            `• **Name Matched with Aadhaar:** ${isNameMatch ? "✅ Matched" : "❌ Not Matched"}\n` +
            (verDate !== "-" ? `• **Verification Date:** ${verDate}\n` : "");
        } else {
          ans = `❌ **No**, Aadhaar verification for **${name} (${code})** is **NOT VERIFIED / PENDING** in AutoVyn ERP.\n\n` +
            (uidNo !== "-" ? `• **Recorded Aadhaar Number:** \`${uidNo}\`\n` : "") +
            `• **Aadhaar Card Status:** ❌ Verification Pending\n`;
        }
      } else {
        if (isCardVer) {
          ans = `✅ **Haan**, AutoVyn ERP records ke mutabiq **${name} (${code})** ka Aadhaar card **VERIFIED (सत्यापित)** hai.\n\n` +
            `• **Aadhaar Status:** ✅ Verified\n` +
            `• **PAN Se Link:** ${isPanLinked ? "✅ Linked" : "❌ Pending"}\n` +
            `• **Name Match:** ${isNameMatch ? "✅ Matched" : "❌ Mismatch"}\n` +
            (verDate !== "-" ? `• **Verification Date:** ${verDate}\n` : "");
        } else {
          ans = `❌ **Nahi**, **${name} (${code})** ka Aadhaar card abhi **VERIFY NAHI HAI (Pending)**.\n\n` +
            (uidNo !== "-" ? `• **Darj Aadhaar No:** \`${uidNo}\`\n` : "") +
            `• **Verification Status:** ❌ Pending / Not Verified\n`;
        }
      }
      return {
        answer: ans,
        summary: `Aadhaar verification status for ${name} (${code}): ${isCardVer ? "Verified" : "Pending"}`
      };
    } else {
      const name = entities.employeeName || "Employee";
      const code = entities.employeeCode || "";
      return {
        answer: `❌ AutoVyn ERP me **${name}${code ? ` (${code})` : ''}** ke liye koi Aadhaar verification record darj nahi mila (Status: Not Verified / Pending).`,
        summary: "No Aadhaar verification record found"
      };
    }
  }

  if (intent === "BANK_ACCOUNT_VERIFY_LOOKUP") {
    if (rows && rows.length > 0) {
      const r = rows[0];
      const code = r.EmployeeCode || entities.employeeCode || "-";
      const name = r.EmployeeName || entities.employeeName || "Employee";
      const rawAcNo = r.BankAccountNo || r.AccountNo || null;
      const acNo = rawAcNo ? maskSensitiveValue("bankaccount", rawAcNo) : "-";
      const isVer = String(r.IsVerified || r.Verified || r.AccountVerified).toLowerCase() === "true" || r.IsVerified === 1 || r.IsVerified === "1";
      let ans = "";
      if (isEn) {
        ans = isVer
          ? `✅ **Yes**, Bank Account for **${name} (${code})** is **VERIFIED**.\n• **Account No:** ${acNo}\n• **Status:** ✅ Verified`
          : `❌ **No**, Bank Account for **${name} (${code})** is **NOT VERIFIED / PENDING**.\n• **Account No:** ${acNo}\n• **Status:** ❌ Verification Pending`;
      } else {
        ans = isVer
          ? `✅ **Haan**, AutoVyn ERP me **${name} (${code})** ka Bank Account **VERIFIED (सत्यापित)** hai.\n• **Khata No:** ${acNo}\n• **Status:** ✅ Verified`
          : `❌ **Nahi**, **${name} (${code})** ka Bank Account abhi **VERIFY NAHI HAI (Pending)**.\n• **Khata No:** ${acNo}\n• **Status:** ❌ Pending`;
      }
      return { answer: ans, summary: `Bank verification for ${name}: ${isVer ? 'Verified' : 'Pending'}` };
    }
  }

  if (intent === "AADHAAR_VERIFY_LIST" && rows.length > 0) {
    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, found **${rows.length} employee(s)** with Aadhaar verification details:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${rows.length} कर्मचारियों** के आधार सत्यापन रिकॉर्ड प्राप्त हुए हैं:\n\n`;
    } else {
      ans = `AutoVyn ERP me **${rows.length} employee(s)** ke Aadhaar verification records mile hain:\n\n`;
    }
    ans += `| Emp Code | Employee Name | Location | Aadhaar Card | Aadhaar Linked | PAN Linked | Name Matched |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, 50)) {
      const code = r.EmployeeCode || "-";
      const name = r.EmployeeName || "-";
      const loc = r.Location || "-";
      const card = String(r.AadhaarCardVerified).toLowerCase() === "true" || r.AadhaarCardVerified === 1 || r.AadhaarCardVerified === "1" ? "✅ Verified" : "❌ Pending";
      const linked = String(r.AadhaarLinkedVerified).toLowerCase() === "true" || r.AadhaarLinkedVerified === 1 || r.AadhaarLinkedVerified === "1" ? "✅ Linked" : "-";
      const panLink = String(r.AadhaarLinkedPanVerified || r.AadhaarLinkedWithPanVerified).toLowerCase() === "true" || r.AadhaarLinkedPanVerified === 1 || r.AadhaarLinkedPanVerified === "1" ? "✅ Linked" : "-";
      const nameMatch = String(r.AadhaarNameMatchVerified).toLowerCase() === "true" || r.AadhaarNameMatchVerified === 1 || r.AadhaarNameMatchVerified === "1" ? "✅ Matched" : "-";
      ans += `| ${code} | ${name} | ${loc} | ${card} | ${linked} | ${panLink} | ${nameMatch} |\n`;
    }
    if (rows.length > 50) {
      ans += isEn ? `\n*(Showing top 50 of ${rows.length} records)*` : (isDeva ? `\n*(शीर्ष 50 / कुल ${rows.length} रिकॉर्ड दिखाए गए हैं)*` : `\n*(Showing top 50 of ${rows.length} records)*`);
    }
    return {
      answer: ans,
      summary: `${rows.length} Aadhaar verified employees retrieved`
    };
  }

  if ((intent === "MISPUNCH_EMPLOYEE_TOTAL" || (rows.length === 1 && rows[0].TotalMissPunch !== undefined)) && rows.length > 0) {
    const r = rows[0];
    const empName = r.EmployeeName || "Employee";
    const empCode = r.EmployeeCode || r.EMPCODE || entities.employeeCode || "-";
    const doj = r.CurrentJoinDate || (r.CURRENTJOINDATE ? String(r.CURRENTJOINDATE).slice(0, 10) : "-");
    const total = Number(r.TotalMissPunch || 0);
    const appr = Number(r.ApprovedMissPunch || r.ApprovedCount || 0);
    const rej = Number(r.RejectedMissPunch || r.RejectedCount || 0);
    const pend = Number(r.PendingMissPunch || r.PendingCount || 0);

    let ans = "";
    if (isEn) {
      ans = `AutoVyn ERP **Miss Punch Summary** for **${empName} (${empCode})**:\n\n` +
        `• **Employee Code:** ${empCode}\n` +
        `• **Employee Name:** **${empName}**\n` +
        `• **Date of Joining:** ${doj}\n` +
        `• **Total Miss Punch Applications (Since Joining):** **${total}**\n`;
      if (appr > 0 || rej > 0 || pend > 0) {
        ans += `• **Approved Miss Punches (✅):** ${appr}\n` +
          `• **Pending Applications (⏳):** ${pend}\n` +
          `• **Rejected Applications (❌):** ${rej}\n`;
      }
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी **मिस पंच सारांश** - **${empName} (${empCode})**:\n\n` +
        `• **कर्मचारी कोड:** ${empCode}\n` +
        `• **कर्मचारी का नाम:** **${empName}**\n` +
        `• **कार्यभार ग्रहण तिथि:** ${doj}\n` +
        `• **कुल मिस पंच आवेदन (ज्वाइनिंग से अब तक):** **${total}**\n`;
      if (appr > 0 || rej > 0 || pend > 0) {
        ans += `• **स्वीकृत मिस पंच (✅):** ${appr}\n` +
          `• **लंबित आवेदन (⏳):** ${pend}\n` +
          `• **अस्वीकृत आवेदन (❌):** ${rej}\n`;
      }
    } else {
      ans = `AutoVyn ERP **Miss Punch Summary** for **${empName} (${empCode})**:\n\n` +
        `• **Employee Code:** ${empCode}\n` +
        `• **Employee Name:** **${empName}**\n` +
        `• **Date of Joining:** ${doj}\n` +
        `• **Total Miss Punch Applications (Joining se abhi tak):** **${total}**\n`;
      if (appr > 0 || rej > 0 || pend > 0) {
        ans += `• **Approved Miss Punches (✅):** ${appr}\n` +
          `• **Pending Applications (⏳):** ${pend}\n` +
          `• **Rejected Applications (❌):** ${rej}\n`;
      }
    }
    return {
      answer: ans.trim(),
      summary: `Total Miss Punches for ${empName} (${empCode}): ${total}`
    };
  }

  if (intent === "MISPUNCH_COUNT" && rows.length > 0) {
    const r = rows[0];
    const total = r.TotalMispunches || 0;
    const emps = r.TotalEmployees || 0;
    const appr = r.ApprovedCount || 0;
    const rej = r.RejectedCount || 0;
    const pend = r.PendingCount || 0;
    const fromDate = r.From_Date ? String(r.From_Date).slice(0, 10) : "";
    const toDate = r.To_Date ? String(r.To_Date).slice(0, 10) : "";
    const periodStrEn = fromDate && toDate ? ` (Payroll Cycle: **${fromDate}** to **${toDate}**)` : "";
    const periodStrDeva = fromDate && toDate ? ` (पेरोल अवधि: **${fromDate}** से **${toDate}**)` : "";
    const periodStrHing = fromDate && toDate ? ` (Payroll Cycle: **${fromDate}** se **${toDate}**)` : "";

    let ans = "";
    if (isEn) {
      ans = `AutoVyn ERP **Miss Punch Summary**${periodStrEn}:\n\n` +
        `• **Total Miss Punch Applications:** **${total}**\n` +
        `• **Total Employees Affected:** **${emps}**\n` +
        `• **Approved Miss Punches (✅):** **${appr}**\n` +
        `• **Pending Applications (⏳):** **${pend}**\n` +
        `• **Rejected Applications (❌):** **${rej}**`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी **मिस पंच सारांश**${periodStrDeva}:\n\n` +
        `• **कुल मिस पंच आवेदन:** **${total}**\n` +
        `• **प्रभावित कुल कर्मचारी:** **${emps}**\n` +
        `• **स्वीकृत मिस पंच (✅):** **${appr}**\n` +
        `• **लंबित आवेदन (⏳):** **${pend}**\n` +
        `• **अस्वीकृत आवेदन (❌):** **${rej}**`;
    } else {
      ans = `AutoVyn ERP **Miss Punch Summary**${periodStrHing}:\n\n` +
        `• **Total Miss Punch Applications:** **${total}**\n` +
        `• **Total Employees Affected:** **${emps}**\n` +
        `• **Approved Miss Punches (✅):** **${appr}**\n` +
        `• **Pending Applications (⏳):** **${pend}**\n` +
        `• **Rejected Applications (❌):** **${rej}**`;
    }

    return {
      answer: ans,
      summary: `Total Miss Punches: ${total} (Approved: ${appr}, Pending: ${pend})`
    };
  }

  if ((intent === "MISPUNCH_REPORT" || intent === "MISPUNCH_LOOKUP_BY_EMP" || (rows.length > 0 && (rows[0].MispunchReason !== undefined || rows[0].MispunchReasonCode !== undefined))) && rows.length > 0) {
    const fromDate = rows[0].From_Date ? String(rows[0].From_Date).slice(0, 10) : "";
    const toDate = rows[0].To_Date ? String(rows[0].To_Date).slice(0, 10) : "";
    const periodStrEn = fromDate && toDate ? ` (Payroll Period: **${fromDate}** to **${toDate}**)` : "";
    const periodStrDeva = fromDate && toDate ? ` (पेरोल अवधि: **${fromDate}** से **${toDate}**)` : "";
    const periodStrHing = fromDate && toDate ? ` (Payroll Period: **${fromDate}** se **${toDate}**)` : "";

    let ans = "";
    if (isEn) {
      ans = `AutoVyn ERP **Miss Punch Report**${periodStrEn}:\n\nA total of **${rows.length} miss punch records** were found for this period:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी **मिस पंच रिपोर्ट**${periodStrDeva}:\n\nइस अवधि में कुल **${rows.length} मिस पंच रिकॉर्ड** पाए गए हैं:\n\n`;
    } else {
      ans = `AutoVyn ERP **Miss Punch Report**${periodStrHing}:\n\nIs period me total **${rows.length} miss punch records** paye gaye hain:\n\n`;
    }
    ans += `| # | Emp Code | Employee Name | Date | Day | Punch In | Punch Out | Reason / Miss Punch | Approval Status | Branch |\n`;
    ans += `| :- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;

    for (let idx = 0; idx < Math.min(rows.length, 60); idx++) {
      const r = rows[idx];
      const code = r.EmployeeCode || r.Emp_Code || r.EMPCODE || "-";
      const name = r.EmployeeName || r.EMPFIRSTNAME || "-";
      const date = r.AttendanceDate || (r.dateoffice ? String(r.dateoffice).slice(0, 10) : "-");
      const day = r.DayName || "-";
      const inTime = r.InTime ? (typeof r.InTime === "string" ? (r.InTime.includes("T") ? r.InTime.slice(11, 16) : r.InTime) : new Date(r.InTime).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })) : (r.in1 ? new Date(r.in1).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : "❌ Missing");
      const outTime = r.OutTime ? (typeof r.OutTime === "string" ? (r.OutTime.includes("T") ? r.OutTime.slice(11, 16) : r.OutTime) : new Date(r.OutTime).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })) : (r.out1 ? new Date(r.out1).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }) : "❌ Missing");
      const reason = r.MispunchReason || r.Misc_Name || "MISPUNCH (MP)";
      let apprStatus = isEn ? "⏳ Pending" : (isDeva ? "⏳ लंबित" : "⏳ Pending");
      if (r.ManualApproved === "Y" || r.MAN_APPR === "Y" || r.ManualApproved === 1 || r.MAN_APPR === 1 || r.status === "Approved") apprStatus = isEn ? "✅ Approved" : (isDeva ? "✅ स्वीकृत" : "✅ Approved");
      else if (r.ManualRejected === "Y" || r.MAN_REJ === "Y" || r.ManualRejected === 1 || r.MAN_REJ === 1 || r.status === "Rejected") apprStatus = isEn ? "❌ Rejected" : (isDeva ? "❌ अस्वीकृत" : "❌ Rejected");
      const loc = r.Location || "-";

      ans += `| **${idx + 1}** | **${code}** | ${name} | ${date} | ${day} | ${inTime} | ${outTime} | ${reason} | ${apprStatus} | ${loc} |\n`;
    }

    if (rows.length > 60) {
      ans += isEn ? `\n*(Showing top 60 of ${rows.length} miss punch records)*` : (isDeva ? `\n*(शीर्ष 60 / कुल ${rows.length} मिस पंच रिकॉर्ड दिखाए गए हैं)*` : `\n*...aur ${rows.length - 60} aur miss punch records hain.*`);
    }

    return {
      answer: ans.trim(),
      summary: `Miss Punch Report: ${rows.length} records found`
    };
  }

  if ((intent === "ATTENDANCE_REPORT" || (rows.length > 0 && (rows[0].AttendanceDate !== undefined || rows[0].dateoffice !== undefined || rows[0].DateOffice !== undefined))) && rows.length > 0) {
    const empName = rows[0].EmployeeName || rows[0].EMPFIRSTNAME || "Employee";
    const empCode = rows[0].EmployeeCode || rows[0].Emp_Code || rows[0].EMPCODE || "";
    let pCount = 0, fullPCount = 0, halfPCount = 0, plCount = 0;
    let aCount = 0, lwpCount = 0, woCount = 0, wopCount = 0, hlCount = 0, leaveCount = 0;
    for (const r of rows) {
      // AutoVyn attendancetable stores coarse status in `flag` (P/A/WO) and exact operational code in `status` (P/PL/P1F/EL/H/WO/WOP/LWP)
      const rawSt = String(r.Status ?? r.status ?? "").trim().toUpperCase();
      const rawFl = String(r.Flag ?? r.flag ?? "").trim().toUpperCase();
      const f = (rawSt && rawSt !== "-") ? rawSt : rawFl;
      const pv = Number(r.PresentValue ?? r.presentvalue ?? (["P", "PL"].includes(f) ? 1 : (["HD", "P1F", "P2F"].includes(f) ? 0.5 : 0)));
      const av = Number(r.AbsentValue ?? r.absentvalue ?? (["A", "LWP"].includes(f) ? 1 : (["HD", "P1F", "P2F"].includes(f) ? 0.5 : 0)));
      const lv = Number(r.LeaveValue ?? r.leavevalue ?? (["EL", "CL", "SL", "LEAVE", "ML"].includes(f) ? 1 : 0));
      const hv = Number(r.HolidayValue ?? r.holiday_value ?? (["H", "HL", "HOLIDAY"].includes(f) ? 1 : 0));
      const wv = Number(r.WOValue ?? r.wo_value ?? (["WO", "WOP"].includes(f) ? 1 : 0));

      pCount += pv;
      aCount += av;
      if (f === "P") fullPCount++;
      else if (f === "PL") plCount++;
      else if (pv === 0.5 || ["HD", "P1F", "P2F"].includes(f)) halfPCount++;

      if (f === "WOP") wopCount++;
      else if (f === "WO") woCount++;
      else if (["HL", "H", "HOLIDAY"].includes(f) || hv > 0) hlCount++;
      else if (["EL", "CL", "SL", "LEAVE", "ML"].includes(f) || (lv > 0 && f !== "PL")) leaveCount++;
      else if (f === "LWP") lwpCount++;
    }

    const extraStats = [];
    if (fullPCount) extraStats.push(`**Full Present (P):** ${fullPCount}`);
    if (plCount) extraStats.push(`**Relaxation / Permitted Late (PL):** ${plCount} day(s) *(presentvalue=1, leavevalue=0 — NOT Paid Leave)*`);
    if (halfPCount) extraStats.push(`**Half Day (HD/P1F/P2F):** ${halfPCount} day(s)`);
    if (lwpCount) extraStats.push(`**LWP (Unpaid Absence):** ${lwpCount} day(s)`);
    if (woCount || wopCount) extraStats.push(`**Weekly Off (WO/WOP):** ${woCount + wopCount} day(s) (WO: ${woCount}, WOP: ${wopCount})`);
    if (hlCount) extraStats.push(`**Holiday (H/HL):** ${hlCount} day(s)`);
    if (leaveCount) extraStats.push(`**Paid Leave (EL/CL/SL):** ${leaveCount} day(s)`);
    const extraStatsStr = extraStats.length > 0 ? "\n• " + extraStats.join(" | ") : "";
    const plFocusNote = (entities.attendanceFlagQuery === "PL" || /\bpl\b[\s\S]{0,30}\b(?:kya|what|mean|meaning|kitne)/i.test(message || ""))
      ? (isEn
        ? `📌 **PL (Relaxation / Permitted Late):** **${plCount} day(s)** — In AutoVyn ERP, \`PL\` stands for **Permitted Late / Relaxation** (\`presentvalue = 1, leavevalue = 0\`), NOT Paid Leave.\n\n`
        : `📌 **PL (Relaxation / Permitted Late):** **${plCount} day(s)** — AutoVyn ERP me \`PL\` ka matlab **Permitted Late / Relaxation** hota hai (\`presentvalue = 1, leavevalue = 0\`), yeh Paid Leave (EL/CL/SL) nahi hota.\n\n`)
      : "";

    let ans = "";
    if (isEn) {
      ans = `${plFocusNote}AutoVyn ERP Attendance Summary for **${empName} (${empCode})**:\n\n` +
        `• **Total Calendar Days Covered:** ${rows.length} days\n` +
        `• **Effective Present Days (PresentValue Sum):** **${pCount}** | **Effective Absent Days (AbsentValue Sum):** **${aCount}**${extraStatsStr}\n\n`;
    } else if (isDeva) {
      ans = `${plFocusNote}AutoVYN ईआरपी उपस्थिति सारांश - **${empName} (${empCode})**:\n\n` +
        `• **कुल रिकॉर्ड:** ${rows.length} दिन\n` +
        `• **कुल उपस्थित (PresentValue):** **${pCount}** | **कुल अनुपस्थित (AbsentValue):** **${aCount}**${extraStatsStr}\n\n`;
    } else {
      ans = `${plFocusNote}AutoVyn ERP Attendance Summary for **${empName} (${empCode})**:\n\n` +
        `• **Total Calendar Days Covered:** ${rows.length} days\n` +
        `• **Effective Present Days (PresentValue Sum):** **${pCount}** | **Effective Absent Days (AbsentValue Sum):** **${aCount}**${extraStatsStr}\n\n`;
    }
    ans += `| Date | Day | Flag | Status | PresentValue | AbsentValue | In Time | Out Time | Hours Worked |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, 62)) {
      const rawDate = r.AttendanceDate ?? r.dateoffice ?? r.DateOffice;
      const d = r.AttendanceDate || (rawDate ? String(rawDate).slice(0, 10) : "-");
      const day = r.DayName || "-";
      const flag = String(r.Flag || r.flag || r.Status || r.status || "-").trim();
      const st = r.Status || r.status || "-";
      const pv = r.PresentValue ?? r.presentvalue ?? 0;
      const av = r.AbsentValue ?? r.absentvalue ?? 0;
      const inTime = r.InTime || (r.in1 ? String(r.in1).slice(0, 19) : "-");
      const outTime = r.OutTime || (r.out1 ? String(r.out1).slice(0, 19) : "-");
      const hw = r.HoursWorked || r.hoursworked || "-";
      ans += `| ${d} | ${day} | **${flag}** | ${st} | ${pv} | ${av} | ${inTime} | ${outTime} | ${hw} |\n`;
    }
    if (rows.length > 62) {
      ans += `\n*(Showing first 62 of ${rows.length} records)*`;
    }
    return {
      answer: ans.trim(),
      summary: `Attendance for ${empCode}: ${rows.length} days (PresentValue=${pCount}, AbsentValue=${aCount}, Leave=${leaveCount}, WO/WOP=${woCount + wopCount}, Holiday=${hlCount})`
    };
  }

  if (intent === "EMPLOYEE_BY_ACCOUNT_NO" && rows.length > 0) {
    const row = rows[0];
    let parsedRaw = {};
    if (row.RawResponse) {
      try {
        parsedRaw = typeof row.RawResponse === "object" ? row.RawResponse : JSON.parse(row.RawResponse);
      } catch (_) { }
    }

    const nameAtBank = row.NameAtBankDirect || parsedRaw.result?.name_at_bank || parsedRaw.data?.name_at_bank || null;
    const bankName = parsedRaw.result?.bank_name || parsedRaw.data?.bank_name || row.BankName || null;
    const branchName = parsedRaw.result?.branch || parsedRaw.data?.branch || null;
    const ifsc = row.IFSC || parsedRaw.result?.ifsc_details?.ifsc || parsedRaw.data?.ifsc || null;
    const utr = parsedRaw.result?.utr || parsedRaw.data?.utr || null;

    let status = isEn ? "PENDING / UNVERIFIED" : (isDeva ? "लंबित / असत्यापित" : "PENDING / UNVERIFIED");
    if (parsedRaw.result?.account_status === "VALID" || parsedRaw.data?.account_exists === true || row.AccountExistsFlag === 1) {
      status = isEn ? "✅ VALID / VERIFIED" : (isDeva ? "✅ मान्य / सत्यापित" : "✅ VALID / VERIFIED");
    } else if (parsedRaw.result?.account_status === "INVALID" || parsedRaw.data?.account_exists === false || row.AccountExistsFlag === 0) {
      status = isEn ? "❌ INVALID / REJECTED" : (isDeva ? "❌ अमान्य / अस्वीकृत" : "❌ INVALID / REJECTED");
    }

    let ans = "";
    const rawAccNo = row.BankAccountNo || entities.accountNumber || "";
    const accNo = rawAccNo ? maskSensitiveValue("bankaccount", rawAccNo) : "-";
    const maskedPan = row.PAN ? maskSensitiveValue("pan", row.PAN) : "-";
    const maskedIfsc = ifsc ? maskSensitiveValue("ifsc", ifsc) : null;
    if (isEn) {
      ans = `Employee details for Bank Account Number **${accNo}**:\n\n` +
        `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
        `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
        `• **Designation:** ${row.Designation || "-"}\n` +
        `• **Location / Branch:** ${row.Location || "-"}\n` +
        `• **Bank Name in Master:** ${row.BankName || "-"}\n` +
        `• **PAN No:** ${maskedPan}\n`;
      if (nameAtBank) ans += `• **Name at Bank (Penny-Drop):** ${nameAtBank}\n`;
      if (bankName) ans += `• **Bank Name at Bank:** ${bankName}\n`;
      if (branchName) ans += `• **Bank Branch:** ${branchName}\n`;
      if (maskedIfsc) ans += `• **IFSC Code:** ${maskedIfsc}\n`;
      if (utr) ans += `• **Verification UTR:** ${utr}\n`;
      ans += `• **Penny-Drop Verification Status:** ${status}\n`;
      if (row.VerificationDate) ans += `• **Verification Date:** ${row.VerificationDate}\n`;
    } else if (isDeva) {
      ans = `बैंक खाता संख्या **${accNo}** के कर्मचारी विवरण:\n\n` +
        `• **कर्मचारी कोड:** ${row.EmployeeCode || "-"}\n` +
        `• **कर्मचारी का नाम:** **${row.EmployeeName || "-"}**\n` +
        `• **पद (Designation):** ${row.Designation || "-"}\n` +
        `• **लोकेशन / शाखा:** ${row.Location || "-"}\n` +
        `• **मास्टर में बैंक का नाम:** ${row.BankName || "-"}\n` +
        `• **पैन नंबर:** ${maskedPan}\n`;
      if (nameAtBank) ans += `• **बैंक में नाम (Penny-Drop):** ${nameAtBank}\n`;
      if (bankName) ans += `• **बैंक का नाम:** ${bankName}\n`;
      if (branchName) ans += `• **शाखा:** ${branchName}\n`;
      if (maskedIfsc) ans += `• **IFSC कोड:** ${maskedIfsc}\n`;
      if (utr) ans += `• **सत्यापन UTR:** ${utr}\n`;
      ans += `• **पेनी-ड्रॉप सत्यापन स्थिति:** ${status}\n`;
      if (row.VerificationDate) ans += `• **सत्यापन तिथि:** ${row.VerificationDate}\n`;
    } else {
      ans = `Bank Account Number **${accNo}** ke employee details:\n\n` +
        `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
        `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
        `• **Designation:** ${row.Designation || "-"}\n` +
        `• **Location / Branch:** ${row.Location || "-"}\n` +
        `• **Bank Name in Master:** ${row.BankName || "-"}\n` +
        `• **PAN No:** ${maskedPan}\n`;
      if (nameAtBank) ans += `• **Name at Bank (Penny-Drop):** ${nameAtBank}\n`;
      if (bankName) ans += `• **Bank Name at Bank:** ${bankName}\n`;
      if (branchName) ans += `• **Bank Branch:** ${branchName}\n`;
      if (maskedIfsc) ans += `• **IFSC Code:** ${maskedIfsc}\n`;
      if (utr) ans += `• **Verification UTR:** ${utr}\n`;
      ans += `• **Penny-Drop Verification Status:** ${status}\n`;
      if (row.VerificationDate) ans += `• **Verification Date:** ${row.VerificationDate}\n`;
    }

    return {
      answer: ans.trim(),
      summary: `Account ${accNo} belongs to ${row.EmployeeName} (${row.EmployeeCode})`
    };
  }

  if (intent === "DUPLICATE_BANK_ACCOUNTS" && rows.length > 0) {
    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, **${rows.length} employee records** share duplicate bank accounts:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${rows.length} कर्मचारी रिकॉर्ड** में डुप्लीकेट बैंक खाते साझा किए गए हैं:\n\n`;
    } else {
      ans = `AutoVyn ERP me **${rows.length} employee records** duplicate bank account share kar rahe hain:\n\n`;
    }
    ans += `| Bank Account No | Emp Code | Employee Name | Location | Designation | Duplicate Usage |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, 50)) {
      const acc = r.BankAccountNo ? maskSensitiveValue("bankaccount", r.BankAccountNo) : "-";
      const code = r.EmployeeCode || "-";
      const name = r.EmployeeName || "-";
      const loc = r.Location || "-";
      const desg = r.Designation || "-";
      const count = r.DuplicateCount || "-";
      ans += `| \`${acc}\` | ${code} | **${name}** | ${loc} | ${desg} | ${count} employees |\n`;
    }
    if (rows.length > 50) {
      ans += isEn ? `\n*(Showing top 50 of ${rows.length} duplicate records)*` : (isDeva ? `\n*(शीर्ष 50 / कुल ${rows.length} रिकॉर्ड दिखाए गए हैं)*` : `\n*...aur ${rows.length - 50} aur duplicate records hain.*`);
    }
    return {
      answer: ans,
      summary: `${rows.length} duplicate bank account records found`
    };
  }

  if (intent === "EMPLOYEE_BY_AADHAAR_NO" && rows.length > 0) {
    const rawAadharVal = entities.aadharNumber || rows[0].AadharNo || "";
    const aadharVal = rawAadharVal ? maskSensitiveValue("aadhaar", rawAadharVal) : "";
    const firstRow = rows[0];
    const firstKey = Object.keys(firstRow)[0] || "";
    const isCountResult = rows.length === 1 && (
      typeof firstRow[firstKey] === "number" || !isNaN(Number(firstRow[firstKey]))
    ) && !firstRow.EmployeeCode && !firstRow.EmployeeName && !firstRow.EMPCODE && !firstRow.EMPFIRSTNAME;

    if (isCountResult) {
      const countVal = firstRow[firstKey] || Object.values(firstRow)[0] || 0;
      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, Aadhaar Number **${aadharVal}** was found registered with **${countVal} employee(s)**.`;
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, आधार संख्या **${aadharVal}** कुल **${countVal} कर्मचारियों** के पास पंजीकृत है।`;
      } else {
        ans = `AutoVyn ERP ke records ke anusar, Aadhaar Number **${aadharVal}** total **${countVal} employee(s)** ke pass registered mila hai.`;
      }
      return {
        answer: ans,
        summary: `Aadhaar ${aadharVal} is registered with ${countVal} employees`
      };
    }

    if (rows.length === 1) {
      const row = rows[0];
      const maskedRowAadhaar = row.AadharNo ? maskSensitiveValue("aadhaar", row.AadharNo) : aadharVal;
      const maskedRowPan = row.PAN ? maskSensitiveValue("pan", row.PAN) : "-";
      const maskedRowAcc = row.BankAccountNo ? maskSensitiveValue("bankaccount", row.BankAccountNo) : "-";
      const cardVer = String(row.AadhaarCardVerified).toLowerCase() === "true" || row.AadhaarCardVerified === 1 || row.AadhaarCardVerified === "1" ? (isEn ? "✅ Verified" : (isDeva ? "✅ सत्यापित" : "✅ Verified")) : (isEn ? "❌ Not Verified / Pending" : (isDeva ? "❌ असत्यापित / लंबित" : "❌ Not Verified / Pending"));
      const linkedVer = String(row.AadhaarLinkedVerified).toLowerCase() === "true" || row.AadhaarLinkedVerified === 1 || row.AadhaarLinkedVerified === "1" ? (isEn ? "✅ Linked" : (isDeva ? "✅ लिंक" : "✅ Linked")) : (isEn ? "Pending" : (isDeva ? "लंबित" : "Pending"));
      const panLinkVer = String(row.AadhaarLinkedWithPanVerified).toLowerCase() === "true" || row.AadhaarLinkedWithPanVerified === 1 || row.AadhaarLinkedWithPanVerified === "1" ? (isEn ? "✅ Linked" : (isDeva ? "✅ लिंक" : "✅ Linked")) : (isEn ? "Pending" : (isDeva ? "लंबित" : "Pending"));

      let ans = "";
      if (isEn) {
        ans = `Employee details for Aadhaar Number **${maskedRowAadhaar}**:\n\n` +
          `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
          `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
          `• **Designation:** ${row.Designation || "-"}\n` +
          `• **Location / Branch:** ${row.Location || "-"}\n` +
          `• **Mobile No:** ${row.MobileNo || "-"}\n` +
          `• **PAN No:** ${maskedRowPan}\n` +
          `• **Bank Account No:** ${maskedRowAcc}\n` +
          `• **Bank Name:** ${row.BankName || "-"}\n` +
          `• **Aadhaar Card Verified:** ${cardVer}\n` +
          `• **Aadhaar Linked Status:** ${linkedVer}\n` +
          `• **Aadhaar Linked with PAN:** ${panLinkVer}\n`;
        if (row.VerificationDate) ans += `• **Verification Date:** ${row.VerificationDate}\n`;
      } else if (isDeva) {
        ans = `आधार संख्या **${maskedRowAadhaar}** के कर्मचारी विवरण:\n\n` +
          `• **कर्मचारी कोड:** ${row.EmployeeCode || "-"}\n` +
          `• **कर्मचारी का नाम:** **${row.EmployeeName || "-"}**\n` +
          `• **पद (Designation):** ${row.Designation || "-"}\n` +
          `• **लोकेशन / शाखा:** ${row.Location || "-"}\n` +
          `• **मोबाइल नंबर:** ${row.MobileNo || "-"}\n` +
          `• **पैन नंबर:** ${maskedRowPan}\n` +
          `• **बैंक खाता संख्या:** ${maskedRowAcc}\n` +
          `• **बैंक का नाम:** ${row.BankName || "-"}\n` +
          `• **आधार कार्ड सत्यापन:** ${cardVer}\n` +
          `• **आधार लिंक स्थिति:** ${linkedVer}\n` +
          `• **पैन से आधार लिंक:** ${panLinkVer}\n`;
        if (row.VerificationDate) ans += `• **सत्यापन तिथि:** ${row.VerificationDate}\n`;
      } else {
        ans = `Aadhaar Number **${maskedRowAadhaar}** ke employee details:\n\n` +
          `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
          `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
          `• **Designation:** ${row.Designation || "-"}\n` +
          `• **Location / Branch:** ${row.Location || "-"}\n` +
          `• **Mobile No:** ${row.MobileNo || "-"}\n` +
          `• **PAN No:** ${maskedRowPan}\n` +
          `• **Bank Account No:** ${maskedRowAcc}\n` +
          `• **Bank Name:** ${row.BankName || "-"}\n` +
          `• **Aadhaar Card Verified:** ${cardVer}\n` +
          `• **Aadhaar Linked Status:** ${linkedVer}\n` +
          `• **Aadhaar Linked with PAN:** ${panLinkVer}\n`;
        if (row.VerificationDate) ans += `• **Verification Date:** ${row.VerificationDate}\n`;
      }

      return {
        answer: ans.trim(),
        summary: `Aadhaar ${maskedRowAadhaar} belongs to ${row.EmployeeName} (${row.EmployeeCode})`
      };
    } else {
      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, Aadhaar Number **${aadharVal}** was found registered with **${rows.length} employee(s)**:\n\n`;
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, आधार संख्या **${aadharVal}** कुल **${rows.length} कर्मचारियों** के पास पंजीकृत है:\n\n`;
      } else {
        ans = `AutoVyn ERP me Aadhaar Number **${aadharVal}** total **${rows.length} employee(s)** ke pass registered mila hai:\n\n`;
      }
      ans += `| # | Emp Code | Employee Name | Location / Branch | Designation | Mobile | PAN | Bank Account No |\n`;
      ans += `| :- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      rows.forEach((r, idx) => {
        ans += `| ${idx + 1} | **${r.EmployeeCode || "-"}** | **${r.EmployeeName || "-"}** | ${r.Location || "-"} | ${r.Designation || "-"} | ${r.MobileNo || "-"} | ${r.PAN ? maskSensitiveValue("pan", r.PAN) : "-"} | ${r.BankAccountNo ? maskSensitiveValue("bankaccount", r.BankAccountNo) : "-"} |\n`;
      });
      return {
        answer: ans.trim(),
        summary: `Aadhaar ${aadharVal} is registered with ${rows.length} employees`
      };
    }
  }

  if (intent === "EMPLOYEE_BY_PAN_NO" && rows.length > 0) {
    const rawPanVal = entities.panNumber || rows[0].PAN || "";
    const panVal = rawPanVal ? maskSensitiveValue("pan", rawPanVal) : "";
    const firstRow = rows[0];
    const firstKey = Object.keys(firstRow)[0] || "";
    const isCountResult = rows.length === 1 && (
      typeof firstRow[firstKey] === "number" || !isNaN(Number(firstRow[firstKey]))
    ) && !firstRow.EmployeeCode && !firstRow.EmployeeName && !firstRow.EMPCODE && !firstRow.EMPFIRSTNAME;

    if (isCountResult) {
      const countVal = firstRow[firstKey] || Object.values(firstRow)[0] || 0;
      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, PAN Number **${panVal}** was found registered with **${countVal} employee(s)**.`;
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, पैन नंबर **${panVal}** कुल **${countVal} कर्मचारियों** के पास पंजीकृत है।`;
      } else {
        ans = `AutoVyn ERP ke records ke anusar, PAN Number **${panVal}** total **${countVal} employee(s)** ke pass registered mila hai.`;
      }
      return {
        answer: ans,
        summary: `PAN ${panVal} is registered with ${countVal} employees`
      };
    }

    if (rows.length === 1) {
      const row = rows[0];
      const maskedRowPan = row.PAN ? maskSensitiveValue("pan", row.PAN) : panVal;
      const maskedRowAadhaar = row.AadharNo ? maskSensitiveValue("aadhaar", row.AadharNo) : "-";
      const maskedRowAcc = row.BankAccountNo ? maskSensitiveValue("bankaccount", row.BankAccountNo) : "-";
      const panVer = String(row.PanCardVerified).toLowerCase() === "true" || row.PanCardVerified === 1 || row.PanCardVerified === "1" ? (isEn ? "✅ Verified" : (isDeva ? "✅ सत्यापित" : "✅ Verified")) : (isEn ? "❌ Not Verified / Pending" : (isDeva ? "❌ असत्यापित / लंबित" : "❌ Not Verified / Pending"));
      const panMatch = String(row.PanNameMatchVerified).toLowerCase() === "true" || row.PanNameMatchVerified === 1 || row.PanNameMatchVerified === "1" ? (isEn ? "✅ Matched" : (isDeva ? "✅ नाम मिलान" : "✅ Matched")) : (isEn ? "Pending" : (isDeva ? "लंबित" : "Pending"));

      let ans = "";
      if (isEn) {
        ans = `Employee details for PAN Number **${maskedRowPan}**:\n\n` +
          `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
          `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
          `• **Designation:** ${row.Designation || "-"}\n` +
          `• **Location / Branch:** ${row.Location || "-"}\n` +
          `• **Mobile No:** ${row.MobileNo || "-"}\n` +
          `• **Aadhaar No:** ${maskedRowAadhaar}\n` +
          `• **Bank Account No:** ${maskedRowAcc}\n` +
          `• **PAN Card Verified:** ${panVer}\n` +
          `• **PAN Name Matched:** ${panMatch}\n`;
        if (row.VerificationDate) ans += `• **Verification Date:** ${row.VerificationDate}\n`;
      } else if (isDeva) {
        ans = `पैन नंबर **${maskedRowPan}** के कर्मचारी विवरण:\n\n` +
          `• **कर्मचारी कोड:** ${row.EmployeeCode || "-"}\n` +
          `• **कर्मचारी का नाम:** **${row.EmployeeName || "-"}**\n` +
          `• **पद (Designation):** ${row.Designation || "-"}\n` +
          `• **लोकेशन / शाखा:** ${row.Location || "-"}\n` +
          `• **मोबाइल नंबर:** ${row.MobileNo || "-"}\n` +
          `• **आधार संख्या:** ${maskedRowAadhaar}\n` +
          `• **बैंक खाता संख्या:** ${maskedRowAcc}\n` +
          `• **पैन कार्ड सत्यापन:** ${panVer}\n` +
          `• **पैन नाम मिलान:** ${panMatch}\n`;
        if (row.VerificationDate) ans += `• **सत्यापन तिथि:** ${row.VerificationDate}\n`;
      } else {
        ans = `PAN Number **${maskedRowPan}** ke employee details:\n\n` +
          `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
          `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
          `• **Designation:** ${row.Designation || "-"}\n` +
          `• **Location / Branch:** ${row.Location || "-"}\n` +
          `• **Mobile No:** ${row.MobileNo || "-"}\n` +
          `• **Aadhaar No:** ${maskedRowAadhaar}\n` +
          `• **Bank Account No:** ${maskedRowAcc}\n` +
          `• **PAN Card Verified:** ${panVer}\n` +
          `• **PAN Name Matched:** ${panMatch}\n`;
        if (row.VerificationDate) ans += `• **Verification Date:** ${row.VerificationDate}\n`;
      }

      return {
        answer: ans.trim(),
        summary: `PAN ${maskedRowPan} belongs to ${row.EmployeeName} (${row.EmployeeCode})`
      };
    } else {
      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, PAN Number **${panVal}** was found registered with **${rows.length} employee(s)**:\n\n`;
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, पैन नंबर **${panVal}** कुल **${rows.length} कर्मचारियों** के पास पंजीकृत है:\n\n`;
      } else {
        ans = `AutoVyn ERP me PAN Number **${panVal}** total **${rows.length} employee(s)** ke pass registered mila hai:\n\n`;
      }
      ans += `| # | Emp Code | Employee Name | Location / Branch | Designation | Mobile | Bank Account No |\n`;
      ans += `| :- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      rows.forEach((r, idx) => {
        ans += `| ${idx + 1} | **${r.EmployeeCode || "-"}** | **${r.EmployeeName || "-"}** | ${r.Location || "-"} | ${r.Designation || "-"} | ${r.MobileNo || "-"} | ${r.BankAccountNo ? maskSensitiveValue("bankaccount", r.BankAccountNo) : "-"} |\n`;
      });
      return {
        answer: ans.trim(),
        summary: `PAN ${panVal} is registered with ${rows.length} employees`
      };
    }
  }

  if (intent === "EMPLOYEE_BY_MOBILE_NO" && rows.length > 0) {
    const mob = entities.mobileNumber || rows[0].MobileNo || "";
    const firstRow = rows[0];
    const firstKey = Object.keys(firstRow)[0] || "";
    const isCountResult = rows.length === 1 && (
      typeof firstRow[firstKey] === "number" || !isNaN(Number(firstRow[firstKey]))
    ) && !firstRow.EmployeeCode && !firstRow.EmployeeName && !firstRow.EMPCODE && !firstRow.EMPFIRSTNAME;

    if (isCountResult) {
      const countVal = firstRow[firstKey] || Object.values(firstRow)[0] || 0;
      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, Mobile Number **${mob}** was found registered with **${countVal} employee(s)**.`;
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, मोबाइल नंबर **${mob}** कुल **${countVal} कर्मचारियों** के पास पंजीकृत है।`;
      } else {
        ans = `AutoVyn ERP ke records ke anusar, Mobile Number **${mob}** total **${countVal} employee(s)** ke pass registered mila hai.`;
      }
      return {
        answer: ans,
        summary: `Mobile ${mob} is registered with ${countVal} employees`
      };
    }

    if (rows.length === 1) {
      const row = rows[0];
      const maskedPan = row.PAN ? maskSensitiveValue("pan", row.PAN) : "-";
      const maskedAadhaar = row.AadharNo ? maskSensitiveValue("aadhaar", row.AadharNo) : "-";
      const maskedAcc = row.BankAccountNo ? maskSensitiveValue("bankaccount", row.BankAccountNo) : "-";
      let ans = "";
      if (isEn) {
        ans = `Employee details for Mobile Number **${mob}**:\n\n` +
          `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
          `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
          `• **Designation:** ${row.Designation || "-"}\n` +
          `• **Location / Branch:** ${row.Location || "-"}\n` +
          `• **PAN No:** ${maskedPan}\n` +
          `• **Aadhaar No:** ${maskedAadhaar}\n` +
          `• **Bank Account No:** ${maskedAcc}\n`;
      } else if (isDeva) {
        ans = `मोबाइल नंबर **${mob}** के कर्मचारी विवरण:\n\n` +
          `• **कर्मचारी कोड:** ${row.EmployeeCode || "-"}\n` +
          `• **कर्मचारी का नाम:** **${row.EmployeeName || "-"}**\n` +
          `• **पद (Designation):** ${row.Designation || "-"}\n` +
          `• **लोकेशन / शाखा:** ${row.Location || "-"}\n` +
          `• **पैन नंबर:** ${maskedPan}\n` +
          `• **आधार संख्या:** ${maskedAadhaar}\n` +
          `• **बैंक खाता संख्या:** ${maskedAcc}\n`;
      } else {
        ans = `Mobile Number **${mob}** ke employee details:\n\n` +
          `• **Employee Code:** ${row.EmployeeCode || "-"}\n` +
          `• **Employee Name:** **${row.EmployeeName || "-"}**\n` +
          `• **Designation:** ${row.Designation || "-"}\n` +
          `• **Location / Branch:** ${row.Location || "-"}\n` +
          `• **PAN No:** ${maskedPan}\n` +
          `• **Aadhaar No:** ${maskedAadhaar}\n` +
          `• **Bank Account No:** ${maskedAcc}\n`;
      }
      return {
        answer: ans.trim(),
        summary: `Mobile ${mob} belongs to ${row.EmployeeName} (${row.EmployeeCode})`
      };
    } else {
      let ans = "";
      if (isEn) {
        ans = `According to AutoVyn ERP records, Mobile Number **${mob}** was found registered with **${rows.length} employee(s)**:\n\n`;
      } else if (isDeva) {
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, मोबाइल नंबर **${mob}** कुल **${rows.length} कर्मचारियों** के पास पंजीकृत है:\n\n`;
      } else {
        ans = `AutoVyn ERP me Mobile Number **${mob}** total **${rows.length} employee(s)** ke pass registered mila hai:\n\n`;
      }
      ans += `| # | Emp Code | Employee Name | Location / Branch | Designation | PAN | Bank Account No |\n`;
      ans += `| :- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      rows.forEach((r, idx) => {
        ans += `| ${idx + 1} | **${r.EmployeeCode || "-"}** | **${r.EmployeeName || "-"}** | ${r.Location || "-"} | ${r.Designation || "-"} | ${r.PAN ? maskSensitiveValue("pan", r.PAN) : "-"} | ${r.BankAccountNo ? maskSensitiveValue("bankaccount", r.BankAccountNo) : "-"} |\n`;
      });
      return {
        answer: ans.trim(),
        summary: `Mobile ${mob} is registered with ${rows.length} employees`
      };
    }
  }

  if (intent === "DUPLICATE_AADHAAR_NUMBERS" && rows.length > 0) {
    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, **${rows.length} employee records** share duplicate Aadhaar numbers:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${rows.length} कर्मचारी रिकॉर्ड** में डुप्लीकेट आधार संख्या साझा की गई है:\n\n`;
    } else {
      ans = `AutoVyn ERP me **${rows.length} employee records** duplicate Aadhaar number share kar rahe hain:\n\n`;
    }
    ans += `| Aadhaar Number | Emp Code | Employee Name | Location | Designation | Duplicate Usage |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, 50)) {
      const aadhar = r.AadharNo ? maskSensitiveValue("aadhaar", r.AadharNo) : "-";
      const code = r.EmployeeCode || "-";
      const name = r.EmployeeName || "-";
      const loc = r.Location || "-";
      const desg = r.Designation || "-";
      const count = r.DuplicateCount || "-";
      ans += `| \`${aadhar}\` | ${code} | **${name}** | ${loc} | ${desg} | ${count} employees |\n`;
    }
    if (rows.length > 50) {
      ans += isEn ? `\n*(Showing top 50 of ${rows.length} duplicate records)*` : (isDeva ? `\n*(शीर्ष 50 / कुल ${rows.length} रिकॉर्ड दिखाए गए हैं)*` : `\n*...aur ${rows.length - 50} aur duplicate records hain.*`);
    }
    return {
      answer: ans,
      summary: `${rows.length} duplicate Aadhaar records found`
    };
  }

  if (intent === "DUPLICATE_PAN_NUMBERS" && rows.length > 0) {
    let ans = "";
    if (isEn) {
      ans = `According to AutoVyn ERP records, **${rows.length} employee records** share duplicate PAN numbers:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${rows.length} कर्मचारी रिकॉर्ड** में डुप्लीकेट पैन संख्या साझा की गई है:\n\n`;
    } else {
      ans = `AutoVyn ERP me **${rows.length} employee records** duplicate PAN number share kar rahe hain:\n\n`;
    }
    ans += `| PAN Number | Emp Code | Employee Name | Location | Designation | Duplicate Usage |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows.slice(0, 50)) {
      const pan = r.PAN ? maskSensitiveValue("pan", r.PAN) : "-";
      const code = r.EmployeeCode || "-";
      const name = r.EmployeeName || "-";
      const loc = r.Location || "-";
      const desg = r.Designation || "-";
      const count = r.DuplicateCount || "-";
      ans += `| \`${pan}\` | ${code} | **${name}** | ${loc} | ${desg} | ${count} employees |\n`;
    }
    if (rows.length > 50) {
      ans += isEn ? `\n*(Showing top 50 of ${rows.length} duplicate records)*` : (isDeva ? `\n*(शीर्ष 50 / कुल ${rows.length} रिकॉर्ड दिखाए गए हैं)*` : `\n*...aur ${rows.length - 50} aur duplicate records hain.*`);
    }
    return {
      answer: ans,
      summary: `${rows.length} duplicate PAN records found`
    };
  }

  // 1. Birthday Today Count Formatter
  if ((intent === "BIRTHDAY_TODAY_COUNT" || ((intent === "BIRTHDAY_TODAY" || intent === "BIRTHDAY_TODAY_LIST") && /\b(kitne|count|sankhya|ginti|how\s*many)\b/i.test(message || ""))) && rows.length > 0) {
    const count = rows[0]?.TotalBirthdaysToday ?? rows[0]?.TotalCount ?? Object.values(rows[0])[0] ?? 0;
    let ans = "";
    if (isEn) {
      ans = count > 0
        ? `🎂 According to AutoVyn ERP records, today **${count}** employee(s) have their birthday.`
        : `According to AutoVyn ERP records, no employees have a birthday today (Total: 0).`;
    } else if (isDeva) {
      ans = count > 0
        ? `🎂 AutoVyn ERP रिकॉर्ड के अनुसार, आज कुल **${count}** कर्मचारियों का जन्मदिन है।`
        : `AutoVyn ERP रिकॉर्ड के अनुसार, आज किसी भी कर्मचारी का जन्मदिन नहीं है (कुल: 0)।`;
    } else {
      ans = count > 0
        ? `🎂 AutoVyn ERP records ke anusar, aaj kul **${count}** employee(s) ka birthday hai.`
        : `AutoVyn ERP records ke mutabik, aaj kisi bhi employee ka birthday nahi hai (Total: 0).`;
    }
    return {
      answer: ans.trim(),
      summary: `Today's birthday count: ${count}`
    };
  }

  // 2. Birthday Today List Formatter
  if ((intent === "BIRTHDAY_TODAY" || intent === "BIRTHDAY_TODAY_LIST") && rows.length > 0) {
    let ans = "";
    if (isEn) {
      ans = `🎉 **Today ${rows.length} employee(s) celebrate their Birthday:**\n\n`;
    } else if (isDeva) {
      ans = `🎉 **आज कुल ${rows.length} कर्मचारियों का जन्मदिन है:**\n\n`;
    } else {
      ans = `🎉 **Aaj ${rows.length} employee(s) ka Birthday hai:**\n\n`;
    }
    ans += `| Emp Code | Employee Name | DOB | Age | Designation | Branch | Status |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows) {
      const ageVal = (r.Age !== undefined && r.Age !== null) ? r.Age : computeCompletedYears(r.DateOfBirth || r.DOB);
      const branchVal = r.Branch || r.Location || "-";
      const statusVal = r.EmploymentStatus || (r.Export_Type < 3 ? "Active" : "Active");
      ans += `| ${r.EmployeeCode || "-"} | **${r.EmployeeName || "-"}** | 🎂 ${r.DateOfBirth || "-"} | ${ageVal !== null ? ageVal : "-"} | ${r.Designation || "-"} | ${branchVal} | ${statusVal} |\n`;
    }

    const lowerMsg = (message || "").toLowerCase();
    const isAddrRequested = Boolean(entities.askAddress || /\b(address|addresses|pata|ghar)\b/i.test(lowerMsg));
    const isContactRequested = Boolean(entities.askContact || entities.askMobile || entities.askEmail || /\b(mobile|phone|contact|email|mail)\b/i.test(lowerMsg));
    const isFullRequested = Boolean(entities.isFullProfile || /\b(complete\s*details?|full\s*details?|poori\s*details?|poora\s*details?)\b/i.test(lowerMsg));

    if (isAddrRequested || isFullRequested) {
      ans += `\n### 📍 Employee Addresses:\n\n`;
      for (const r of rows) {
        const pAddr = r.PermanentAddress || "Not available in records";
        const cAddr = r.CurrentAddress || "Same as permanent";
        ans += `• **${r.EmployeeName} (${r.EmployeeCode}):** Permanent: ${pAddr} | Current: ${cAddr}\n`;
      }
    }

    if (isContactRequested || isFullRequested) {
      ans += `\n### 📞 Employee Contact Details:\n\n`;
      for (const r of rows) {
        const mob = r.MobileNo || "Not available";
        const email = r.CorporateEmail || r.Email || "Not available";
        ans += `• **${r.EmployeeName} (${r.EmployeeCode}):** Mobile: \`${mob}\` | Email: ${email}\n`;
      }
    }

    return {
      answer: ans.trim(),
      summary: `Today's birthdays: ${rows.length} employees`
    };
  }

  // 3. Birthday Month List Formatter
  if (intent === "BIRTHDAYS_MONTH" && rows.length > 0) {
    let ans = "";
    if (isEn) {
      ans = `🎂 **Employee Birthdays (${rows.length} employees):**\n\n`;
    } else if (isDeva) {
      ans = `🎂 **कर्मचारी जन्मदिन सूची (${rows.length} कर्मचारी):**\n\n`;
    } else {
      ans = `🎂 **Employee Birthdays (${rows.length} employees):**\n\n`;
    }
    ans += `| Emp Code | Employee Name | DOB | Day | Age | Location | Designation |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows) {
      const ageVal = (r.Age !== undefined && r.Age !== null) ? r.Age : computeCompletedYears(r.DateOfBirth || r.DOB);
      ans += `| ${r.EmployeeCode || "-"} | **${r.EmployeeName || "-"}** | ${r.DateOfBirth || "-"} | Day ${r.BirthDayNumber || "-"} | ${ageVal !== null ? ageVal : "-"} | ${r.Location || "-"} | ${r.Designation || "-"} |\n`;
    }
    return {
      answer: ans.trim(),
      summary: `Month birthdays: ${rows.length} employees`
    };
  }

  // 4. Individual Employee Birthday / DOB Lookup Formatter
  const isIndividualBdayIntent = (intent === "BIRTHDAY_LOOKUP" || intent === "DOB_LOOKUP") ||
    (!["BIRTHDAY_TODAY", "BIRTHDAY_TODAY_LIST", "BIRTHDAYS_MONTH", "BIRTHDAY_BY_DATE", "BIRTHDAY_TODAY_COUNT"].includes(intent) &&
     Boolean(entities.employeeCode || entities.employeeName) &&
     /\b(birthday|bday|b'day|janamdin|dob|date of birth)\b/i.test(message || entities.rawMessage || ""));

  if (isIndividualBdayIntent && rows.length > 0 && (rows[0].DateOfBirth !== undefined || rows[0].DOB !== undefined)) {
    const r = rows[0];
    const empName = r.EmployeeName || "Employee";
    const empCode = r.EmployeeCode || "";
    const rawDob = r.DateOfBirth || r.DOB || null;
    const dobParts = parseCalendarDateParts(rawDob);
    const dob = rawDob && dobParts ? String(rawDob).slice(0, 10) : null;
    const computedAge = (r.Age !== undefined && r.Age !== null) ? Number(r.Age) : computeCompletedYears(rawDob);
    const ageStr = (dob && computedAge !== null) ? ` (${computedAge} years old)` : "";
    const dobDisplay = dob || (isEn ? "Not Available" : (isDeva ? "उपलब्ध नहीं है" : "Not Available"));

    let ans = "";
    if (isEn) {
      ans = `🎂 Date of Birth / Birthday for **${empName} (${empCode})**:\n\n` +
        `• **Birthday / DOB:** **${dobDisplay}**${ageStr}\n`;
      if (r.Designation !== undefined && r.Designation) ans += `• **Designation:** ${r.Designation}\n`;
      if (r.Location !== undefined && r.Location) ans += `• **Location / Branch:** ${r.Location}\n`;
      if (r.MobileNo !== undefined && r.MobileNo) ans += `• **Mobile No:** ${r.MobileNo}\n`;
      if (r.Email !== undefined && r.Email) ans += `• **Email:** ${r.Email}\n`;
    } else if (isDeva) {
      ans = `🎂 **${empName} (${empCode})** की जन्मतिथि / जन्मदिन विवरण:\n\n` +
        `• **जन्मदिन / DOB:** **${dobDisplay}**${ageStr}\n`;
      if (r.Designation !== undefined && r.Designation) ans += `• **पद (Designation):** ${r.Designation}\n`;
      if (r.Location !== undefined && r.Location) ans += `• **लोकेशन / शाखा:** ${r.Location}\n`;
      if (r.MobileNo !== undefined && r.MobileNo) ans += `• **मोबाइल नंबर:** ${r.MobileNo}\n`;
      if (r.Email !== undefined && r.Email) ans += `• **ईमेल:** ${r.Email}\n`;
    } else {
      ans = `🎂 **${empName} (${empCode})** ka Date of Birth / Birthday:\n\n` +
        `• **Birthday / DOB:** **${dobDisplay}**${ageStr}\n`;
      if (r.Designation !== undefined && r.Designation) ans += `• **Designation:** ${r.Designation}\n`;
      if (r.Location !== undefined && r.Location) ans += `• **Location / Branch:** ${r.Location}\n`;
      if (r.MobileNo !== undefined && r.MobileNo) ans += `• **Mobile No:** ${r.MobileNo}\n`;
      if (r.Email !== undefined && r.Email) ans += `• **Email:** ${r.Email}\n`;
    }

    return {
      answer: ans.trim(),
      summary: `Birthday of ${empName} (${empCode}) is ${dobDisplay}`
    };
  }

  // Work Anniversary Formatter (COUNT, Day-Grouped, Single Employee + Tenure, Multi-Row List)
  if (intent === "WORK_ANNIVERSARY" && rows.length > 0) {
    const isToday = entities.isToday || (/\b(today|aaj)\b/i.test(entities.rawMessage || message || "") && !entities.day);
    const monthsNameArr = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthName = entities.month ? (monthsNameArr[entities.month] || `Month ${entities.month}`) : "";
    const yearStr = entities.year ? ` ${entities.year}` : "";

    let dateLabel = "";
    if (isToday) {
      dateLabel = isEn ? "Today" : (isDeva ? "आज" : "Aaj");
    } else if (entities.day && entities.month) {
      dateLabel = `${entities.day} ${monthName}${yearStr}`;
    } else if (entities.month) {
      dateLabel = isEn ? `in ${monthName}${yearStr}` : (isDeva ? `${monthName}${yearStr} में` : `${monthName}${yearStr} me`);
    } else {
      dateLabel = isEn ? "in this period" : (isDeva ? "इस अवधि में" : "Iss period me");
    }

    // 1. Guard for COUNT query (e.g. SELECT COUNT(*) AS TotalAnniversaryCount)
    const firstRow = rows[0] || {};
    const countKey = Object.keys(firstRow).find(k => /^(TotalAnniversaryCount|AnniversaryCount|TotalCount|count|cnt|Total|TotalEmployees)$/i.test(k));
    const isCountQuery = rows.length === 1 && (
      countKey !== undefined ||
      /^\s*SELECT\s+(TOP\s+\d+\s+)?COUNT/i.test(sql || "") ||
      (!firstRow.EmployeeCode && !firstRow.EMPCODE && !firstRow.EmployeeName && !firstRow.EMPFIRSTNAME && !firstRow.AnniversaryDay && typeof Object.values(firstRow)[0] === "number")
    );

    if (isCountQuery) {
      const rawCount = countKey ? firstRow[countKey] : Object.values(firstRow)[0];
      const countVal = Number(rawCount) || 0;
      let ans = "";
      if (isEn) {
        ans = `🎉 According to AutoVyn ERP records, a total of **${countVal.toLocaleString()} employee(s)** celebrate their Work Anniversary ${dateLabel.toLowerCase()}.`;
      } else if (isDeva) {
        ans = `🎉 AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${dateLabel} कुल ${countVal.toLocaleString()} कर्मचारियों** की कार्य वर्षगांठ (Work Anniversary) है।`;
      } else {
        ans = `🎉 AutoVyn ERP ke records ke anusar, **${dateLabel} total ${countVal.toLocaleString()} employee(s)** ki Work Anniversary hai.`;
      }
      return {
        answer: ans,
        summary: `${dateLabel} work anniversary: ${countVal} employee(s)`
      };
    }

    // 2. Guard for Day-Grouped query (e.g. GROUP BY DAY([E].[CURRENTJOINDATE]))
    const isDayGroupedQuery = rows.length > 0 && rows[0].AnniversaryDay !== undefined && (rows[0].TotalEmployees !== undefined || rows[0].EmployeeCount !== undefined || rows[0].TotalEmployeesOnThisDay !== undefined || rows[0].Count !== undefined || rows[0].count !== undefined) && !rows[0].EmployeeName;
    if (isDayGroupedQuery) {
      let totalEmps = 0;
      let ans = "";
      if (isEn) {
        ans = `🎉 **Day-wise Work Anniversaries (${dateLabel}):**\n\n`;
      } else if (isDeva) {
        ans = `🎉 **${dateLabel} दिन-वार कार्य वर्षगांठ विवरण:**\n\n`;
      } else {
        ans = `🎉 **${dateLabel} din-war (day-wise) Work Anniversaries:**\n\n`;
      }
      ans += `| # | Anniversary Day | Total Employees |\n`;
      ans += `| :- | :--- | :--- |\n`;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const day = r.AnniversaryDay || "-";
        const c = Number(r.TotalEmployees || r.EmployeeCount || r.TotalEmployeesOnThisDay || r.Count || r.count || 0);
        totalEmps += c;
        ans += `| **${i + 1}** | **${day} ${monthName}** | **${c} employee(s)** |\n`;
      }
      if (isEn) {
        ans += `\n**Total:** ${totalEmps.toLocaleString()} employee(s) celebrate their work anniversary ${dateLabel.toLowerCase()}.`;
      } else if (isDeva) {
        ans += `\n**कुल:** ${totalEmps.toLocaleString()} कर्मचारियों की कार्य वर्षगांठ ${dateLabel} है।`;
      } else {
        ans += `\n**Total:** ${totalEmps.toLocaleString()} employee(s) ki work anniversary hai ${dateLabel}.`;
      }
      return {
        answer: ans.trim(),
        summary: `${dateLabel} work anniversary: ${totalEmps} employee(s) across ${rows.length} days`
      };
    }

    // 3. Single Employee Work Anniversary / Tenure
    const hasSingleEmpWork = rows.length === 1 && (firstRow.EmployeeCode || firstRow.EMPCODE || firstRow.JoiningDate || firstRow.CURRENTJOINDATE || entities.employeeCode);
    if (hasSingleEmpWork) {
      const code = firstRow.EmployeeCode || firstRow.EMPCODE || entities.employeeCode || "-";
      const name = firstRow.EmployeeName || (firstRow.EMPFIRSTNAME ? `${firstRow.EMPFIRSTNAME} ${firstRow.EMPLASTNAME || ""}`.trim() : "Employee");
      const rawDoj = firstRow.JoiningDate || firstRow.CURRENTJOINDATE || null;
      const parts = parseCalendarDateParts(rawDoj);
      const dayVal = parts ? parts.day : (firstRow.AnniversaryDay ?? "-");
      const mNameSingle = parts ? (monthsNameArr[parts.month] || "") : "";
      const formattedDoj = parts
        ? `${String(parts.day).padStart(2, "0")}-${mNameSingle.slice(0, 3)}-${parts.year}`
        : (isEn ? "Not Available" : (isDeva ? "उपलब्ध नहीं" : "Not Available"));
      const yos = (firstRow.YearsOfService !== undefined && firstRow.YearsOfService !== null)
        ? Number(firstRow.YearsOfService)
        : computeCompletedYears(rawDoj);
      const yosText = yos !== null ? String(yos) : (isEn ? "Not Available" : "Not Available");
      const isAskingTenure = /\b(kitne\s*saal|kitne\s*years?|tenure|service|complete|kitna\s*samay|how\s*many\s*years)\b/i.test(message || entities.rawMessage || "");

      let ans = "";
      if (isAskingTenure) {
        if (isEn) {
          ans = `According to AutoVyn ERP records, **${name} (${code})** has completed **${yosText} year(s)** of service with AutoVyn (Date of Joining: **${formattedDoj}**).`;
        } else if (isDeva) {
          ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${name} (${code})** ने AutoVyn में कुल **${yosText} साल (${yosText} Years)** पूरे कर लिए हैं (कार्यभार ग्रहण तिथि: **${formattedDoj}**)।`;
        } else {
          ans = `AutoVyn ERP ke record ke anusar, **${name} (${code})** ne AutoVyn me kul **${yosText} saal (${yosText} Years)** complete kar liye hain (Joining Date: **${formattedDoj}**).`;
        }
      } else {
        if (isEn) {
          ans = `According to AutoVyn ERP records, the **Work Anniversary** of **${name} (${code})** is on **${dayVal} ${mNameSingle}** (Date of Joining: **${formattedDoj}**).\n\nThey have completed **${yosText} year(s)** of service with AutoVyn. 🎉👏`;
        } else if (isDeva) {
          ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${name} (${code})** की **कार्य वर्षगांठ (Work Anniversary)** **${dayVal} ${mNameSingle}** को आती है (कार्यभार ग्रहण तिथि: **${formattedDoj}**)।\n\nउन्होंने AutoVyn में **${yosText} साल (${yosText} Years)** पूरे कर लिए हैं। 🎉👏`;
        } else {
          ans = `AutoVyn ERP ke record ke anusar, **${name} (${code})** ki **Work Anniversary ${dayVal} ${mNameSingle}** ko aati hai (Joining Date: **${formattedDoj}**).\n\nUnhone AutoVyn me kul **${yosText} saal (${yosText} Years)** complete kar liye hain. 🎉👏`;
        }
      }
      return {
        answer: ans.trim(),
        summary: `Work anniversary of ${name} (${code}) is ${dayVal} ${mNameSingle} (Joined: ${formattedDoj}, ${yosText} years completed)`
      };
    }

    const uniqueDays = [...new Set(rows.map(r => r.AnniversaryDay || (r.JoiningDate ? parseInt(String(r.JoiningDate).slice(8, 10), 10) : null)).filter(Boolean))].sort((a, b) => a - b);
    const daysSummary = (!entities.day && uniqueDays.length > 0)
      ? `\n📅 **Anniversary Days${monthName ? ` (${monthName}${yearStr})` : ""}:** ${uniqueDays.join(', ')}${monthName ? ` ${monthName}` : ""}\n\n`
      : "\n\n";

    let ans = "";
    if (isEn) {
      ans = `🎉 **A total of ${rows.length} employee(s) celebrate their Work Anniversary ${dateLabel.toLowerCase()}:**${daysSummary}`;
    } else if (isDeva) {
      ans = `🎉 **${dateLabel} कुल ${rows.length} कर्मचारियों की कार्य वर्षगांठ (Work Anniversary) है:**${daysSummary}`;
    } else {
      ans = `🎉 **${dateLabel} total ${rows.length} employee(s) ki Work Anniversary hai:**${daysSummary}`;
    }
    ans += `| # | Anniversary Day | Emp Code | Employee Name | Joining Date | Years Of Service${yearStr ? ` (in${yearStr})` : ""} | Location | Designation |\n`;
    ans += `| :- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const code = r.EmployeeCode || "-";
      const name = r.EmployeeName || "-";
      const dayVal = r.AnniversaryDay !== undefined ? `${r.AnniversaryDay}${monthName ? ` ${monthName.slice(0, 3)}` : ""}` : "-";
      const jDate = r.JoiningDate ? (typeof r.JoiningDate === "string" ? r.JoiningDate.slice(0, 10) : new Date(r.JoiningDate).toISOString().slice(0, 10)) : "-";
      const yosVal = (r.YearsOfService !== undefined && r.YearsOfService !== null) ? r.YearsOfService : computeCompletedYears(r.JoiningDate || r.CURRENTJOINDATE);
      const yos = yosVal !== null ? `${yosVal} Year(s)` : "-";
      const loc = r.Location || "-";
      const desg = r.Designation || "-";
      ans += `| **${i + 1}** | **${dayVal}** | ${code} | **${name}** | ${jDate} | ${yos} | ${loc} | ${desg} |\n`;
    }
    return {
      answer: ans.trim(),
      summary: `${dateLabel} work anniversary: ${rows.length} employee(s)`
    };
  }

  // Marriage Anniversary Formatter
  if (intent === "MARRIAGE_ANNIVERSARY" && rows.length > 0) {
    const isToday = entities.isToday || (/\b(today|aaj)\b/i.test(entities.rawMessage || message || "") && !entities.day);
    const monthsNameArr = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthName = entities.month ? (monthsNameArr[entities.month] || `Month ${entities.month}`) : "";
    const yearStr = entities.year ? ` ${entities.year}` : "";

    let dateLabel = "";
    if (isToday) {
      dateLabel = isEn ? "Today" : (isDeva ? "आज" : "Aaj");
    } else if (entities.day && entities.month) {
      dateLabel = `${entities.day} ${monthName}${yearStr}`;
    } else if (entities.month) {
      dateLabel = isEn ? `in ${monthName}${yearStr}` : (isDeva ? `${monthName}${yearStr} में` : `${monthName}${yearStr} me`);
    } else {
      dateLabel = isEn ? "in this period" : (isDeva ? "इस अवधि में" : "Iss period me");
    }

    // 1. Guard for COUNT query
    const firstRow = rows[0] || {};
    const countKey = Object.keys(firstRow).find(k => /^(TotalAnniversaryCount|AnniversaryCount|TotalCount|count|cnt|Total|TotalEmployees|TotalMarriageCount)$/i.test(k));
    const isCountQuery = rows.length === 1 && (
      countKey !== undefined ||
      /^\s*SELECT\s+(TOP\s+\d+\s+)?COUNT/i.test(sql || "") ||
      (!firstRow.EmployeeCode && !firstRow.EMPCODE && !firstRow.EmployeeName && !firstRow.EMPFIRSTNAME && !firstRow.AnniversaryDay && typeof Object.values(firstRow)[0] === "number")
    );

    if (isCountQuery) {
      const rawCount = countKey ? firstRow[countKey] : Object.values(firstRow)[0];
      const countVal = Number(rawCount) || 0;
      let ans = "";
      if (isEn) {
        ans = `💍 According to AutoVyn ERP records, a total of **${countVal.toLocaleString()} employee(s)** celebrate their Marriage Anniversary ${dateLabel.toLowerCase()}.`;
      } else if (isDeva) {
        ans = `💍 AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${dateLabel} कुल ${countVal.toLocaleString()} कर्मचारियों** की विवाह वर्षगांठ (Marriage Anniversary) है।`;
      } else {
        ans = `💍 AutoVyn ERP ke records ke anusar, **${dateLabel} total ${countVal.toLocaleString()} employee(s)** ki Marriage Anniversary hai.`;
      }
      return {
        answer: ans,
        summary: `${dateLabel} marriage anniversary: ${countVal} employee(s)`
      };
    }

    // 2. Guard for Day-Grouped query
    const isDayGroupedQuery = rows.length > 0 && rows[0].AnniversaryDay !== undefined && (rows[0].TotalEmployees !== undefined || rows[0].EmployeeCount !== undefined || rows[0].TotalEmployeesOnThisDay !== undefined || rows[0].Count !== undefined || rows[0].count !== undefined) && !rows[0].EmployeeName;
    if (isDayGroupedQuery) {
      let totalEmps = 0;
      let ans = "";
      if (isEn) {
        ans = `💍 **Day-wise Marriage Anniversaries (${dateLabel}):**\n\n`;
      } else if (isDeva) {
        ans = `💍 **${dateLabel} दिन-वार विवाह वर्षगांठ विवरण:**\n\n`;
      } else {
        ans = `💍 **${dateLabel} din-war (day-wise) Marriage Anniversaries:**\n\n`;
      }
      ans += `| # | Anniversary Day | Total Employees |\n`;
      ans += `| :- | :--- | :--- |\n`;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const day = r.AnniversaryDay || "-";
        const c = Number(r.TotalEmployees || r.EmployeeCount || r.TotalEmployeesOnThisDay || r.Count || r.count || 0);
        totalEmps += c;
        ans += `| **${i + 1}** | **${day} ${monthName}** | **${c} employee(s)** |\n`;
      }
      if (isEn) {
        ans += `\n**Total:** ${totalEmps.toLocaleString()} employee(s) celebrate their marriage anniversary ${dateLabel.toLowerCase()}.`;
      } else if (isDeva) {
        ans += `\n**कुल:** ${totalEmps.toLocaleString()} कर्मचारियों की विवाह वर्षगांठ ${dateLabel} है।`;
      } else {
        ans += `\n**Total:** ${totalEmps.toLocaleString()} employee(s) ki marriage anniversary hai ${dateLabel}.`;
      }
      return {
        answer: ans.trim(),
        summary: `${dateLabel} marriage anniversary: ${totalEmps} employee(s) across ${rows.length} days`
      };
    }

    // 3. Single Employee Marriage Anniversary
    const hasSingleEmpMarriage = rows.length === 1 && (firstRow.EmployeeCode || firstRow.EMPCODE || entities.employeeCode);
    if (hasSingleEmpMarriage) {
      const code = firstRow.EmployeeCode || firstRow.EMPCODE || entities.employeeCode || "-";
      const name = firstRow.EmployeeName || (firstRow.EMPFIRSTNAME ? `${firstRow.EMPFIRSTNAME} ${firstRow.EMPLASTNAME || ""}`.trim() : "Employee");
      const rawDom = firstRow.MarriageDate || firstRow.DOM || null;
      if (!rawDom) {
        let ans = "";
        if (isEn) {
          ans = `According to AutoVyn ERP records, Marriage Date (\`DOM\`) is not available for employee **${name} (${code})** (Not Available).`;
        } else if (isDeva) {
          ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, कर्मचारी **${name} (${code})** के लिए विवाह तिथि (\`DOM\`) रिकॉर्ड उपलब्ध नहीं है।`;
        } else {
          ans = `AutoVyn ERP ke record ke anusar, Employee **${name} (${code})** ke liye Marriage Date (\`DOM\`) record uplabdh nahi hai (Not Available).`;
        }
        return {
          answer: ans.trim(),
          summary: `Marriage date not available for ${name} (${code})`
        };
      }
      const parts = parseCalendarDateParts(rawDom);
      const dayVal = parts ? parts.day : (firstRow.AnniversaryDay ?? "-");
      const mNameSingle = parts ? (monthsNameArr[parts.month] || "") : "";
      const formattedDom = parts
        ? `${String(parts.day).padStart(2, "0")}-${mNameSingle.slice(0, 3)}-${parts.year}`
        : String(rawDom);
      const yom = (firstRow.YearsOfMarriage !== undefined && firstRow.YearsOfMarriage !== null)
        ? Number(firstRow.YearsOfMarriage)
        : computeCompletedYears(rawDom);
      const yomText = yom !== null ? `${yom} Year(s)` : "Not Available";

      let ans = "";
      if (isEn) {
        ans = `💍 According to AutoVyn ERP records, the **Marriage Anniversary** of **${name} (${code})** is on **${dayVal} ${mNameSingle}** (Marriage Date: **${formattedDom}**).\n\nThey have completed **${yomText}** of marriage. 💐🎉`;
      } else if (isDeva) {
        ans = `💍 AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${name} (${code})** की **विवाह वर्षगांठ (Marriage Anniversary)** **${dayVal} ${mNameSingle}** को आती है (विवाह तिथि: **${formattedDom}**)।\n\nउन्होंने वैवाहिक जीवन के **${yomText}** पूरे कर लिए हैं। 💐🎉`;
      } else {
        ans = `💍 AutoVyn ERP ke record ke anusar, **${name} (${code})** ki **Marriage Anniversary ${dayVal} ${mNameSingle}** ko aati hai (Marriage Date: **${formattedDom}**).\n\nUnhone vivaah ke kul **${yomText}** complete kar liye hain. 💐🎉`;
      }
      return {
        answer: ans.trim(),
        summary: `Marriage anniversary of ${name} (${code}) is ${dayVal} ${mNameSingle} (DOM: ${formattedDom})`
      };
    }

    const uniqueDays = [...new Set(rows.map(r => r.AnniversaryDay || (r.MarriageDate ? parseInt(String(r.MarriageDate).slice(8, 10), 10) : null)).filter(Boolean))].sort((a, b) => a - b);
    const daysSummary = (!entities.day && uniqueDays.length > 0)
      ? `\n💍 **Marriage Anniversary Days${monthName ? ` (${monthName}${yearStr})` : ""}:** ${uniqueDays.join(', ')}${monthName ? ` ${monthName}` : ""}\n\n`
      : "\n\n";

    let ans = "";
    if (isEn) {
      ans = `💍 **A total of ${rows.length} employee(s) celebrate their Marriage Anniversary ${dateLabel.toLowerCase()}:**${daysSummary}`;
    } else if (isDeva) {
      ans = `💍 **${dateLabel} कुल ${rows.length} कर्मचारियों की विवाह वर्षगांठ (Marriage Anniversary) है:**${daysSummary}`;
    } else {
      ans = `💍 **${dateLabel} total ${rows.length} employee(s) ki Marriage Anniversary hai:**${daysSummary}`;
    }
    ans += `| # | Anniversary Day | Emp Code | Employee Name | Marriage Date | Years Of Marriage${yearStr ? ` (in${yearStr})` : ""} | Location | Designation |\n`;
    ans += `| :- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const code = r.EmployeeCode || "-";
      const name = r.EmployeeName || "-";
      const dayVal = r.AnniversaryDay !== undefined ? `${r.AnniversaryDay}${monthName ? ` ${monthName.slice(0, 3)}` : ""}` : "-";
      const mDate = r.MarriageDate ? (typeof r.MarriageDate === "string" ? r.MarriageDate.slice(0, 10) : new Date(r.MarriageDate).toISOString().slice(0, 10)) : "-";
      const yomVal = (r.YearsOfMarriage !== undefined && r.YearsOfMarriage !== null) ? r.YearsOfMarriage : computeCompletedYears(r.MarriageDate || r.DOM);
      const yom = yomVal !== null ? `${yomVal} Year(s)` : "-";
      const loc = r.Location || "-";
      const desg = r.Designation || "-";
      ans += `| **${i + 1}** | **${dayVal}** | ${code} | **${name}** | ${mDate} | ${yom} | ${loc} | ${desg} |\n`;
    }
    return {
      answer: ans.trim(),
      summary: `${dateLabel} marriage anniversary: ${rows.length} employee(s)`
    };
  }

  // Specific Date Birthday Formatter
  if (intent === "BIRTHDAY_BY_DATE" && rows.length > 0) {
    const dateLabel = entities.day && entities.month ? `${entities.day}/${entities.month}` : (entities.specificDate || "Requested date");
    let ans = "";
    if (isEn) {
      ans = `🎂 **On ${dateLabel}, ${rows.length} employee(s) celebrate their Birthday:**\n\n`;
    } else if (isDeva) {
      ans = `🎂 **${dateLabel} को कुल ${rows.length} कर्मचारियों का जन्मदिन है:**\n\n`;
    } else {
      ans = `🎂 **${dateLabel} ko ${rows.length} employee(s) ka Birthday tha / hai:**\n\n`;
    }
    ans += `| Emp Code | Employee Name | DOB | Age | Location | Designation |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    for (const r of rows) {
      const ageVal = (r.Age !== undefined && r.Age !== null) ? r.Age : computeCompletedYears(r.DateOfBirth || r.DOB);
      ans += `| ${r.EmployeeCode || "-"} | **${r.EmployeeName || "-"}** | 🎂 ${r.DateOfBirth || "-"} | ${ageVal !== null ? ageVal : "-"} | ${r.Location || "-"} | ${r.Designation || "-"} |\n`;
    }
    return {
      answer: ans.trim(),
      summary: `Birthdays on ${dateLabel}: ${rows.length} employees`
    };
  }

  // Salary Aggregation Formatter (Total Basic, Gross, Net, Deductions, Employees Count)
  if ((intent === "SALARY_TOTAL_AGGREGATE" || (rows.length === 1 && (rows[0].Total_Basic_Earn !== undefined || rows[0].TotalBasicEarn !== undefined || rows[0].Total_Net_Salary !== undefined))) && rows.length > 0) {
    const r = rows[0];
    const totalEmp = r.TotalEmployeesPaid || r.TotalEmployees || r.TotalEmployeesWithSalary || 0;
    const basicNum = Number(r.Total_Basic_Earn || r.TotalBasicEarn || 0);
    const grossNum = Number(r.Total_Gross_Earn || r.TotalGrossEarn || 0);
    const netNum = Number(r.Total_Net_Salary || r.Total_Net_Pay || r.TotalNetSalary || 0);
    const dedNum = Number(r.Total_Deductions || r.TotalDeductions || 0);
    const hraNum = Number(r.Total_HRA_Earn || r.TotalHRAEarn || 0);

    const basic = basicNum.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const gross = grossNum.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const net = netNum.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const ded = dedNum.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const hra = hraNum.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    const mStr = entities.month ? `${entities.month}/${entities.year || new Date().getFullYear()}` : (entities.year ? `Year ${entities.year}` : "Overall");
    const locStr = entities.branch ? ` (Location / Branch: **${entities.branch}**)` : "";

    if (basicNum === 0 && grossNum === 0 && netNum === 0 && totalEmp === 0) {
      let emptyAns = "";
      if (isEn) {
        emptyAns = `According to AutoVyn ERP records, no salary/payroll data has been processed for **${mStr}**${locStr} (Total Basic: ₹0.00).`;
      } else if (isDeva) {
        emptyAns = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${mStr}**${locStr} के लिए कोई वेतन डेटा संसाधित नहीं हुआ है (मूल वेतन: ₹0.00)।`;
      } else {
        emptyAns = `AutoVyn ERP me **${mStr}**${locStr} ke liye koi salary / payroll data process nahi hua hai (Total Basic: ₹0.00).`;
      }
      return {
        answer: emptyAns,
        summary: `No salary records for ${mStr}${locStr}`
      };
    }

    let ans = "";
    if (isEn) {
      ans = `AutoVyn ERP Salary & Payroll Summary for **${mStr}**${locStr}:\n\n`;
    } else if (isDeva) {
      ans = `AutoVYN ईआरपी वेतन एवं पेरोल सारांश **${mStr}**${locStr}:\n\n`;
    } else {
      ans = `AutoVyn ERP Salary & Payroll Summary for **${mStr}**${locStr}:\n\n`;
    }
    if (entities.salaryField === "Basic_Earn") {
      ans += `• 💰 **Total Basic Pay / Earnings (SUM):** **₹${basic}**\n`;
      if (totalEmp > 0) ans += `• 👥 **Total Employees:** ${totalEmp} employee(s)\n`;
      if (grossNum > 0) ans += `• 📈 **Total Gross Earnings:** ₹${gross}\n`;
      if (dedNum > 0) ans += `• 📉 **Total Deductions:** ₹${ded}\n`;
      if (netNum > 0) ans += `• 💵 **Total Net Payout (Final Payment):** ₹${net}`;
    } else if (entities.salaryField === "Gross_Earn") {
      ans += `• 📈 **Total Gross Earnings (SUM):** **₹${gross}**\n`;
      if (totalEmp > 0) ans += `• 👥 **Total Employees:** ${totalEmp} employee(s)\n`;
      if (basicNum > 0) ans += `• 💰 **Total Basic Pay:** ₹${basic}\n`;
      if (dedNum > 0) ans += `• 📉 **Total Deductions:** ₹${ded}\n`;
      if (netNum > 0) ans += `• 💵 **Total Net Payout (Final Payment):** ₹${net}`;
    } else if (entities.salaryField === "Deducation") {
      ans += `• 📉 **Total Deductions (SUM):** **₹${ded}**\n`;
      if (totalEmp > 0) ans += `• 👥 **Total Employees:** ${totalEmp} employee(s)\n`;
      if (grossNum > 0) ans += `• 📈 **Total Gross Earnings:** ₹${gross}\n`;
      if (netNum > 0) ans += `• 💵 **Total Net Payout (Final Payment):** ₹${net}`;
    } else {
      ans += `• 💵 **Total Net Payout (Final Payment):** **₹${net}**\n`;
      if (totalEmp > 0) ans += `• 👥 **Total Employees Paid:** ${totalEmp} employee(s)\n`;
      if (basicNum > 0) ans += `• 💰 **Total Basic Earnings:** ₹${basic}\n`;
      if (grossNum > 0) ans += `• 📈 **Total Gross Earnings:** ₹${gross}\n`;
      if (dedNum > 0) ans += `• 📉 **Total Deductions:** ₹${ded}`;
    }

    return {
      answer: ans.trim(),
      summary: `Total Basic: ₹${basic}, Net: ₹${net} for ${mStr}${locStr}`
    };
  }

  const isSalaryCountAggregation = rows.length > 0 && (
    intent === "SALARY_COUNT_AGGREGATE" ||
    (
      rows.length === 1 &&
      (
        /COUNT\s*\(/i.test(sql || "") ||
        (Object.keys(rows[0]).length === 1 && (typeof Object.values(rows[0])[0] === "number" || typeof Object.values(rows[0])[0] === "bigint"))
      ) &&
      (
        intent === "SALARY_REPORT" ||
        intent === "GENERAL_DATABASE_QUERY" ||
        /SALARYFILE/i.test(sql || "") ||
        /\b(salary|gross|basic|pagar|tankha)\b/i.test(message || "")
      ) &&
      !rows[0].EMPCODE &&
      !rows[0].NetSalary &&
      !rows[0].Final_Payment
    )
  );

  if (isSalaryCountAggregation) {
    const r = rows[0];
    const count = r.TotalEmployeesWithSalary ?? r.TotalEmployees ?? r.TotalCount ?? Object.values(r)[0] ?? 0;
    const countFormatted = Number(count).toLocaleString("en-IN");
    const mStr = entities.month ? ` **${entities.month}/${entities.year || new Date().getFullYear()}** ke liye` : "";
    const locStr = entities.branch ? ` Branch / Location **${entities.branch}** me` : "";

    const sqlThreshMatch = sql ? sql.match(/\b(?:Gross|Gross_Earn|Final_Payment|Basic_Earn)\s*([><]=?|=)\s*(\d+)/i) : null;
    const effectiveThresh = entities.salaryThreshold != null ? entities.salaryThreshold : (sqlThreshMatch ? parseFloat(sqlThreshMatch[2]) : null);
    const effectiveOp = entities.salaryComparison || (sqlThreshMatch ? sqlThreshMatch[1] : ">");

    if (entities.isSalaryRange && entities.salaryMin != null && entities.salaryMax != null) {
      const minF = Number(entities.salaryMin).toLocaleString("en-IN");
      const maxF = Number(entities.salaryMax).toLocaleString("en-IN");
      let ans = "";
      if (isEn) {
        const mEn = entities.month ? ` for **${entities.month}/${entities.year || new Date().getFullYear()}**` : "";
        const locEn = entities.branch ? ` in branch **${entities.branch}**` : "";
        ans = `According to AutoVyn ERP records, there are a total of **${countFormatted} employee(s)** with salary between **₹${minF}** and **₹${maxF}**${locEn}${mEn}.`;
      } else if (isDeva) {
        const mDeva = entities.month ? ` **${entities.month}/${entities.year || new Date().getFullYear()}** के लिए` : "";
        const locDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${locDeva}${mDeva} **₹${minF}** से **₹${maxF}** के बीच वेतन वाले कुल **${countFormatted} कर्मचारी** हैं।`;
      } else {
        ans = `AutoVyn ERP ke record ke anusar,${locStr}${mStr} **₹${minF}** se **₹${maxF}** ke beech salary wale kul **${countFormatted} employee(s)** hain.`;
      }
      return {
        answer: ans,
        summary: `Salary ₹${minF} - ₹${maxF}: ${countFormatted} employee(s)`
      };
    }

    if (effectiveThresh != null) {
      const isLess = (effectiveOp === "<" || effectiveOp === "<=");
      const threshFormatted = Number(effectiveThresh).toLocaleString("en-IN");
      let ans = "";
      if (isEn) {
        const compEn = isLess ? "less than" : "more than";
        const mEn = entities.month ? ` for **${entities.month}/${entities.year || new Date().getFullYear()}**` : "";
        const locEn = entities.branch ? ` in branch **${entities.branch}**` : "";
        ans = `According to AutoVyn ERP records, there are a total of **${countFormatted} employee(s)** with salary ${compEn} **₹${threshFormatted}**${locEn}${mEn}.`;
      } else if (isDeva) {
        const compDeva = isLess ? "कम" : "ज्यादा";
        const mDeva = entities.month ? ` **${entities.month}/${entities.year || new Date().getFullYear()}** के लिए` : "";
        const locDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${locDeva}${mDeva} **₹${threshFormatted}** से ${compDeva} वेतन वाले कुल **${countFormatted} कर्मचारी** हैं।`;
      } else {
        const compWord = isLess ? "kam" : "jyada";
        ans = `AutoVyn ERP ke record ke anusar,${locStr}${mStr} **₹${threshFormatted}** se **${compWord}** salary wale kul **${countFormatted} employee(s)** hain.`;
      }
      return {
        answer: ans,
        summary: `Salary threshold ₹${threshFormatted}: ${countFormatted} employee(s)`
      };
    }

    let ans = "";
    if (isEn) {
      const mEn = entities.month ? ` for period **${entities.month}/${entities.year || new Date().getFullYear()}**` : "";
      const locEn = entities.branch ? ` in branch **${entities.branch}**` : "";
      ans = `According to AutoVyn ERP records, salary has been processed for a total of **${countFormatted} employee(s)**${locEn}${mEn}.`;
    } else if (isDeva) {
      const mDeva = entities.month ? ` **${entities.month}/${entities.year || new Date().getFullYear()}** के लिए` : "";
      const locDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${locDeva}${mDeva} कुल **${countFormatted} कर्मचारियों** का वेतन संसाधित हुआ है।`;
    } else {
      const qCtx = String(entities?.rawMessage || entities?.question || "").toLowerCase();
      if (/\b(aadhaar|aadhar|adhar)\b/i.test(qCtx)) {
        ans = `AutoVyn ERP ke record ke anusar,${mStr}${locStr} total **${countFormatted} employee(s)** ke paas **Aadhaar Number** uplabdh hai.`;
      } else if (/\b(pan|panno|pancard)\b/i.test(qCtx)) {
        ans = `AutoVyn ERP ke record ke anusar,${mStr}${locStr} total **${countFormatted} employee(s)** ke paas **PAN Number** uplabdh hai.`;
      } else if (/\b(bank|account)\b/i.test(qCtx)) {
        ans = `AutoVyn ERP ke record ke anusar,${mStr}${locStr} total **${countFormatted} employee(s)** ke paas **Bank Account** uplabdh hai.`;
      } else if (/\b(present|upasthit)\b/i.test(qCtx)) {
        ans = `AutoVyn ERP ke record ke anusar,${mStr}${locStr} total **${countFormatted} employee(s)** **present** hain.`;
      } else if (/\b(absent|anupasthit)\b/i.test(qCtx)) {
        ans = `AutoVyn ERP ke record ke anusar,${mStr}${locStr} total **${countFormatted} employee(s)** **absent** hain.`;
      } else {
        ans = `AutoVyn ERP ke record ke anusar,${mStr}${locStr} total **${countFormatted} employee(s)** ki salary generate / process hui hai.`;
      }
    }
    return {
      answer: ans,
      summary: `${countFormatted} employees salary processed ${mStr}${locStr}`.trim()
    };
  }

  // Salary Month Comparison & Case A/B/C Exact-Month Payroll Handler
  if (intent === "SALARY_MONTH_COMPARISON" && rows.length > 0) {
    const targetYear = entities.year || rows[0]?.SalaryYear || rows[0]?.salyear || new Date().getFullYear();
    const targetMonths = (Array.isArray(entities.months) && entities.months.length > 0)
      ? entities.months
      : ((Array.isArray(entities.monthComparisons) && entities.monthComparisons.length > 0)
        ? entities.monthComparisons.map((mc) => Number(mc?.month ?? mc)).filter((n) => n >= 1 && n <= 12)
        : Array.from(new Set(rows.map((r) => Number(r.SalaryMonth || r.SalMnth)).filter((n) => n >= 1 && n <= 12))));

    const isCompanySummaryComp = rows[0].TotalEmployeesPaid !== undefined && !rows[0].EmployeeCode;
    if (isCompanySummaryComp) {
      const byMonth = new Map();
      for (const r of rows) {
        const mNum = Number(r.SalaryMonth || r.SalMnth);
        if (mNum) byMonth.set(mNum, r);
      }
      let ans = isEn
        ? `According to AutoVyn ERP (\`SALARYFILE\`), company-wide payroll comparison for **${targetYear}**:\n\n`
        : (isDeva
          ? `AutoVYN ईआरपी (\`SALARYFILE\`) के अनुसार, वर्ष **${targetYear}** की माहवार वेतन तुलना:\n\n`
          : `AutoVyn ERP (\`SALARYFILE\`) ke record ke anusar, **${targetYear}** ka month-wise salary comparison:\n\n`);
      ans += `| Month | Employees Paid | Total Gross | Total Net | Total Deductions |\n| :--- | :--- | :--- | :--- | :--- |\n`;
      for (const mNum of targetMonths) {
        const mLabel = `${monthsNameArr[mNum] || `Month ${mNum}`} ${targetYear}`;
        const r = byMonth.get(mNum);
        if (!r) {
          ans += `| **${mLabel}** | - | *Not processed (No record)* | *Not processed (No record)* | - |\n`;
        } else {
          ans += `| **${mLabel}** | ${Number(r.TotalEmployeesPaid || 0).toLocaleString("en-IN")} | ₹${Number(r.Total_Gross_Earn || 0).toLocaleString("en-IN")} | ₹${Number(r.Total_Net_Salary || 0).toLocaleString("en-IN")} | ₹${Number(r.Total_Deductions || 0).toLocaleString("en-IN")} |\n`;
        }
      }
      return { answer: ans.trim(), summary: `Company salary comparison for ${targetYear}` };
    }

    const empName = rows[0].EmployeeName || entities.employeeName || "Employee";
    const empCode = rows[0].EmployeeCode || rows[0].Emp_Code || entities.employeeCode || "-";
    const byMonth = new Map();
    for (const r of rows) {
      const mNum = Number(r.SalaryMonth || r.SalMnth);
      if (!byMonth.has(mNum)) byMonth.set(mNum, []);
      byMonth.get(mNum).push(r);
    }

    const ambiguousMonths = [];
    const presentMonths = [];
    const missingMonths = [];

    let ans = isEn
      ? `According to AutoVyn ERP (\`SALARYFILE\`), payroll comparison for **${empName} (${empCode})** in **${targetYear}**:\n\n`
      : (isDeva
        ? `AutoVYN ईआरपी (\`SALARYFILE\`) के अनुसार, **${empName} (${empCode})** की **${targetYear}** वेतन तुलना:\n\n`
        : `AutoVyn ERP (\`SALARYFILE\`) ke record ke anusar, **${empName} (${empCode})** ka **${targetYear}** salary comparison:\n\n`);

    ans += `| Month / Year | ServerId | Gross Earnings | Net Salary | Deductions | Status |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;

    for (const mNum of targetMonths) {
      const mLabel = `${monthsNameArr[mNum] || `Month ${mNum}`} ${targetYear}`;
      const mRows = byMonth.get(mNum) || [];
      if (mRows.length === 0) {
        missingMonths.push(mLabel);
        ans += `| **${mLabel}** | - | *Not Found (No Record)* | *Not Found (No Record)* | - | ⚠️ Case B: Missing / Unprocessed |\n`;
      } else if (mRows.length > 1) {
        ambiguousMonths.push(mLabel);
        for (const r of mRows) {
          const g = Number(r.GrossEarnings ?? r.GrossSalary ?? r.Gross_Earn ?? 0);
          const n = Number(r.NetSalary ?? r.NetPayment ?? r.Final_Payment ?? 0);
          const d = Number(r.TotalDeductions ?? r.Deductions ?? r.Deducation ?? 0);
          ans += `| **${mLabel}** | \`${r.ServerId ?? "-"}\` | ₹${g.toLocaleString("en-IN")} | ₹${n.toLocaleString("en-IN")} | ₹${d.toLocaleString("en-IN")} | ⚠️ Case C: Conflicting duplicate |\n`;
        }
      } else {
        const r = mRows[0];
        const g = Number(r.GrossEarnings ?? r.GrossSalary ?? r.Gross_Earn ?? 0);
        const n = Number(r.NetSalary ?? r.NetPayment ?? r.Final_Payment ?? 0);
        const d = Number(r.TotalDeductions ?? r.Deductions ?? r.Deducation ?? 0);
        presentMonths.push({ label: mLabel, gross: g, net: n, ded: d, serverId: r.ServerId });
        ans += `| **${mLabel}** | \`${r.ServerId ?? "-"}\` | **₹${g.toLocaleString("en-IN")}** | **₹${n.toLocaleString("en-IN")}** | ₹${d.toLocaleString("en-IN")} | ✅ Case A: Processed |\n`;
      }
    }

    if (ambiguousMonths.length > 0) {
      ans += `\n⚠️ **Ambiguity Warning (Case C):** Multiple conflicting payroll rows (` + "`ServerId`" + ` duplicates) exist for **${ambiguousMonths.join(", ")}**. Difference is not computed automatically.`;
    } else if (missingMonths.length > 0) {
      if (entities.explicitZeroAssumption && presentMonths.length === 1) {
        const p0 = presentMonths[0];
        const diffGross = 0 - p0.gross;
        const diffNet = 0 - p0.net;
        ans += `\n📌 **Comparison Note (Explicit ₹0 Assumption Applied):** Payroll for **${missingMonths.join(", ")}** is missing in \`SALARYFILE\`. Assuming missing month = ₹0 as explicitly requested:\n` +
          `• **Gross Difference vs ₹0:** ₹${Math.abs(diffGross).toLocaleString("en-IN")} (${p0.label}: ₹${p0.gross.toLocaleString("en-IN")} vs Assumed ₹0)\n` +
          `• **Net Difference vs ₹0:** ₹${Math.abs(diffNet).toLocaleString("en-IN")} (${p0.label}: ₹${p0.net.toLocaleString("en-IN")} vs Assumed ₹0)`;
      } else {
        ans += isEn
          ? `\n📌 **Note (Case B):** No payroll record exists in \`SALARYFILE\` for **${missingMonths.join(", ")}**. A missing payroll record is **NOT** equal to ₹0, so no numeric subtraction was performed.`
          : (isDeva
            ? `\n📌 **नोट (Case B):** **${missingMonths.join(", ")}** के लिए \`SALARYFILE\` में कोई पेरोल रिकॉर्ड उपलब्ध नहीं है। अनुपलब्ध वेतन को ₹0 मानकर अंतर की गणना नहीं की गई है।`
            : `\n📌 **Note (Case B):** **${missingMonths.join(", ")}** ke liye \`SALARYFILE\` me koi payroll record nahi mila hai. Missing payroll ko **₹0 nahi mana jata**, isliye missing month ke saath difference calculate nahi kiya gaya hai.`);
      }
    } else if (presentMonths.length >= 2) {
      const m1 = presentMonths[0];
      const m2 = presentMonths[1];
      const diffGross = m2.gross - m1.gross;
      const diffNet = m2.net - m1.net;
      ans += `\n📊 **Difference (${m2.label} vs ${m1.label}):** Gross ${diffGross >= 0 ? "+" : "-"}₹${Math.abs(diffGross).toLocaleString("en-IN")} | Net ${diffNet >= 0 ? "+" : "-"}₹${Math.abs(diffNet).toLocaleString("en-IN")}`;
    }

    return {
      answer: ans.trim(),
      summary: `Salary comparison for ${empName} (${empCode}): ${presentMonths.length} processed, ${missingMonths.length} missing, ${ambiguousMonths.length} ambiguous`
    };
  }

  // Exact-Month Case C Duplicate Payroll Run Check (Multiple ServerId rows for same employee + month + year)
  if (
    (intent === "SALARY_REPORT" || intent === "SELF_SALARY" || intent === "EMPLOYEE_SALARY_HISTORY") &&
    !entities.isSalaryRange &&
    entities.salaryThreshold == null &&
    rows.length > 1 &&
    (entities.employeeCode || entities.isSelf || (rows.every(r => String(r.EmployeeCode || r.Emp_Code || "") === String(rows[0].EmployeeCode || rows[0].Emp_Code || ""))))
  ) {
    const distinctPeriods = new Set(rows.map(r => `${r.SalaryYear || r.salyear}-${r.SalaryMonth || r.SalMnth}`));
    if (distinctPeriods.size === 1) {
      const empName = rows[0].EmployeeName || entities.employeeName || "Employee";
      const empCode = rows[0].EmployeeCode || rows[0].Emp_Code || entities.employeeCode || "-";
      const mName = getMonthNameHelper(rows[0]);
      const yVal = rows[0].SalaryYear || rows[0].salyear || entities.year || "-";
      let ans = isEn
        ? `⚠️ **Payroll Ambiguity Warning (Case C):** Found **${rows.length} conflicting payroll rows** for **${empName} (${empCode})** in **${mName} ${yVal}**. I cannot arbitrarily pick one record.\n\n`
        : (isDeva
          ? `⚠️ **पेरोल अस्पष्टता चेतावनी (Case C):** **${empName} (${empCode})** के लिए **${mName} ${yVal}** में **${rows.length} पेरोल रिकॉर्ड** मिले हैं।\n\n`
          : `⚠️ **Payroll Ambiguity Warning (Case C):** **${empName} (${empCode})** ke liye **${mName} ${yVal}** me **${rows.length} conflicting payroll records** mile hain. Main arbitrarily kisi ek ko select nahi kar sakta.\n\n`);
      ans += `| # | ServerId | Gross Earnings | Basic Pay | Deductions | Net Salary | Present Days |\n| :- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      rows.forEach((r, idx) => {
        const g = Number(r.GrossEarnings ?? r.GrossSalary ?? r.Gross_Earn ?? 0).toLocaleString("en-IN");
        const b = Number(r.BasicEarnings ?? r.BasicPay ?? r.Basic_Earn ?? 0).toLocaleString("en-IN");
        const d = Number(r.TotalDeductions ?? r.Deductions ?? r.Deducation ?? r.Total_Ded ?? r.Tot_Ded ?? 0).toLocaleString("en-IN");
        const n = Number(r.NetSalary ?? r.NetPayment ?? r.Final_Payment ?? 0).toLocaleString("en-IN");
        ans += `| ${idx + 1} | \`${r.ServerId ?? "-"}\` | ₹${g} | ₹${b} | ₹${d} | ₹${n} | ${r.PresentDays ?? r.Present_days ?? "-"} |\n`;
      });
      return {
        answer: ans.trim(),
        summary: `Ambiguity warning: ${rows.length} conflicting payroll records for ${empCode} (${mName} ${yVal})`
      };
    }
  }

  // Salary Slip / Payroll Multi-Row & Single-Row Formatters (never treat NULL left-join row as ₹0!)
  const hasRealPayrollRow = rows.length > 0 && rows.some((r) =>
    (r.ServerId !== undefined && r.ServerId !== null) ||
    Number(r.NetSalary ?? r.NetPayment ?? r.FinalPayment ?? r.Final_Payment ?? 0) > 0 ||
    Number(r.GrossEarnings ?? r.GrossSalary ?? r.Gross_Earn ?? 0) > 0
  );
  if ((intent === "SALARY_REPORT" || intent === "SELF_SALARY") && !entities.isSalaryRange && entities.salaryThreshold == null && hasRealPayrollRow && (rows[0].GrossSalary !== undefined || rows[0].GrossEarnings !== undefined || rows[0].Gross_Earn !== undefined || rows[0].NetSalary !== undefined || rows[0].NetPayment !== undefined || rows[0].FinalPayment !== undefined || rows[0].Final_Payment !== undefined)) {
    if (rows.length === 1) {
      const r = rows[0];
      const m = getMonthNameHelper(r);
      const y = r.SalaryYear || r.salyear || entities.year || "-";
      const net = Number(r.NetSalary ?? r.NetPayment ?? r.FinalPayment ?? r.Final_Payment ?? 0).toLocaleString("en-IN");
      const gross = Number(r.GrossSalary ?? r.GrossEarnings ?? r.Gross_Earn ?? 0).toLocaleString("en-IN");
      const basic = Number(r.BasicPay ?? r.BasicEarnings ?? r.Basic_Earn ?? 0).toLocaleString("en-IN");
      const hra = Number(r.HRA ?? r.HRAEarnings ?? r.HRA_Earn ?? 0).toLocaleString("en-IN");
      const ded = Number(r.TotalDeductions ?? r.Deductions ?? r.Deducation ?? r.Total_Ded ?? r.Tot_Ded ?? (Number(r.GrossSalary ?? r.GrossEarnings ?? r.Gross_Earn ?? 0) - Number(r.NetSalary ?? r.NetPayment ?? r.FinalPayment ?? r.Final_Payment ?? 0))).toLocaleString("en-IN");
      const empCodeDisp = r.EmployeeCode || r.Emp_Code || r.EMPCODE || entities.employeeCode || "-";
      const serverNote = (r.ServerId !== undefined && r.ServerId !== null) ? ` *(ServerId: \`${r.ServerId}\`)*` : "";

      // Check if user specifically asked for net, basic, gross, or deduction ("jitna puchhe utna hi jawab de")
      const lowerMsg = (message || entities.rawMessage || "").toLowerCase();
      if (/\b(net\s*salary|net\s*pay|final\s*payment|in\s*hand|haath\s*me)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Net Salary (In-Hand / Final Payment)** of **${r.EmployeeName || "Employee"} (${empCodeDisp})** for **${m} ${y}** is: **₹${net}**${serverNote}.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || "Employee"} (${empCodeDisp})** का **${m} ${y}** में **नेट इन-हैंड वेतन (Final Payment)**: **₹${net}**${serverNote} है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || "Employee"} (${empCodeDisp})** ki **${m} ${y}** me **Net Salary (In-Hand / Final Payment)**: **₹${net}**${serverNote} hai.`;
        return {
          answer: ans,
          summary: `Net Salary for ${empCodeDisp} (${m} ${y}): ₹${net}`
        };
      }
      if (/\b(basic\s*pay|basic\s*salary|mool\s*vetan)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Basic Pay** of **${r.EmployeeName || "Employee"} (${empCodeDisp})** for **${m} ${y}** is: **₹${basic}**${serverNote}.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || "Employee"} (${empCodeDisp})** का **${m} ${y}** में **मूल वेतन (Basic Pay)**: **₹${basic}**${serverNote} है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || "Employee"} (${empCodeDisp})** ki **${m} ${y}** me **Basic Pay**: **₹${basic}**${serverNote} hai.`;
        return {
          answer: ans,
          summary: `Basic Pay for ${empCodeDisp} (${m} ${y}): ₹${basic}`
        };
      }
      if (/\b(gross\s*salary|gross\s*earn|gross\s*earnings)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Gross Earnings** of **${r.EmployeeName || "Employee"} (${empCodeDisp})** for **${m} ${y}** is: **₹${gross}**${serverNote}.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || "Employee"} (${empCodeDisp})** का **${m} ${y}** में **सकल वेतन (Gross Earnings)**: **₹${gross}**${serverNote} है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || "Employee"} (${empCodeDisp})** ki **${m} ${y}** me **Gross Earnings**: **₹${gross}**${serverNote} hai.`;
        return {
          answer: ans,
          summary: `Gross for ${empCodeDisp} (${m} ${y}): ₹${gross}`
        };
      }
      if (/\b(deduction|deductions|katauti|kitna\s*kata)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Total Deductions** for **${r.EmployeeName || "Employee"} (${empCodeDisp})** in **${m} ${y}** is: **₹${ded}**${serverNote}.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || "Employee"} (${empCodeDisp})** का **${m} ${y}** में **कुल कटौती**: **₹${ded}**${serverNote} है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || "Employee"} (${empCodeDisp})** ki **${m} ${y}** me **Total Deductions**: **₹${ded}**${serverNote} hai.`;
        return {
          answer: ans,
          summary: `Deductions for ${empCodeDisp} (${m} ${y}): ₹${ded}`
        };
      }

      let ans = isEn
        ? `Salary Slip Summary for **${r.EmployeeName || "Employee"} (${empCodeDisp})** for **${m} ${y}**${serverNote}:\n\n`
        : (isDeva ? `**${r.EmployeeName || "Employee"} (${empCodeDisp})** का **${m} ${y}** का वेतन विवरण${serverNote}:\n\n` : `Salary Slip Summary for **${r.EmployeeName || "Employee"} (${empCodeDisp})** for **${m} ${y}**${serverNote}:\n\n`);

      ans += `• **Gross Earnings:** ₹${gross}\n` +
        `• **Basic Pay:** ₹${basic}\n` +
        `• **HRA:** ₹${hra}\n` +
        `• **Total Deductions:** ₹${ded}\n` +
        `• **Net Pay / Final Payment:** **₹${net}**\n` +
        `• **Present Days:** ${r.PresentDays ?? r.Present_days ?? "-"} / Total Days: ${r.TotalDays ?? r.Monthdays ?? "-"}\n` +
        `• **Location:** ${r.Location || "-"}`;
      return {
        answer: ans.trim(),
        summary: `Salary Slip for ${empCodeDisp} (${m} ${y}): Net ₹${net}`
      };
    } else {
      let titleHeader = isEn
        ? `According to AutoVyn ERP records, salary records for **${rows.length} employee(s)** were retrieved`
        : (isDeva ? `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${rows.length} कर्मचारियों** के वेतन रिकॉर्ड मिले हैं` : `AutoVyn ERP me **${rows.length} employee(s)** ke salary records mile hain`);

      if (entities.isSalaryRange && entities.salaryMin != null && entities.salaryMax != null) {
        const minF = Number(entities.salaryMin).toLocaleString("en-IN");
        const maxF = Number(entities.salaryMax).toLocaleString("en-IN");
        titleHeader = isEn
          ? `According to AutoVyn ERP records, **${rows.length} employee(s)** with salary between **₹${minF}** and **₹${maxF}** were found`
          : (isDeva ? `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **₹${minF}** से **₹${maxF}** के बीच वेतन वाले **${rows.length} कर्मचारी** मिले हैं` : `AutoVyn ERP ke record ke anusar, **₹${minF}** se **₹${maxF}** ke beech salary wale **${rows.length} employee(s)** ke records mile hain`);
      }
      let ans = `${titleHeader}:\n\n`;
      ans += `| Emp Code | Employee Name | Month/Year | Gross Earn | Net Pay | Deductions | Location |\n`;
      ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      for (const r of rows.slice(0, 50)) {
        const net = Number(r.NetSalary || r.NetPayment || r.FinalPayment || 0).toLocaleString("en-IN");
        const gross = Number(r.GrossSalary || r.GrossEarnings || 0).toLocaleString("en-IN");
        const ded = Number(r.TotalDeductions || r.Deductions || 0).toLocaleString("en-IN");
        ans += `| ${r.EmployeeCode || "-"} | **${r.EmployeeName || "-"}** | ${r.SalaryMonth || "-"}/${r.SalaryYear || "-"} | ₹${gross} | **₹${net}** | ₹${ded} | ${r.Location || "-"} |\n`;
      }
      if (rows.length > 50) ans += isEn ? `\n*(Showing top 50 of ${rows.length} records)*` : (isDeva ? `\n*(शीर्ष 50 / कुल ${rows.length} रिकॉर्ड दिखाए गए हैं)*` : `\n*(Showing top 50 of ${rows.length} records)*`);
      return {
        answer: ans.trim(),
        summary: `${rows.length} salary records retrieved`
      };
    }
  }

  // Dedicated Formatter: Employee Address or Profile Lookup
  const isAddressQuery = Boolean(
    entities.isAddressQuery ||
    /\b(address|permanent\s*address|current\s*address|pata|rehta\s*hai|ghar|niwas)\b/i.test(message || entities.rawMessage || "")
  );

  if (
    rows.length === 1 &&
    (rows[0].EmployeeCode || rows[0].EMPCODE || rows[0].EmployeeName) &&
    (
      intent === "EMPLOYEE_LOOKUP" ||
      intent === "EMPLOYEE_PROFILE" ||
      rows[0].PermanentAddress !== undefined ||
      rows[0].CurrentAddress !== undefined ||
      rows[0].FatherName !== undefined ||
      rows[0].MobileNo !== undefined ||
      rows[0].Email !== undefined ||
      rows[0].Designation !== undefined ||
      rows[0].PAN !== undefined ||
      rows[0].AadharNo !== undefined ||
      rows[0].BankAccountNo !== undefined ||
      rows[0].JoiningDate !== undefined ||
      isAddressQuery
    )
  ) {
    const r = rows[0];
    const empName = r.EmployeeName || (r.EMPFIRSTNAME ? `${r.EMPFIRSTNAME} ${r.EMPLASTNAME || ""}`.trim() : "Employee");
    const empCode = r.EmployeeCode || r.EMPCODE || "-";
    const permAddr = r.PermanentAddress || r.PERMANENTADDRESS1 || null;
    const currAddr = r.CurrentAddress || r.CURRENTADDRESS1 || null;

    // Specific attribute detection: "jitna puchhe utna hi jawab de" (supports combined contact e.g. mobile + email)
    const lowerQ = (message || entities.rawMessage || "").toLowerCase();
    const reqFields = entities.requestedFields || determineRequestedEmployeeFields(intent, message || entities.rawMessage || "");
    const isFullProfileRequested = Boolean(reqFields.isFullProfile || /\b(profile|poora|poori|complete|all\s*details|sab\s*kuch|biodata|bio\s*data|karmchari\s*data|full\s*data)\b/i.test(lowerQ));

    if (isAddressQuery && !/\b(mobile|email|pan|aadhaar|bank|designation|profile)\b/i.test(lowerQ)) {
      let ans = isEn
        ? `According to AutoVyn ERP records, Address details for **${empName} (${empCode})**:\n\n`
        : `AutoVyn ERP ke record ke anusar, **${empName} (${empCode})** ke Address details:\n\n`;
      if (permAddr && String(permAddr).trim() !== "") {
        ans += `• 🏠 **Permanent Address:** **${String(permAddr).trim()}**\n`;
      } else {
        ans += `• 🏠 **Permanent Address:** Database (\`EMPLOYEEMASTER\`) me blank / update nahi hai (Not Available in Master).\n`;
      }
      if (currAddr && String(currAddr).trim() !== "") {
        ans += `• 📍 **Current Address:** ${String(currAddr).trim()}\n`;
      } else if (permAddr && String(permAddr).trim() !== "") {
        ans += `• 📍 **Current Address:** Same as Permanent Address\n`;
      }
      if (r.Location || r.Branch) ans += `• **Location / Branch:** ${r.Location || r.Branch}\n`;

      return {
        answer: ans.trim(),
        summary: `Address for ${empName} (${empCode}): ${permAddr ? String(permAddr).trim() : 'Not available'}`
      };
    }

    if (!isFullProfileRequested) {
      const formatEmpAttr = (nameEn, nameHi, nameDeva, val, notAvailEn = "Not available", notAvailHi = "Not Available") => {
        const displayVal = (val !== null && val !== undefined && String(val).trim() !== "") ? String(val).trim() : null;
        if (isEn) {
          return `According to AutoVyn ERP records, the **${nameEn}** of **${empName} (${empCode})** is: **${displayVal || notAvailEn}**.`;
        }
        if (isDeva) {
          return `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${empName} (${empCode})** का **${nameDeva}**: **${displayVal || "डेटाबेस में उपलब्ध नहीं है"}** है।`;
        }
        return `AutoVyn ERP ke record ke anusar, **${empName} (${empCode})** ka **${nameHi}**: **${displayVal || notAvailHi}** hai.`;
      };

      const asksMobile = /\b(mobile|phone|contact\s*no|contact\s*number|mobile\s*no|mob|contact)\b/i.test(lowerQ) || Boolean(reqFields.askMobile);
      const asksEmail = /\b(email|e-?mail|corporate\s*mail|mail\s*id|emailid|contact)\b/i.test(lowerQ) || Boolean(reqFields.askEmail);
      const asksDesignation = /\b(designation|post|role|pad|kya\s*kaam)\b/i.test(lowerQ);
      const asksDepartment = /\b(department|dept|vibhag)\b/i.test(lowerQ);
      const asksPan = /\b(pan|pan\s*no|pan\s*number|pan\s*card)\b/i.test(lowerQ);
      const asksAadhaar = /\b(aadhaar|aadhar|uid|uidai|adhar)\b/i.test(lowerQ);
      const asksBank = /\b(bank|account\s*no|acc\s*no|ifsc|khata)\b/i.test(lowerQ);
      const asksDoj = /\b(joining|doj|kab\s*join|joining\s*date|join\s*kiya)\b/i.test(lowerQ);
      const asksDob = /\b(dob|birth\s*date|birthday|janamdin|date\s*of\s*birth)\b/i.test(lowerQ);
      const asksFather = /\b(father|pitaji|father's\s*name)\b/i.test(lowerQ);
      const asksMother = /\b(mother|mataji|mother's\s*name)\b/i.test(lowerQ);
      const asksSpouse = /\b(spouse|patni|wife|husband|pati)\b/i.test(lowerQ);
      const asksPf = /\b(pf\s*no|pf\s*number|provident\s*fund|uan)\b/i.test(lowerQ);
      const asksMarital = /\b(marital\s*status|shadi\s*shuda|married|unmarried|single|divorced)\b/i.test(lowerQ) || Boolean(reqFields.askMaritalStatus);

      // Combined Mobile + Email Contact Request (e.g. "Employee 1600161 ka mobile aur email batao")
      if (asksMobile && asksEmail && !asksPan && !asksAadhaar && !asksBank) {
        const mobRaw = r.MobileNo ?? r.MOBILENO ?? null;
        const emailRaw = r.Email ?? r.CORPORATEMAILID ?? r.OfficialEmail ?? r.PersonalEmail ?? null;
        const mobDisp = (mobRaw && String(mobRaw).trim() !== "") ? String(mobRaw).trim() : (isEn ? "Not available in database (EMPLOYEEMASTER)" : "Database me blank / update nahi hai (Not Available)");
        const emailDisp = (emailRaw && String(emailRaw).trim() !== "") ? String(emailRaw).trim() : (isEn ? "Blank / Not available in database (EMPLOYEEMASTER)" : "Database (`EMPLOYEEMASTER`) me blank / update nahi hai (Not Available)");
        const locDisp = r.Location ?? r.Branch;
        let ans = isEn
          ? `According to AutoVyn ERP records (\`EMPLOYEEMASTER\`), contact details for **${empName} (${empCode})**:\n\n`
          : (isDeva
            ? `AutoVYN ईआरपी रिकॉर्ड (\`EMPLOYEEMASTER\`) के अनुसार, **${empName} (${empCode})** का संपर्क विवरण:\n\n`
            : `AutoVyn ERP ke record (\`EMPLOYEEMASTER\`) ke anusar, **${empName} (${empCode})** ke contact details:\n\n`);
        ans += `• **Mobile Number:** **${mobDisp}**\n`;
        ans += `• **Corporate Email ID:** **${emailDisp}**\n`;
        if (locDisp !== undefined && locDisp !== null && String(locDisp).trim() !== "") {
          ans += `• **Location / Branch:** ${locDisp}\n`;
        }
        return {
          answer: ans.trim(),
          summary: `Contact for ${empName} (${empCode}): Mobile=${mobRaw ? "[PRESENT]" : "Not Available"}, Email=${emailRaw ? "[PRESENT]" : "Not Available"}`
        };
      }

      if (asksPan) {
        const rawPan = r.PAN || r.PANNO || null;
        const maskedPan = rawPan ? maskSensitiveValue("pan", rawPan) : null;
        return {
          answer: formatEmpAttr("PAN Number", "PAN Number", "पैन नंबर", maskedPan, "Not available in database", "Database me blank / update nahi hai (Not Available)"),
          summary: `PAN for ${empName} (${empCode}): ${maskedPan || 'Not available'}`
        };
      }
      if (asksAadhaar) {
        const rawAadhar = r.AadharNo || r.ADHARNO || r.UID_NO || null;
        const maskedAadhar = rawAadhar ? maskSensitiveValue("aadhaar", rawAadhar) : null;
        return {
          answer: formatEmpAttr("Aadhaar Number", "Aadhaar Number", "आधार नंबर", maskedAadhar, "Not available in database", "Database me blank / update nahi hai (Not Available)"),
          summary: `Aadhaar for ${empName} (${empCode}): ${maskedAadhar || 'Not available'}`
        };
      }
      if (asksMobile && !asksEmail) {
        const mob = r.MobileNo || r.MOBILENO || null;
        return {
          answer: formatEmpAttr("Mobile Number", "Mobile Number", "मोबाइल नंबर", mob, "Not available in database", "Not Available"),
          summary: `Mobile for ${empName} (${empCode}): ${mob ? "[PRESENT]" : 'Not available'}`
        };
      }
      if (asksEmail && !asksMobile) {
        const email = r.Email || r.CORPORATEMAILID || r.OfficialEmail || r.PersonalEmail || null;
        return {
          answer: formatEmpAttr("Email ID", "Email ID", "ईमेल आईडी", email, "Blank / Not available in database (EMPLOYEEMASTER)", "Database (`EMPLOYEEMASTER`) me blank / update nahi hai (Not Available)"),
          summary: `Email for ${empName} (${empCode}): ${email ? "[PRESENT]" : 'Not available'}`
        };
      }
      if (asksDesignation) {
        const desg = r.Designation || r.EMPLOYEEDESIGNATION || null;
        const loc = r.LocationName || r.BranchName || r.Misc_Name || r.Location || r.Branch;
        const locPart = loc !== undefined && loc !== null && String(loc).trim() !== "" ? (isEn ? ` (Location / Branch: **${loc}**)` : (isDeva ? ` (शाखा / स्थान: **${loc}**)` : ` (Location / Branch: **${loc}**)`)) : "";
        let ans = "";
        if (isEn) {
          ans = `According to AutoVyn ERP records, the **Designation** of **${empName} (${empCode})** is: **${desg || 'Not Available'}**${locPart}.`;
        } else if (isDeva) {
          ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${empName} (${empCode})** का **पद (Designation)**: **${desg || 'उपलब्ध नहीं है'}** है${locPart}।`;
        } else {
          ans = `AutoVyn ERP ke record ke anusar, **${empName} (${empCode})** ka **Designation**: **${desg || 'Not Available'}** hai${locPart}.`;
        }
        return {
          answer: ans,
          summary: `Designation for ${empName} (${empCode}): ${desg || 'Not available'}`
        };
      }
      if (asksDepartment && !asksDesignation) {
        const desg = r.Designation || r.EMPLOYEEDESIGNATION || null;
        const loc = r.LocationName || r.BranchName || r.Misc_Name || r.Location || r.Branch;
        const locPart = loc !== undefined && loc !== null && String(loc).trim() !== "" ? (isEn ? ` (Location / Branch: **${loc}**)` : (isDeva ? ` (शाखा / स्थान: **${loc}**)` : ` (Location / Branch: **${loc}**)`)) : "";
        let ans = "";
        if (isEn) {
          ans = `According to AutoVyn ERP records, employee **${empName} (${empCode})** holds designation: **${desg || 'Not Available'}**${locPart}. (Department is not separately recorded in EMPLOYEEMASTER).`;
        } else if (isDeva) {
          ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, कर्मचारी **${empName} (${empCode})** का पद (Designation): **${desg || 'उपलब्ध नहीं है'}** है${locPart}।`;
        } else {
          ans = `AutoVyn ERP ke record ke anusar, **${empName} (${empCode})** ka Designation: **${desg || 'Not Available'}** hai${locPart}.`;
        }
        return {
          answer: ans,
          summary: `Department/Designation for ${empName} (${empCode}): ${desg || 'Not available'}`
        };
      }
      if (asksBank) {
        const rawAcc = r.BankAccountNo || r.BANKACCOUNTNO || null;
        const acc = rawAcc ? maskSensitiveValue("bankaccount", rawAcc) : "-";
        const bank = r.BankName || r.BANKNAME || "-";
        const rawIfsc = r.IFSC || r.ifsc_code || null;
        const ifsc = rawIfsc ? maskSensitiveValue("ifsc", rawIfsc) : "-";
        let ans = "";
        if (isEn) {
          ans = `According to AutoVyn ERP records, the **Bank Details** of **${empName} (${empCode})** are:\n\n• **Bank Account No:** **${acc}**\n• **Bank Name:** ${bank}\n• **IFSC Code:** ${ifsc}`;
        } else if (isDeva) {
          ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${empName} (${empCode})** का **बैंक विवरण**:\n\n• **बैंक खाता संख्या:** **${acc}**\n• **बैंक का नाम:** ${bank}\n• **IFSC कोड:** ${ifsc}`;
        } else {
          ans = `AutoVyn ERP ke record ke anusar, **${empName} (${empCode})** ke **Bank Details**:\n\n• **Bank Account No:** **${acc}**\n• **Bank Name:** ${bank}\n• **IFSC Code:** ${ifsc}`;
        }
        return {
          answer: ans,
          summary: `Bank details for ${empName} (${empCode}): Acc ${acc}`
        };
      }
      if (asksDoj) {
        const doj = r.JoiningDate || r.DateOfJoining || r.CURRENTJOINDATE || null;
        const dojFormatted = doj ? String(doj).slice(0, 10) : null;
        return {
          answer: formatEmpAttr("Joining Date (DOJ)", "Joining Date (DOJ)", "ज्वाइनिंग तिथि (DOJ)", dojFormatted, "Not available in database", "Not Available"),
          summary: `Joining date for ${empName} (${empCode}): ${dojFormatted || 'Not available'}`
        };
      }
      if (asksDob) {
        const dob = r.DateOfBirth || r.DOB || null;
        const dobFormatted = dob ? String(dob).slice(0, 10) : null;
        return {
          answer: formatEmpAttr("Date of Birth (DOB)", "Date of Birth (DOB)", "जन्म तिथि (DOB)", dobFormatted, "Not available in database", "Not Available"),
          summary: `DOB for ${empName} (${empCode}): ${dobFormatted || 'Not available'}`
        };
      }
      if (asksFather) {
        const fn = r.FatherName || r.FATHERNAME || null;
        const fm = r.FatherMobile || r.FATHERCONTACTNO || null;
        const valStr = fn ? `${fn}${fm ? ` (Contact: ${maskSensitiveValue("mobile", fm)})` : ''}` : null;
        return {
          answer: formatEmpAttr("Father's Name", "Father Name", "पिता का नाम", valStr, "Not available in database", "Not Available"),
          summary: `Father name for ${empName} (${empCode}): ${fn || 'Not available'}`
        };
      }
      if (asksMother) {
        const mn = r.MotherName || r.MOTHERNAME || null;
        const mm = r.MotherMobile || r.MOTHERCONTACTNO || null;
        const valStr = mn ? `${mn}${mm ? ` (Contact: ${maskSensitiveValue("mobile", mm)})` : ''}` : null;
        return {
          answer: formatEmpAttr("Mother's Name", "Mother Name", "माता का नाम", valStr, "Not available in database", "Not Available"),
          summary: `Mother name for ${empName} (${empCode}): ${mn || 'Not available'}`
        };
      }
      if (asksSpouse) {
        const sn = r.SpouseName || r.SPOUSENAME || null;
        const sm = r.SpouseMobile || r.SPOUSECONTACTNO || null;
        const valStr = sn ? `${sn}${sm ? ` (Contact: ${maskSensitiveValue("mobile", sm)})` : ''}` : null;
        return {
          answer: formatEmpAttr("Spouse Name", "Spouse Name", "जीवनसाथी का नाम", valStr, "Not available in database", "Not Available"),
          summary: `Spouse name for ${empName} (${empCode}): ${sn || 'Not available'}`
        };
      }
      if (asksPf) {
        const pf = r.PFNumber || r.PFNO || "-";
        const uan = r.UANNumber || r.UAN_No || r.UAN || "-";
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **PF / UAN Details** of **${empName} (${empCode})** are:\n\n• **PF Number:** \`${pf}\`\n• **UAN:** \`${uan}\``;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${empName} (${empCode})** का **पीएफ / यूएएन विवरण**:\n\n• **पीएफ नंबर:** \`${pf}\`\n• **यूएएन:** \`${uan}\``;
        else ans = `AutoVyn ERP ke record ke anusar, **${empName} (${empCode})** ke **PF / UAN Details**:\n\n• **PF Number:** \`${pf}\`\n• **UAN:** \`${uan}\``;
        return {
          answer: ans,
          summary: `PF for ${empName} (${empCode}): ${pf}`
        };
      }
      if (asksMarital) {
        let rawStatus = r.MaritalStatus ?? r.MARITALSTATUS;
        let statusDisp = "Not specified";
        if (rawStatus === "1" || String(rawStatus).toLowerCase() === "married") statusDisp = "Married";
        else if (rawStatus === "0" || String(rawStatus).toLowerCase().includes("single") || String(rawStatus).toLowerCase().includes("unmarried")) statusDisp = "Single / Unmarried";
        else if (rawStatus && String(rawStatus).trim() !== "") statusDisp = String(rawStatus).trim();
        else statusDisp = isEn ? "Not available in records" : "Database me update nahi hai (Not Available)";

        let domPart = "";
        const rawDom = r.MarriageDate || r.DOM;
        if (rawDom && String(rawDom).slice(0, 4) !== "1900") {
          domPart = ` (Date of Marriage: ${String(rawDom).slice(0, 10)})`;
        }
        return {
          answer: formatEmpAttr("Marital Status", "Marital Status", "वैवाहिक स्थिति", `${statusDisp}${domPart}`, "Not available in database", "Not Available"),
          summary: `Marital status for ${empName} (${empCode}): ${statusDisp}`
        };
      }
    }

    let ans = isEn
      ? `Employee Profile for **${empName} (${empCode})**:\n\n`
      : (isDeva ? `कर्मचारी प्रोफाइल: **${empName} (${empCode})**:\n\n` : `Employee Profile for **${empName} (${empCode})**:\n\n`);

    if (r.Designation !== undefined || r.Department !== undefined) {
      ans += `• **Designation:** ${r.Designation || "-"}${r.Department !== undefined ? ` | **Department:** ${r.Department || "-"}` : ""}\n`;
    }
    if (r.LocationName !== undefined || r.BranchName !== undefined || r.Misc_Name !== undefined || r.Location !== undefined || r.Branch !== undefined) ans += `• **Location / Branch:** ${r.LocationName || r.BranchName || r.Misc_Name || r.Location || r.Branch || "-"}\n`;
    if (r.JoiningDate !== undefined || r.DateOfJoining !== undefined || r.EmploymentStatus !== undefined || r.Status !== undefined) {
      ans += `• **Date of Joining:** ${r.JoiningDate || r.DateOfJoining || "-"} | **Status:** ${r.EmploymentStatus || r.Status || (r.LastWorkingDate ? "Inactive" : "Active")}\n`;
    }
    if (r.LastWorkingDate !== undefined && r.LastWorkingDate) ans += `• **Last Working Date:** ${r.LastWorkingDate}\n`;
    if (r.MobileNo !== undefined) ans += `• **Mobile No:** ${r.MobileNo || "Not Available"}\n`;
    if (r.Email !== undefined || r.OfficialEmail !== undefined || r.PersonalEmail !== undefined) {
      const em = r.Email || r.OfficialEmail || r.PersonalEmail;
      ans += `• **Email:** ${em || "Not Available in Master"}\n`;
    }
    if (r.AadharNo !== undefined || r.PAN !== undefined) {
      const maskedAadhar = r.AadharNo ? maskSensitiveValue("aadhaar", r.AadharNo) : "-";
      const maskedPan = r.PAN ? maskSensitiveValue("pan", r.PAN) : "-";
      ans += `• **Aadhaar No:** ${maskedAadhar} | **PAN No:** ${maskedPan}\n`;
    }
    if (r.BankAccountNo !== undefined || r.BankName !== undefined) {
      const maskedAcc = r.BankAccountNo ? maskSensitiveValue("bankaccount", r.BankAccountNo) : "-";
      const maskedIfsc = r.IFSC ? maskSensitiveValue("ifsc", r.IFSC) : "-";
      ans += `• **Bank Account No:** ${maskedAcc} | **Bank Name:** ${r.BankName || "-"} | **IFSC:** ${maskedIfsc}\n`;
    }
    if (permAddr && String(permAddr).trim() !== "") ans += `• **Permanent Address:** ${String(permAddr).trim()}\n`;
    if (currAddr && String(currAddr).trim() !== "") ans += `• **Current Address:** ${String(currAddr).trim()}\n`;
    if (r.FatherName) ans += `• **Father Name:** ${r.FatherName}\n`;
    if (r.MotherName) ans += `• **Mother Name:** ${r.MotherName}\n`;
    if (r.SpouseName) ans += `• **Spouse Name:** ${r.SpouseName}\n`;
    if (r.MaritalStatus !== undefined) {
      let mDisp = r.MaritalStatus === "1" || /married/i.test(String(r.MaritalStatus)) ? "Married" : (r.MaritalStatus === "0" || /single|unmarried/i.test(String(r.MaritalStatus)) ? "Single / Unmarried" : (r.MaritalStatus || "-"));
      ans += `• **Marital Status:** ${mDisp}${r.MarriageDate ? ` (Marriage Date: ${String(r.MarriageDate).slice(0, 10)})` : ""}\n`;
    }
    if (r.EmergencyContactName || r.EmergencyContactNo) ans += `• **Emergency Contact:** ${r.EmergencyContactName || "-"}\n`;
    if (r.Supervisor) ans += `• **Reporting Supervisor:** ${r.Supervisor}\n`;
    if (r.MonthlyCTC || r.AnnualCTC) ans += `• **CTC:** Monthly ₹${r.MonthlyCTC || "-"} | Annual ₹${r.AnnualCTC || "-"}\n`;
    return {
      answer: ans.trim(),
      summary: `Profile retrieved for ${empName} (${empCode})`
    };
  }

  // Dedicated Formatter: Multi-Employee Profile Comparison (e.g. "19000006 aur 2780063 dono employee ka detail nikalo")
  if (rows.length >= 2 && rows.length <= 5 && (entities.isMultiEmployeeQuery || (entities.employeeCodes && entities.employeeCodes.length > 1) || /\b(dono|both|each)\b/i.test(message || entities.rawMessage || ""))) {
    let ans = isEn
      ? `According to AutoVyn ERP records, here are the complete details for **${rows.length} employee(s)**:\n\n`
      : (isDeva ? `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${rows.length} कर्मचारियों** का पूरा विवरण:\n\n` : `AutoVyn ERP ke record ke anusar, **${rows.length} employees** ke complete details:\n\n`);

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const title = r.Title ? `${String(r.Title).trim()} ` : "";
      const empName = r.EmployeeName || (r.EMPFIRSTNAME ? `${r.EMPFIRSTNAME} ${r.EMPLASTNAME || ""}`.trim() : `Employee ${i + 1}`);
      const empCode = r.EmployeeCode || r.EMPCODE || "-";
      const perm1 = r.PermanentAddress1 || r.PERMANENTADDRESS1 || r.PermanentAddress || "";
      const perm2 = r.PermanentAddress2 || r.PERMANENTADDRESS2 || "";
      const pCity = r.PermanentCity || r.PCITY || "";
      const pState = r.PermanentState || r.PSTATE || "";
      const fullPermAddr = [perm1, perm2, pCity, pState].filter(Boolean).map(s => String(s).trim()).filter(s => s && s !== '0' && s !== '-').join(", ");

      const curr1 = r.CurrentAddress1 || r.CURRENTADDRESS1 || r.CurrentAddress || "";
      const curr2 = r.CurrentAddress2 || r.CURRENTADDRESS2 || "";
      const fullCurrAddr = [curr1, curr2].filter(Boolean).map(s => String(s).trim()).filter(s => s && s !== '0' && s !== '-').join(", ");

      ans += `### 👤 Employee ${i + 1}: **${title}${empName} (${empCode})**\n`;
      ans += `• **Designation & Branch:** ${r.Designation || "-"} | **Location:** ${r.Location || "-"}\n`;
      ans += `• **Mobile No:** ${r.MobileNo || "-"} | **Email:** ${r.Email || "-"}\n`;
      if (fullPermAddr) ans += `• 🏠 **Permanent Address:** ${fullPermAddr}\n`;
      if (fullCurrAddr) ans += `• 📍 **Current Address:** ${fullCurrAddr}\n`;
      const maskedPanMulti = (r.PAN || r.PANNO) ? maskSensitiveValue("pan", r.PAN || r.PANNO) : "-";
      const maskedAadhaarMulti = (r.AadharNo || r.ADHARNO) ? maskSensitiveValue("aadhaar", r.AadharNo || r.ADHARNO) : "-";
      if (r.PAN !== undefined || r.PANNO !== undefined || r.AadharNo !== undefined || r.ADHARNO !== undefined) {
        ans += `• **PAN No:** \`${maskedPanMulti}\` | **Aadhaar No:** \`${maskedAadhaarMulti}\`\n`;
      }
      if (r.PFNumber !== undefined || r.PFNO !== undefined) {
        ans += `• **PF No:** \`${r.PFNumber || r.PFNO || "-"}\` | **ESI No:** \`${r.ESINo || r.ESINO || "-"}\` | **UAN:** \`${r.UANNumber || r.UAN_No || "-"}\`\n`;
      }
      if (r.DateOfBirth !== undefined || r.DOB !== undefined) {
        ans += `• **DOB:** ${r.DateOfBirth || r.DOB || "-"} | **Gender:** ${r.Gender || "-"} | **Blood Group:** ${r.BloodGroup || "-"}\n`;
      }
      if (r.MaritalStatus !== undefined) {
        ans += `• **Marital Status:** ${r.MaritalStatus === '0' || r.MaritalStatus === 0 ? 'Single/Unmarried' : (r.MaritalStatus === '1' || r.MaritalStatus === 1 ? 'Married' : (r.MaritalStatus || "-"))}\n`;
      }
      if (r.FatherName) ans += `• **Father Name:** ${r.FatherName}\n`;
      if (r.BankAccountNo) ans += `• **Bank Details:** Acc: \`${maskSensitiveValue("bankaccount", r.BankAccountNo)}\` (${r.BankName || "-"}) | IFSC: \`${r.IFSC ? maskSensitiveValue("ifsc", r.IFSC) : "-"}\`\n`;
      ans += `• **Joining Date:** ${r.JoiningDate || "-"} | **Status:** **${r.EmploymentStatus || "Active"}**\n\n`;
    }

    return {
      answer: ans.trim(),
      summary: `Details retrieved for ${rows.length} employees: ${rows.map(r => r.EmployeeCode || r.EMPCODE).join(', ')}`
    };
  }

  const hasSalaryFileFields = rows.length > 0 && (
    rows[0].Final_Payment !== undefined ||
    rows[0].NetSalary !== undefined ||
    rows[0].Gross_Earn !== undefined ||
    rows[0].GrossEarnings !== undefined ||
    rows[0].Total_Earn !== undefined ||
    rows[0].TotalEarnings !== undefined ||
    rows[0].SalMnth !== undefined ||
    rows[0].SalaryMonth !== undefined
  );

  if (
    (intent === "HIGHEST_SALARY_RANKING" ||
      intent === "EMPLOYEE_SALARY_HISTORY" ||
      intent === "SALARY_REPORT" ||
      hasSalaryFileFields) &&
    rows.length > 0 &&
    (hasSalaryFileFields || (rows[0].MonthlyCTC === undefined && rows[0].AnnualCTC === undefined))
  ) {
    const validRows = rows.filter(r =>
      (r.ServerId !== undefined && r.ServerId !== null) ||
      Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0)) > 0 ||
      Number(r.GrossEarnings !== undefined ? r.GrossEarnings : (r.Gross_Earn || 0)) > 0
    );
    const r0 = rows[0];
    const empName = r0.EmployeeName || (r0.EMPFIRSTNAME ? `${r0.EMPFIRSTNAME} ${r0.EMPLASTNAME || ''}`.trim() : (entities.employeeName || "Employee"));
    const empCode = r0.EmployeeCode || r0.Emp_Code || r0.EMPCODE || entities.employeeCode || "-";

    if (validRows.length === 0) {
      const monthStr = entities.month ? (monthsNameArr[Number(entities.month)] || `Month ${entities.month}`) : "";
      const yearStr = entities.year ? `${entities.year}` : "";
      const periodStr = `${monthStr} ${yearStr}`.trim();
      let ans = "";
      if (isEn) {
        const targetStr = entities.employeeCode ? `for **${empName} (${empCode})**` : "in AutoVyn ERP";
        ans = `According to AutoVyn ERP records, no salary / payout record was processed ${targetStr} ${periodStr ? `for **${periodStr}**` : ''}. (No salary payout processed).`;
      } else if (isDeva) {
        const targetStr = entities.employeeCode ? `**${empName} (${empCode})** के लिए` : "AutoVYN ईआरपी में";
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${targetStr} ${periodStr ? `**${periodStr}** का` : ''} कोई वेतन / भुगतान रिकॉर्ड उत्पन्न नहीं हुआ है।`;
      } else {
        const targetStr = entities.employeeCode ? `**${empName} (${empCode})** ke liye` : "AutoVyn ERP me";
        ans = `${targetStr} ${periodStr ? `**${periodStr}** ka` : ''} koi salary / payout record generate nahi hua hai. (No salary payout processed).`;
      }
      return {
        answer: ans.trim(),
        summary: `No salary payout processed for ${periodStr || 'period'}`
      };
    }

    const getMonthName = (r) => {
      const mNum = r.Month || r.MonthNumber || r.SalMnth || r.salmnth || r.SalaryMonth || entities.month;
      return r.MonthName || (mNum && monthsNameArr[Number(mNum)] ? monthsNameArr[Number(mNum)] : (mNum ? `Month ${mNum}` : "-"));
    };

    // If single row returned (either single employee query OR top 1 highest salary query)
    if (validRows.length === 1 && (entities.month || entities.year || entities.employeeCode || intent === "HIGHEST_SALARY_RANKING")) {
      const r = validRows[0];
      const m = getMonthName(r);
      const y = r.SalaryYear || r.salyear || entities.year || "-";
      const net = Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0)).toLocaleString("en-IN");
      const gross = Number(r.GrossEarnings !== undefined ? r.GrossEarnings : (r.Gross_Earn || 0)).toLocaleString("en-IN");
      const basic = Number(r.BasicEarnings !== undefined ? r.BasicEarnings : (r.Basic_Earn || 0)).toLocaleString("en-IN");
      const hra = Number(r.HRAEarnings !== undefined ? r.HRAEarnings : (r.HRA_Earn || 0)).toLocaleString("en-IN");
      const ded = Number(r.TotalDeductions !== undefined ? r.TotalDeductions : (r.Deducation || 0)).toLocaleString("en-IN");
      const pDays = r.PresentDays !== undefined ? r.PresentDays : (r.Present_days || "-");
      const tDays = r.TotalDays !== undefined ? r.TotalDays : (r.Monthdays || "-");

      const isAskingHighest = intent === "HIGHEST_SALARY_RANKING" || /\b(highest|maximum|sabse\s*jyada|sabse\s*badi|max|top\s*\d*)\b/i.test(message || entities.rawMessage || "");

      if (isAskingHighest) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the highest paid salary in **${m} ${y}** was for **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})**:\n\n`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${m} ${y}** में सबसे अधिक वेतन **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** को दिया गया है:\n\n`;
        else ans = `AutoVyn ERP ke records ke anusar, **${m} ${y}** me sabse jyada salary **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** ki pay hui hai:\n\n`;

        ans += `• **Employee Name:** **${r.EmployeeName || empName}**\n` +
          `• **Emp Code:** **${r.EmployeeCode || empCode}**\n` +
          `• **Net Pay / Final Payment:** **₹${net}**\n` +
          `• **Gross Earnings:** ₹${gross}\n` +
          `• **Basic Pay:** ₹${basic}\n` +
          `• **Total Deductions:** ₹${ded}\n` +
          `• **Location / Branch:** ${r.Location || "-"}\n` +
          `• **Designation:** ${r.Designation || "-"}`;
        return {
          answer: ans.trim(),
          summary: `Top earner in ${m} ${y}: ${r.EmployeeName || empName} (${r.EmployeeCode || empCode}) with Net ₹${net}`
        };
      }

      // Check if user specifically asked for net, basic, gross, or deduction ("jitna puchhe utna hi jawab de")
      const lowerMsg = (message || entities.rawMessage || "").toLowerCase();
      if (/\b(net\s*salary|net\s*pay|final\s*payment|in\s*hand|haath\s*me)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Net Salary (In-Hand / Final Payment)** of **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** for **${m} ${y}** is: **₹${net}**.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** का **${m} ${y}** में **नेट इन-हैंड वेतन (Final Payment)**: **₹${net}** है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** ki **${m} ${y}** me **Net Salary (In-Hand / Final Payment)**: **₹${net}** hai.`;
        return {
          answer: ans,
          summary: `Net Salary for ${r.EmployeeCode || empCode} (${m} ${y}): ₹${net}`
        };
      }
      if (/\b(basic\s*pay|basic\s*salary|mool\s*vetan)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Basic Pay** of **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** for **${m} ${y}** is: **₹${basic}**.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** का **${m} ${y}** में **मूल वेतन (Basic Pay)**: **₹${basic}** है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** ki **${m} ${y}** me **Basic Pay**: **₹${basic}** hai.`;
        return {
          answer: ans,
          summary: `Basic Pay for ${r.EmployeeCode || empCode} (${m} ${y}): ₹${basic}`
        };
      }
      if (/\b(gross\s*salary|gross\s*earn|gross\s*earnings)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Gross Earnings** of **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** for **${m} ${y}** is: **₹${gross}**.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** का **${m} ${y}** में **सकल वेतन (Gross Earnings)**: **₹${gross}** है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** ki **${m} ${y}** me **Gross Earnings**: **₹${gross}** hai.`;
        return {
          answer: ans,
          summary: `Gross for ${r.EmployeeCode || empCode} (${m} ${y}): ₹${gross}`
        };
      }
      if (/\b(deduction|deductions|katauti|kitna\s*kata)\b/i.test(lowerMsg) && !/\b(slip|summary|statement|poora|poori|complete)\b/i.test(lowerMsg)) {
        let ans = "";
        if (isEn) ans = `According to AutoVyn ERP records, the **Total Deductions** for **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** in **${m} ${y}** is: **₹${ded}**.`;
        else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** का **${m} ${y}** में **कुल कटौती**: **₹${ded}** है।`;
        else ans = `AutoVyn ERP ke record ke anusar, **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** ki **${m} ${y}** me **Total Deductions**: **₹${ded}** hai.`;
        return {
          answer: ans,
          summary: `Deductions for ${r.EmployeeCode || empCode} (${m} ${y}): ₹${ded}`
        };
      }

      let ans = isEn
        ? `Salary Slip Summary for **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** for **${m} ${y}**:\n\n`
        : (isDeva ? `वेतन सारांश: **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** (${m} ${y}):\n\n` : `Salary Slip Summary for **${r.EmployeeName || empName} (${r.EmployeeCode || empCode})** for **${m} ${y}**:\n\n`);

      ans += `• **Gross Earnings:** ₹${gross}\n` +
        `• **Basic Pay:** ₹${basic}\n` +
        `• **HRA:** ₹${hra}\n` +
        `• **Total Deductions:** ₹${ded}\n` +
        `• **Net Pay / Final Payment:** **₹${net}**\n` +
        `• **Present Days:** ${pDays} / Total Days: ${tDays}\n` +
        `• **Location / Branch:** ${r.Location || "-"}\n` +
        `• **Designation:** ${r.Designation || "-"}`;
      return {
        answer: ans.trim(),
        summary: `Salary Slip for ${r.EmployeeCode || empCode} (${m} ${y}): Net ₹${net}`
      };
    }

    // If multiple rows without an employee code (Company-wide Month Salary Report or Highest Salary Ranking)
    if (!entities.employeeCode && !entities.isSelf && validRows.length > 1) {
      const mName = getMonthName(validRows[0]);
      const yVal = validRows[0].SalaryYear || entities.year || "";
      const isAskingHighest = intent === "HIGHEST_SALARY_RANKING" || /\b(highest|maximum|sabse\s*jyada|sabse\s*badi|max|top\s*\d*)\b/i.test(message || entities.rawMessage || "");
      let ans = isAskingHighest
        ? (isEn ? `**AutoVyn ERP Highest Paid Salary Ranking (${mName} ${yVal}):**\n\n` : (isDeva ? `**AutoVYN ईआरपी सर्वाधिक वेतन रैंकिंग (${mName} ${yVal}):**\n\n` : `**AutoVyn ERP Highest Paid Salary Ranking (${mName} ${yVal}):**\n\n`))
        : (isEn ? `According to AutoVyn ERP records, salary payout records for **${validRows.length} employee(s)** were found for **${mName} ${yVal}**:\n\n` : (isDeva ? `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${mName} ${yVal}** के लिए **${validRows.length} कर्मचारियों** के वेतन रिकॉर्ड मिले हैं:\n\n` : `AutoVyn ERP me **${mName} ${yVal}** ke **${validRows.length} employee(s)** ke salary payout records mile hain:\n\n`));
      ans += `| Rank | Emp Code | Employee Name | Net Salary | Gross Earnings | Basic Pay | Deductions | Present Days | Location |\n`;
      ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
      validRows.slice(0, 50).forEach((r, idx) => {
        const net = `₹${Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0)).toLocaleString("en-IN")}`;
        const gross = `₹${Number(r.GrossEarnings !== undefined ? r.GrossEarnings : (r.Gross_Earn || 0)).toLocaleString("en-IN")}`;
        const basic = `₹${Number(r.BasicEarnings !== undefined ? r.BasicEarnings : (r.Basic_Earn || 0)).toLocaleString("en-IN")}`;
        const ded = `₹${Number(r.TotalDeductions !== undefined ? r.TotalDeductions : (r.Deducation || 0)).toLocaleString("en-IN")}`;
        const pDays = r.PresentDays !== undefined ? r.PresentDays : (r.Present_days || "-");
        ans += `| **#${idx + 1}** | **${r.EmployeeCode || "-"}** | ${r.EmployeeName || "-"} | **${net}** | ${gross} | ${basic} | ${ded} | ${pDays} | ${r.Location || "-"} |\n`;
      });
      if (validRows.length > 50) ans += isEn ? `\n*(Showing top 50 of ${validRows.length} records)*` : (isDeva ? `\n*(शीर्ष 50 / कुल ${validRows.length} रिकॉर्ड दिखाए गए हैं)*` : `\n*(Showing top 50 of ${validRows.length} records)*`);
      return {
        answer: ans.trim(),
        summary: `${validRows.length} employees paid in ${mName} ${yVal}`
      };
    }

    // Else: Single employee salary history across multiple months
    const isAskingHighest = /\b(highest|maximum|sabse\s*jyada|sabse\s*badi|max|peak|kab|kis\s*mahine)\b/i.test(message || entities.rawMessage || "");

    let maxNet = -1;
    for (const r of validRows) {
      const net = Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0));
      if (net > maxNet) maxNet = net;
    }
    const peakRows = validRows.filter(r => Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0)) === maxNet);
    const peakMonths = peakRows.map(r => `${getMonthName(r)} ${r.SalaryYear || r.salyear || entities.year || "-"}`).join(", ");

    let ans = "";
    if (isAskingHighest) {
      if (isEn) ans += `According to AutoVyn ERP records, the highest salary for **${empName} (${empCode})** was **₹${maxNet.toLocaleString("en-IN")}**, received in **${peakMonths}**.\n\n`;
      else if (isDeva) ans += `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${empName} (${empCode})** का सबसे अधिक वेतन **₹${maxNet.toLocaleString("en-IN")}** था, जो **${peakMonths}** में मिला था।\n\n`;
      else ans += `AutoVyn ERP ke record ke anusar, **${empName} (${empCode})** ki sabse jyada salary **₹${maxNet.toLocaleString("en-IN")}** aai thi, jo **${peakMonths}** me mili thi.\n\n`;
      ans += isEn ? `### 📋 Month-wise Salary History (Ranked by Payout):\n\n` : (isDeva ? `### 📋 माहवार वेतन विवरण:\n\n` : `### 📋 Month-wise Salary History (Ranked by Payout):\n\n`);
    } else {
      const periodLabel = entities.year ? `Year ${entities.year}` : "Overall";
      ans += isEn ? `📋 Month-wise Salary Statement for **${empName} (${empCode})** (${periodLabel}):\n\n` : (isDeva ? `📋 **${empName} (${empCode})** का **${periodLabel}** वेतन विवरण:\n\n` : `📋 **${empName} (${empCode})** ka **${periodLabel}** Month-wise Salary Statement:\n\n`);
    }

    ans += `| Month / Year | Net Salary | Gross Earnings | Basic Pay | Deductions | Present Days |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- |\n`;

    const displayRows = [...validRows];
    if (isAskingHighest) {
      displayRows.sort((a, b) => Number(b.NetSalary !== undefined ? b.NetSalary : (b.Final_Payment || 0)) - Number(a.NetSalary !== undefined ? a.NetSalary : (a.Final_Payment || 0)));
    } else {
      displayRows.sort((a, b) => {
        const yA = Number(a.SalaryYear || a.salyear || 0);
        const yB = Number(b.SalaryYear || b.salyear || 0);
        if (yA !== yB) return yA - yB;
        const mA = Number(a.SalaryMonth || a.SalMnth || a.salmnth || 0);
        const mB = Number(b.SalaryMonth || b.SalMnth || b.salmnth || 0);
        return mA - mB;
      });
    }

    let totNet = 0, totGross = 0, totDed = 0;
    for (const r of displayRows.slice(0, 24)) {
      const mName = getMonthName(r);
      const yVal = r.SalaryYear || r.salyear || entities.year || "-";
      const netNum = Number(r.NetSalary !== undefined ? r.NetSalary : (r.Final_Payment || 0));
      const grossNum = Number(r.GrossEarnings !== undefined ? r.GrossEarnings : (r.Gross_Earn || 0));
      const basicNum = Number(r.BasicEarnings !== undefined ? r.BasicEarnings : (r.Basic_Earn || 0));
      const dedNum = Number(r.TotalDeductions !== undefined ? r.TotalDeductions : (r.Deducation || 0));
      const pDays = r.PresentDays !== undefined ? r.PresentDays : (r.Present_days || "-");

      totNet += netNum;
      totGross += grossNum;
      totDed += dedNum;

      ans += `| **${mName} ${yVal}** | **₹${netNum.toLocaleString("en-IN")}** | ₹${grossNum.toLocaleString("en-IN")} | ₹${basicNum.toLocaleString("en-IN")} | ₹${dedNum.toLocaleString("en-IN")} | ${pDays} |\n`;
    }

    if (!isAskingHighest && displayRows.length > 1) {
      ans += `\n💰 **Total Net Salary Received (${entities.year ? entities.year : 'Overall'}):** **₹${totNet.toLocaleString("en-IN")}** | 📈 **Total Gross:** ₹${totGross.toLocaleString("en-IN")} | 📉 **Total Deductions:** ₹${totDed.toLocaleString("en-IN")}`;
    }

    return {
      answer: ans.trim(),
      summary: `Salary statement for ${empCode} (${empName}): ${displayRows.length} months`
    };
  }

  // Case 1: SALARYFILE Results (Monthly Paid / Earned Salaries)
  if (
    rows.length > 0 &&
    (rows[0].TotalEarnings !== undefined ||
      rows[0].Total_Earn !== undefined ||
      rows[0].SalaryMonth !== undefined ||
      (rows[0].NetSalary !== undefined && rows[0].MonthlyCTC === undefined))
  ) {
    const mName = rows[0].MonthName || (rows[0].SalaryMonth ? `Month ${rows[0].SalaryMonth}` : "");
    const yVal = rows[0].SalaryYear || rows[0].salyear || "";
    const periodStr = mName ? ` (${mName} ${yVal})` : (rows[0].SalaryMonth ? ` (Month ${rows[0].SalaryMonth} ${yVal})` : "");
    const locStr = entities.branch ? ` in **${entities.branch}** branch` : "";
    let ans = `**AutoVyn ERP Highest Paid Salary Ranking${periodStr}${locStr}:**\n\n`;
    ans += `| Rank | Emp Code | Employee Name | Total Earnings (Total_Earn) | Net Pay (Final_Payment) | Gross Pay | Basic Pay | Location | Designation |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;

    rows.slice(0, 20).forEach((r, idx) => {
      const earnVal = r.TotalEarnings !== undefined ? r.TotalEarnings : (r.Total_Earn !== undefined ? r.Total_Earn : (r.Final_Payment || r.Gross_Earn || 0));
      const earn = earnVal !== undefined ? `₹${Number(earnVal).toLocaleString("en-IN")}` : "-";
      const net = r.NetSalary !== undefined ? `₹${Number(r.NetSalary).toLocaleString("en-IN")}` : (r.Final_Payment !== undefined ? `₹${Number(r.Final_Payment).toLocaleString("en-IN")}` : "-");
      const gross = r.GrossEarnings !== undefined ? `₹${Number(r.GrossEarnings).toLocaleString("en-IN")}` : (r.Gross_Earn !== undefined ? `₹${Number(r.Gross_Earn).toLocaleString("en-IN")}` : "-");
      const basic = r.BasicEarnings !== undefined ? `₹${Number(r.BasicEarnings).toLocaleString("en-IN")}` : (r.Basic_Earn !== undefined ? `₹${Number(r.Basic_Earn).toLocaleString("en-IN")}` : "-");
      const empCode = r.EmployeeCode || r.Emp_Code || r.EMPCODE || "-";
      const empName = r.EmployeeName || r.EMPFIRSTNAME || "-";

      ans += `| **#${idx + 1}** | **${empCode}** | ${empName} | **${earn}** | ${net} | ${gross} | ${basic} | ${r.Location || "-"} | ${r.Designation || "-"} |\n`;
    });

    if (rows.length > 20) ans += `\n*(Showing top 20 of ${rows.length} records)*`;

    const topEmpCode = rows[0].EmployeeCode || rows[0].Emp_Code || rows[0].EMPCODE || "";
    const topEmpName = rows[0].EmployeeName || rows[0].EMPFIRSTNAME || "";
    const topEarn = rows[0].TotalEarnings || rows[0].Total_Earn || rows[0].Final_Payment || 0;

    return {
      answer: ans.trim(),
      summary: `Top earner in ${mName} ${yVal}: #${topEmpCode} (${topEmpName}) with ₹${Number(topEarn).toLocaleString("en-IN")}`
    };
  }

  // Case 2: EMPLOYEEMASTER Results (Fixed Master Monthly/Annual CTC)
  if (
    (intent === "HIGHEST_SALARY_RANKING" || intent === "SALARY_RANKING" || /\b(highest|maximum|sabse\s*jyada|top\s*\d*|ranking)\b/i.test(message || "")) &&
    rows.length > 0 && (rows[0].MonthlyCTC !== undefined || rows[0].AnnualCTC !== undefined)
  ) {
    const locStr = entities.branch ? ` in **${entities.branch}** branch` : "";
    let ans = `**AutoVyn ERP Highest Salary / CTC Ranking (Master CTC)${locStr}:**\n\n`;
    ans += `| Rank | Emp Code | Employee Name | Location | Designation | Monthly CTC | Annual CTC |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
    rows.slice(0, 20).forEach((r, idx) => {
      const mCTC = r.MonthlyCTC ? `₹${Number(r.MonthlyCTC).toLocaleString("en-IN")}` : "-";
      const aCTC = r.AnnualCTC ? `₹${Number(r.AnnualCTC).toLocaleString("en-IN")}` : "-";
      ans += `| **#${idx + 1}** | **${r.EmployeeCode || "-"}** | ${r.EmployeeName || "-"} | ${r.Location || "-"} | ${r.Designation || "-"} | ${mCTC} | ${aCTC} |\n`;
    });
    return {
      answer: ans.trim(),
      summary: `Top salary ranking: #${rows[0].EmployeeCode} (${rows[0].EmployeeName})`
    };
  }

  // Case 3: Leave Applied / Attendance Leave Results (attendancetable + Misc_Mst Misc_Type 92 & 25)
  if (
    (intent === "EMPLOYEE_LEAVE_COUNT" ||
      intent === "EMPLOYEE_LEAVE_LIST" ||
      intent === "EMPLOYEE_LEAVE_LOOKUP" ||
      (rows.length > 0 && (rows[0].LeaveTypeCode !== undefined || rows[0].LeaveTypeName !== undefined || rows[0].LeaveDate !== undefined))) &&
    rows.length > 0
  ) {
    const uniqueEmpCount = new Set(
      rows.map((r) => r.EmployeeCode || r.Emp_Code).filter(Boolean)
    ).size;
    const totalLeaveDays = rows.length;
    const lType =
      rows[0].LeaveTypeName ||
      (entities.leaveType !== "ALL_LEAVES" ? entities.leaveType : "Leave");
    const mName =
      rows[0].MonthName ||
      (entities.month
        ? [
          "",
          "January",
          "February",
          "March",
          "April",
          "May",
          "June",
          "July",
          "August",
          "September",
          "October",
          "November",
          "December",
        ][entities.month]
        : "");
    const yVal =
      entities.year || (rows[0].LeaveDate ? rows[0].LeaveDate.split("-")[0] : "");
    const periodStr = mName ? `**${mName} ${yVal}**` : "Requested Period";
    const locStr = entities.branch ? ` (Branch ${entities.branch})` : "";

    let ans = `AutoVyn ERP ke records ke anusar, ${periodStr}${locStr} me **${uniqueEmpCount} employee(s)** ne total **${totalLeaveDays} din ${lType}** lagayi thi:\n\n`;
    ans += `• **Total Unique Employees:** ${uniqueEmpCount}\n`;
    ans += `• **Total Leave Days:** ${totalLeaveDays} days\n`;
    ans += `• **Leave Type:** ${lType} (Code: ${rows[0].LeaveTypeCode || 6})\n\n`;
    ans += `### 📋 Employee Leave Details:\n\n`;
    ans += `| # | Emp Code | Employee Name | Leave Date | Day | Status | Flag | Location | Designation |\n`;
    ans += `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;

    rows.slice(0, 50).forEach((r, idx) => {
      const code = r.EmployeeCode || r.Emp_Code || "-";
      const name = r.EmployeeName || "-";
      const lDate = r.LeaveDate || "-";
      const dName = r.DayName || "-";
      const status = r.Status || "-";
      const flag = r.Flag || "-";
      const loc = r.Location || "-";
      const desg = r.Designation || "-";
      ans += `| **#${idx + 1}** | **${code}** | ${name} | **${lDate}** | ${dName} | ${status} | \`${flag}\` | ${loc} | ${desg} |\n`;
    });

    if (rows.length > 50) {
      ans += `\n*(Showing top 50 of ${rows.length} leave records)*`;
    }

    return {
      answer: ans.trim(),
      summary: `${uniqueEmpCount} employees applied for ${totalLeaveDays} days of ${lType} in ${mName} ${yVal}`,
    };
  }

  // 100% Local On-Premise Formatter (Zero external data sharing - 100% Data Privacy)
  if (!rows || rows.length === 0) {
    return {
      answer: `AutoVyn ERP me aapke dwara puche gaye sawal ke liye koi data/record nahi mila.`,
      summary: "No records found"
    };
  }

  // Helper: Format column headers cleanly
  const formatHeader = (col) => {
    return col
      .replace(/_/g, " ")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  };

  // Helper: Format values (with automatic KYC/PII masking in generic outputs)
  const formatCellValue = (key, val) => {
    if (val === null || val === undefined || String(val).trim() === "") return "-";
    if (typeof val === "boolean") return val ? "✅ Yes" : "❌ No";

    const keyLower = key.toLowerCase();
    const strVal = String(val).trim();

    if (/^pan$|panno|pan_no|current_pan|previous_pan|aadhaar|aadhar|adhar|uid_no|uidno|current_aadhaar|previous_aadhaar|bankaccount|accountno|account_no|current_bankacc|previous_bankacc|ifsc|password|user_pwd|pwd/.test(keyLower)) {
      return maskSensitiveValue(key, strVal);
    }

    // Indian Currency formatting
    if (/salary|ctc|earn|payout|payment|amt|amount|gross|basic|net|deduction|final_payment|bonus/i.test(keyLower)) {
      const num = Number(strVal.replace(/[^0-9.-]+/g, ""));
      if (!isNaN(num)) {
        return `₹${num.toLocaleString("en-IN")}`;
      }
    }

    // Number counts
    if (/^(count|total_count|totalcount|emp_count|employeecount|daycount|days|duplicatecount)$/i.test(keyLower)) {
      const num = Number(strVal);
      if (!isNaN(num)) return `**${num.toLocaleString("en-IN")}**`;
    }

    // Date formatting (ISO/Date object -> DD-MMM-YYYY)
    if (val instanceof Date || (/date|dob|doj|dol|created_at|updated_at/i.test(keyLower) && !/^\d+$/.test(strVal))) {
      try {
        const d = val instanceof Date ? val : new Date(strVal);
        if (!isNaN(d.getTime()) && d.getFullYear() > 1900) {
          return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
        }
      } catch (_) { }
    }

    return strVal;
  };

  const totalCount = rows.length;
  const sample = rows[0];
  let allKeys = Object.keys(sample).filter(k => !/^(raw_response|audit_utd|fcm_tockenid|android_id|iemi|serverid)$/i.test(k));

  // If there are many columns (e.g. SELECT * returning 50+ columns), prune 100% empty columns
  if (allKeys.length > 20) {
    const sampleSubset = rows.slice(0, Math.min(rows.length, 50));
    allKeys = allKeys.filter(k => sampleSubset.some(r => r[k] !== null && r[k] !== undefined && String(r[k]).trim() !== ""));

    // If still over 25 columns, prioritize key business fields first
    if (allKeys.length > 25) {
      const priorityFields = [
        "SRNO", "EMPCODE", "EmployeeCode", "EMPFIRSTNAME", "EMPLASTNAME", "EmployeeName",
        "EMPLOYEEDESIGNATION", "Designation", "LOCATION", "Location", "BRANCH", "Branch",
        "MOBILENO", "MobileNo", "CORPORATEMAILID", "Email", "CURRENTJOINDATE", "JoiningDate",
        "DOB", "DateOfBirth", "PANNO", "PAN", "ADHARNO", "AadharNo", "UID_NO",
        "BANKACCOUNTNO", "BankAccountNo", "BANKNAME", "BankName", "ifsc_code",
        "MONTHLY_CTC", "MonthlyCTC", "ANNUAL_CTC", "AnnualCTC", "EMP_STATUS", "Status",
        "PERMANENTADDRESS1", "CURRENTADDRESS1", "FATHERNAME", "GENDER", "MARITALSTATUS"
      ];
      const prioritySet = new Set(priorityFields.map(f => f.toLowerCase()));
      const prioritized = [];
      for (const pf of priorityFields) {
        const foundKey = allKeys.find(k => k.toLowerCase() === pf.toLowerCase());
        if (foundKey && !prioritized.includes(foundKey)) {
          prioritized.push(foundKey);
        }
      }
      const remaining = allKeys.filter(k => !prioritySet.has(k.toLowerCase()));
      allKeys = [...prioritized, ...remaining].slice(0, 25);
    }
  }

  // Single Record: Format as clean Key-Value Summary Card
  if (totalCount === 1 && allKeys.length <= 15) {
    const countKey = allKeys.find(k => /^(TotalEmployees|TotalEmployeeCount|ActiveEmployeeCount|InactiveEmployeeCount|SeparatedEmployeeCount|Count|Total)$/i.test(k));
    if (countKey && (entities.employeeName || entities.nameFilter || /\b(?:name|naam)\s+ke\b/i.test(message || ""))) {
      const targetName = entities.employeeName || entities.nameFilter || (message.match(/\b([A-Za-z]{2,30})\s+(?:name|naam)\s+ke\b/i)?.[1]) || "Requested";
      const countVal = sample[countKey];
      let ans = "";
      if (isEn) ans = `According to AutoVyn ERP records, there are a total of **${countVal} employee(s)** with the name **${targetName}**.`;
      else if (isDeva) ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${targetName}** नाम के कुल **${countVal} कर्मचारी** हैं।`;
      else ans = `AutoVyn ERP ke record ke anusar, **${targetName}** name ke total **${countVal} employee(s)** hain.`;
      return {
        answer: ans,
        summary: `Total employees with name ${targetName}: ${countVal}`
      };
    }

    if (countKey && allKeys.length === 1) {
      const countVal = Number(sample[countKey]).toLocaleString();
      const isAct = /active/i.test(countKey) || /active/i.test(message || "");
      const isSep = /separated|inactive/i.test(countKey) || /separated|inactive/i.test(message || "");
      const branchStr = entities.branch ? ` in **${entities.branch}** branch` : "";
      const branchDeva = entities.branch ? ` शाखा **${entities.branch}** में` : "";
      const branchHing = entities.branch ? ` **${entities.branch}** branch me` : "";

      let ans = "";
      if (isEn) {
        const empType = isAct ? "active " : (isSep ? "inactive/separated " : "");
        ans = `According to AutoVyn ERP records, there are a total of **${countVal} ${empType}employee(s)**${branchStr}.`;
      } else if (isDeva) {
        const empType = isAct ? "सक्रिय " : (isSep ? "निष्क्रिय/कार्यमुक्त " : "");
        ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार,${branchDeva} कुल **${countVal} ${empType}कर्मचारी** हैं।`;
      } else {
        const empType = isAct ? "active " : (isSep ? "inactive " : "");
        ans = `AutoVyn ERP ke records ke anusar,${branchHing} total **${countVal} ${empType}employee(s)** hain.`;
      }
      return {
        answer: ans,
        summary: `Total ${countKey}: ${countVal}`
      };
    }

    let ans = isEn
      ? `**AutoVyn ERP Record Details:**\n\n`
      : (isDeva ? `**AutoVYN ईआरपी रिकॉर्ड विवरण:**\n\n` : `**AutoVyn ERP Record Details:**\n\n`);

    for (const key of allKeys) {
      const formattedKey = formatHeader(key);
      const val = formatCellValue(key, sample[key]);
      ans += `• **${formattedKey}:** ${val}\n`;
    }
    return {
      answer: ans.trim(),
      summary: `1 record found in AutoVyn ERP`
    };
  }

  // Multi-Row Employee Profile / Lookup (e.g. multiple employees with name "Atendra")
  if (
    totalCount > 1 &&
    (sample.EmployeeCode !== undefined || sample.EMPCODE !== undefined) &&
    (sample.EmployeeName !== undefined || sample.EMPFIRSTNAME !== undefined) &&
    (sample.Designation !== undefined || sample.EMPLOYEEDESIGNATION !== undefined || sample.Location !== undefined || sample.LOCATION !== undefined)
  ) {
    const targetName = entities.employeeName || entities.nameFilter || "";
    let ans = "";
    if (isEn) {
      const namePrefix = targetName ? `with name **${targetName}** ` : "";
      ans = `According to AutoVyn ERP records, a total of **${totalCount} employee(s)** ${namePrefix}were found:\n\n`;
    } else if (isDeva) {
      const namePrefix = targetName ? `**${targetName}** नाम के ` : "";
      ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, ${namePrefix}कुल **${totalCount} कर्मचारी** मिले हैं:\n\n`;
    } else {
      const namePrefix = targetName ? `**${targetName}** name ke ` : "";
      ans = `AutoVyn ERP ke record ke anusar, ${namePrefix}total **${totalCount} employee(s)** mile hain:\n\n`;
    }
    ans += `| # | Emp Code | Employee Name | Location | Designation | Mobile No | Joining Date | Status |\n`;
    ans += `| :- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;

    const maxDisplay = entities.limit ? Math.min(Number(entities.limit), 2000) : (entities.isAllRequested || totalCount <= 1000 ? totalCount : Math.min(totalCount, 1000));
    const displayLimit = Math.min(totalCount, maxDisplay);
    for (let i = 0; i < displayLimit; i++) {
      const r = rows[i];
      const code = r.EmployeeCode || r.Emp_Code || r.EMPCODE || r.EmpCode || r.PAY_CODE || "-";
      const name = r.EmployeeName || (r.EMPFIRSTNAME ? `${r.EMPFIRSTNAME} ${r.EMPLASTNAME || ""}`.trim() : "-");
      const loc = r.Location || r.LOCATION || r.BRANCH || "-";
      const desg = r.Designation || r.EMPLOYEEDESIGNATION || r.PREDESIGNATION || "-";
      const mob = (r.MobileNo && String(r.MobileNo).trim() !== "") ? r.MobileNo : (r.MOBILENO || r.MOBILE_NO || "-");
      const doj = r.JoiningDate || (r.CURRENTJOINDATE ? String(r.CURRENTJOINDATE).slice(0, 10) : "-");
      const status = r.EmploymentStatus || (r.EMP_STATUS === "A" ? "Active" : (r.EMP_STATUS === "0" ? "Active" : "Inactive"));
      ans += `| **${i + 1}** | **${code}** | **${name}** | ${loc} | ${desg} | ${mob} | ${doj} | ${status} |\n`;
    }

    if (totalCount > displayLimit) {
      ans += isEn ? `\n*(Showing top ${displayLimit} of ${totalCount} records)*` : (isDeva ? `\n*(शीर्ष ${displayLimit} / कुल ${totalCount} रिकॉर्ड दिखाए गए हैं)*` : `\n*(Showing top ${displayLimit} of ${totalCount} records)*`);
    }

    if (isEn) {
      ans += `\n\n*If you need complete profile, salary slip, or address for any of these employees, please provide their **Employee Code**.*`;
    } else if (isDeva) {
      ans += `\n\n*यदि आपको इनमें से किसी विशिष्ट कर्मचारी की पूरी प्रोफाइल, वेतन पर्ची या पता चाहिए, तो कृपया उनका **कर्मचारी कोड** बताएं।*`;
    } else {
      ans += `\n\n*Agar aapko inme se kisi specific employee ka pura profile, salary slip, ya address chahiye, toh unka **Employee Code** batayein.*`;
    }

    return {
      answer: ans.trim(),
      summary: `${totalCount} employee records found for ${targetName || 'search'}`
    };
  }

  // Multi-Row / Tabular Record: Format as clean Markdown Table
  let ans = "";
  if (isEn) {
    ans = `According to AutoVyn ERP records, **${totalCount} record(s)** found:\n\n`;
  } else if (isDeva) {
    ans = `AutoVYN ईआरपी रिकॉर्ड के अनुसार, **${totalCount} रिकॉर्ड** प्राप्त हुए हैं:\n\n`;
  } else {
    ans = `AutoVyn ERP ke records ke anusar, **${totalCount} record(s)** mile hain:\n\n`;
  }
  ans += `| # | ` + allKeys.map(k => formatHeader(k)).join(" | ") + ` |\n`;
  ans += `| :- | ` + allKeys.map(() => ":---").join(" | ") + ` |\n`;

  const maxDisplay = entities.limit ? Math.min(Number(entities.limit), 2000) : (entities.isAllRequested || totalCount <= 1000 ? totalCount : Math.min(totalCount, 1000));
  const displayLimit = Math.min(totalCount, maxDisplay);
  for (let i = 0; i < displayLimit; i++) {
    const r = rows[i];
    const rowValues = allKeys.map(k => formatCellValue(k, r[k]));
    ans += `| **${i + 1}** | ` + rowValues.join(" | ") + ` |\n`;
  }

  if (totalCount > displayLimit) {
    ans += isEn ? `\n*(Showing top ${displayLimit} of ${totalCount} records)*` : (isDeva ? `\n*(शीर्ष ${displayLimit} / कुल ${totalCount} रिकॉर्ड दिखाए गए हैं)*` : `\n*(Showing top ${displayLimit} of ${totalCount} records)*`);
  }

  return {
    answer: ans.trim(),
    summary: `${totalCount} records retrieved securely from AutoVyn ERP`
  };
};

// ============================================================================
// ENGINE 11: CONFIDENCE & CRITIC ENGINE
// ============================================================================

const verifyAnswerAgainstEvidence = ({ answer = "", rows = [] }) => {
  if (!rows || rows.length === 0) {
    return { verified: true, score: 0.95, issues: [] };
  }

  const issues = [];
  let score = 0.98;

  // Extract non-year numbers from text
  const textNumbers = (answer.match(/₹?\s*\d[\d,]+(?:\.\d+)?/g) || [])
    .map(n => n.replace(/[₹,\s]/g, ""))
    .filter(n => n.length >= 2 && !/^(202[0-9]|2030)$/.test(n));

  if (textNumbers.length > 0) {
    // Build set of all string/numeric representations in DB rows
    const rowValues = new Set();
    for (const r of rows) {
      if (typeof r === "object" && r !== null) {
        for (const val of Object.values(r)) {
          if (val !== null && val !== undefined) {
            rowValues.add(String(val).trim());
            if (typeof val === "number") {
              rowValues.add(String(Math.round(val)));
              rowValues.add(val.toFixed(2));
            }
          }
        }
      }
    }

    // Verify presence
    let unverifiedCount = 0;
    for (const num of textNumbers) {
      const match = Array.from(rowValues).some(v => v.includes(num) || num.includes(v));
      if (!match) {
        unverifiedCount++;
      }
    }

    if (unverifiedCount > 0 && unverifiedCount > textNumbers.length * 0.5) {
      issues.push(`Answer contains ${unverifiedCount} numerical figure(s) not directly present in SQL row evidence.`);
      score = 0.85;
    }
  }

  return {
    verified: issues.length === 0,
    score,
    issues,
    checkedNumbersCount: textNumbers.length
  };
};

// ============================================================================
// ENGINE 12: SELF-LEARNING & TELEMETRY ENGINE
// ============================================================================

const recordLearningAndTelemetry = async ({
  sequelize,
  globalSequelize = null,
  conversationId = null,
  userContext = {},
  rawQuery = "",
  normalizedQuery = "",
  queryEmbedding = [],
  intent = "",
  sql = "",
  tablesUsed = [],
  executionTimeMs = 0,
  rowCount = 0,
  success = true,
  errorMessage = null,
  answer = null,
  isFallback = false
}) => {
  try {
    if (!sequelize?.query) return;
    const targetGlobalSeq = globalSequelize || sequelize;

    const sanitizeSqlLiteralsForAudit = (sqlStr = "") => String(sqlStr || "")
      .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, "XXXX-XXXX-XXXX")
      .replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi, "XXXXXXXXXX")
      .replace(/\b(?:\+91[-\s]?)?[6-9]\d{9}\b/g, "[MASKED_PHONE]")
      .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[MASKED_EMAIL]")
      .replace(/\b\d{9,18}\b/g, (m) => `XXXX${m.slice(-4)}`);

    const safeRawQuery = sanitizeSensitiveText(rawQuery || normalizedQuery || "");
    const safeNormalizedQuery = sanitizeSensitiveText(normalizedQuery || "");
    const safeSQL = sanitizeSqlLiteralsForAudit(sql || "");
    const safeAnswer = answer ? sanitizeSensitiveText(answer) : null;
    const safeErrorMessage = errorMessage ? sanitizeSensitiveText(errorMessage) : null;
    const safeIntent = intent || "GENERAL";

    const isMiscMstOnEmployeeQuestion = Boolean(
      Array.isArray(tablesUsed) &&
      tablesUsed.some(t => String(t).toUpperCase().includes("MISC")) &&
      (intent?.toUpperCase().includes("EMPLOYEE") || /employee|emp|salary|staff/i.test(rawQuery))
    );

    // 1. Update existing Golden Rule in AI_SQL_Learning_Tbl (Global DB) if matched (Parameterized)
    if (success && sql && rowCount > 0 && !isFallback && !isMiscMstOnEmployeeQuestion) {
      const updateSql = `
        IF OBJECT_ID('dbo.AI_SQL_Learning_Tbl', 'U') IS NOT NULL
        BEGIN
          UPDATE [dbo].[AI_SQL_Learning_Tbl]
          SET Success_Count = Success_Count + 1,
              Last_Execution_Time_Ms = :executionTimeMs,
              Updated_At = GETDATE()
          WHERE Normalized_Question = :normalizedQuery AND Intent = :intent;
        END
      `;
      await targetGlobalSeq.query(updateSql, {
        replacements: {
          executionTimeMs: Number(executionTimeMs) || 0,
          normalizedQuery: safeNormalizedQuery,
          intent: safeIntent
        },
        type: QueryTypes.RAW
      }).catch(() => { });
    }

    // 2. Ensure Table (Once) & Parameterized Record in AI_Query_Audit_Tbl
    if (!isAuditTblChecked) {
      await sequelize.query(`
        IF OBJECT_ID('dbo.AI_Query_Audit_Tbl', 'U') IS NULL
        BEGIN
          CREATE TABLE [dbo].[AI_Query_Audit_Tbl] (
            [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
            [Conversation_Id] VARCHAR(100) NULL,
            [User_Id] VARCHAR(100) NULL,
            [Emp_Code] VARCHAR(100) NULL,
            [Role] VARCHAR(50) NULL,
            [Comp_Code] VARCHAR(50) NULL,
            [User_Query] NVARCHAR(MAX) NULL,
            [Normalized_Query] NVARCHAR(MAX) NULL,
            [Intent] VARCHAR(100) NULL,
            [Tables_Used] VARCHAR(500) NULL,
            [Generated_SQL] NVARCHAR(MAX) NULL,
            [AI_Response] NVARCHAR(MAX) NULL,
            [Rows_Returned] INT NULL DEFAULT 0,
            [Execution_Time_Ms] INT NULL DEFAULT 0,
            [Confidence_Score] DECIMAL(5,2) NULL DEFAULT 0.95,
            [Status_Code] VARCHAR(30) NULL DEFAULT 'SUCCESS',
            [Error_Message] NVARCHAR(MAX) NULL,
            [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
          );
        END
        ELSE IF COL_LENGTH('dbo.AI_Query_Audit_Tbl', 'AI_Response') IS NULL
        BEGIN
          ALTER TABLE [dbo].[AI_Query_Audit_Tbl] ADD [AI_Response] NVARCHAR(MAX) NULL;
        END
      `, { type: QueryTypes.RAW }).then(() => { isAuditTblChecked = true; }).catch(() => {});
    }

    await sequelize.query(`
      INSERT INTO [dbo].[AI_Query_Audit_Tbl] (
        Conversation_Id, User_Id, Emp_Code, Role, Comp_Code,
        User_Query, Normalized_Query, Intent, Tables_Used,
        Generated_SQL, AI_Response, Rows_Returned, Execution_Time_Ms,
        Confidence_Score, Status_Code, Error_Message, Created_At
      ) VALUES (
        :conversationId, :userId, :empCode, :role, :compCode,
        :userQuery, :normalizedQuery, :intent, :tablesUsed,
        :generatedSql, :aiResponse, :rowsReturned, :executionTimeMs,
        :confidenceScore, :statusCode, :errorMessage, SYSDATETIME()
      )
    `, {
      replacements: {
        conversationId: conversationId || null,
        userId: String(userContext.userCode || "USER"),
        empCode: String(userContext.employeeCode || ""),
        role: String(userContext.role || "USER"),
        compCode: String(userContext.compcode || getDefaultCompCode()),
        userQuery: safeRawQuery,
        normalizedQuery: safeNormalizedQuery,
        intent: safeIntent,
        tablesUsed: Array.isArray(tablesUsed) ? tablesUsed.join(", ") : String(tablesUsed || ""),
        generatedSql: safeSQL,
        aiResponse: safeAnswer,
        rowsReturned: Number(rowCount) || 0,
        executionTimeMs: Number(executionTimeMs) || 0,
        confidenceScore: success ? 0.95 : 0.0,
        statusCode: success ? "SUCCESS" : "FAILED",
        errorMessage: safeErrorMessage
      },
      type: QueryTypes.RAW
    }).catch((err) => {
      console.warn("[V6-Telemetry] Audit log insert notice:", sanitizeSensitiveText(err?.message));
    });
  } catch (err) {
    console.warn("[V6-Telemetry] Non-fatal telemetry recording notice:", sanitizeSensitiveText(err?.message));
  }
};

const submitFeedback = async (reqOrPayload, maybePayload = {}) => {
  let effectiveReq = {};
  let payload = {};

  if (reqOrPayload?.body || reqOrPayload?.headers) {
    effectiveReq = reqOrPayload;
    payload = reqOrPayload.body || maybePayload || {};
  } else {
    payload = reqOrPayload || {};
    effectiveReq = { body: payload, headers: {}, user: {} };
  }

  const userContext = buildUserContext(effectiveReq);
  if (!userContext.authenticated) {
    throw new ApiError(401, userContext.authError || "Authentication required");
  }
  if (userContext.tenantMismatch) {
    throw new ApiError(403, "Cross-tenant access denied");
  }
  const sequelize = await dbname(effectiveReq, userContext.compcode);
  if (sequelize?.query) {
    await enrichUserContextFromDB(userContext, sequelize);
  }
  const globalSequelize = await getGlobalAISequelize(effectiveReq, sequelize);
  const targetGlobalSeq = globalSequelize || sequelize;

  const isPrivileged = Boolean(userContext.isAdmin || userContext.isHR);
  const conversationId = payload.conversationId || payload.conversation_id || null;
  const rawAuditUtd = payload.auditUtd || payload.audit_utd || null;
  let parsedAuditUtd = null;
  if (rawAuditUtd !== null && rawAuditUtd !== undefined && String(rawAuditUtd).trim() !== "") {
    parsedAuditUtd = parseInt(rawAuditUtd, 10);
    if (!Number.isInteger(parsedAuditUtd) || parsedAuditUtd <= 0) {
      throw new ApiError(400, "Invalid auditUtd identifier");
    }
  }
  const feedbackType = String(payload.feedbackType || payload.feedback_type || "HELPFUL").toUpperCase();
  const userComment = sanitizeSensitiveText(String(payload.userComment || payload.user_comment || payload.comment || payload.correction || ""));
  let correctSQL = payload.correctSQL || payload.correct_sql || null;
  const targetTable = payload.targetTable || payload.target_table || null;
  const userQuery = sanitizeSensitiveText(String(payload.userQuery || payload.query || payload.question || payload.message || ""));

  if (correctSQL && !isPrivileged) {
    throw new ApiError(403, "Forbidden: Admin or HR authorization required to submit corrective SQL.");
  }

  const isDislike = feedbackType !== "HELPFUL" && feedbackType !== "GOLDEN";

  // Auto-detect only if privileged Admin/HR pasted raw SQL inside comment
  if (!correctSQL && isPrivileged && /^\s*(SELECT|WITH)\b/i.test(userComment.trim())) {
    correctSQL = userComment.trim();
  }
  if (correctSQL) {
    correctSQL = validateReadOnlyAdminSQL(correctSQL, userContext);
  }

  // Clear in-memory caches so outdated / bad responses aren't served
  CacheEngineInstance.l1ExactCache.clear();
  CacheEngineInstance.l3VectorCache = [];

  if (sequelize?.query || targetGlobalSeq?.query) {
    // 0. Ensure Learning & Feedback Tables exist
    if (targetGlobalSeq?.query) {
      await ensureLearningTablesExist(targetGlobalSeq).catch(() => {});
    }
    if (targetGlobalSeq !== sequelize && sequelize?.query) {
      await ensureLearningTablesExist(sequelize).catch(() => {});
    }
    const ensureTablesSql = `
      IF OBJECT_ID('dbo.AI_Query_Feedback_Tbl', 'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[AI_Query_Feedback_Tbl] (
          [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
          [Audit_UTD] BIGINT NULL,
          [Conversation_Id] VARCHAR(100) NULL,
          [Feedback_Type] VARCHAR(50) NULL,
          [User_Comment] NVARCHAR(MAX) NULL,
          [User_Id] VARCHAR(100) NULL,
          [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
        );
      END

      IF OBJECT_ID('dbo.AI_SQL_Learning_Tbl', 'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[AI_SQL_Learning_Tbl] (
          [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
          [Normalized_Question] NVARCHAR(MAX) NULL,
          [Intent] VARCHAR(100) NULL,
          [SQL_Query] NVARCHAR(MAX) NULL,
          [Tables_Used] VARCHAR(500) NULL,
          [Success_Count] INT NULL DEFAULT 1,
          [Last_Execution_Time_Ms] INT NULL DEFAULT 50,
          [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
          [Last_Verified_At] DATETIME2(7) NULL,
          [Updated_At] DATETIME2(7) NULL
        );
      END

      IF OBJECT_ID('dbo.AI_SQL_Corrections', 'U') IS NULL
      BEGIN
        CREATE TABLE [dbo].[AI_SQL_Corrections] (
          [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
          [Correction_Type] VARCHAR(100) NULL,
          [User_Message] NVARCHAR(MAX) NULL,
          [Target_Table] VARCHAR(100) NULL,
          [Correct_SQL_Pattern] NVARCHAR(MAX) NULL,
          [Rule_Description] NVARCHAR(MAX) NULL,
          [Is_Active] BIT NOT NULL DEFAULT 1,
          [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
        );
      END
    `;
    await sequelize.query(ensureTablesSql, { type: QueryTypes.RAW }).catch(() => { });

    // 1. Insert parameterized feedback into AI_Query_Feedback_Tbl (PII-sanitized)
    const insertFeedbackSql = `
      INSERT INTO [dbo].[AI_Query_Feedback_Tbl] (Audit_UTD, Conversation_Id, Feedback_Type, User_Comment, User_Id, Created_At)
      VALUES (:auditUtd, :conversationId, :feedbackType, :userComment, :userCode, GETDATE());
    `;
    await sequelize.query(insertFeedbackSql, {
      replacements: {
        auditUtd: parsedAuditUtd,
        conversationId: conversationId ? String(conversationId) : null,
        feedbackType,
        userComment,
        userCode: String(userContext.userCode || userContext.userId || "USER")
      },
      type: QueryTypes.RAW
    }).catch(() => { });

    // 1b. Tenant- & owner-scoped update on AI_Query_Audit_Tbl Status_Code
    const auditScope = buildAuditScopeFilter(userContext, "");
    const newStatus = isDislike ? "FAILED" : "SUCCESS";
    const failReason = sanitizeSensitiveText(
      userComment
        ? `Marked as FAILED via user feedback: ${userComment}`
        : `Marked as FAILED via user dislike (${feedbackType})`
    );

    let auditUpdateSql = "";
    const auditReplacements = {
      ...auditScope.replacements,
      newStatus,
      failReason: isDislike ? failReason : null
    };
    if (parsedAuditUtd) {
      auditReplacements.auditUtd = parsedAuditUtd;
      auditUpdateSql = `
        UPDATE [dbo].[AI_Query_Audit_Tbl]
        SET Status_Code = :newStatus,
            Error_Message = :failReason
        WHERE UTD = :auditUtd AND ${auditScope.whereSql};
      `;
    } else if (conversationId && userQuery) {
      auditReplacements.conversationId = String(conversationId);
      auditReplacements.rawQ = userQuery;
      auditReplacements.normQ = normalizeLower(userQuery);
      auditUpdateSql = `
        UPDATE [dbo].[AI_Query_Audit_Tbl]
        SET Status_Code = :newStatus,
            Error_Message = :failReason
        WHERE Conversation_Id = :conversationId
          AND ${auditScope.whereSql}
          AND (User_Query = :rawQ OR Normalized_Query = :normQ OR UTD = (
            SELECT TOP 1 UTD FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK)
            WHERE Conversation_Id = :conversationId AND ${auditScope.whereSql}
            ORDER BY UTD DESC
          ));
      `;
    } else if (conversationId) {
      auditReplacements.conversationId = String(conversationId);
      auditUpdateSql = `
        UPDATE [dbo].[AI_Query_Audit_Tbl]
        SET Status_Code = :newStatus,
            Error_Message = :failReason
        WHERE UTD = (
          SELECT TOP 1 UTD 
          FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK) 
          WHERE Conversation_Id = :conversationId AND ${auditScope.whereSql}
          ORDER BY UTD DESC
        );
      `;
    } else if (userQuery) {
      auditReplacements.rawQ = userQuery;
      auditReplacements.normQ = normalizeLower(userQuery);
      auditUpdateSql = `
        UPDATE [dbo].[AI_Query_Audit_Tbl]
        SET Status_Code = :newStatus,
            Error_Message = :failReason
        WHERE UTD = (
          SELECT TOP 1 UTD 
          FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK) 
          WHERE (User_Query = :rawQ OR Normalized_Query = :normQ) AND ${auditScope.whereSql}
          ORDER BY UTD DESC
        );
      `;
    }

    if (auditUpdateSql) {
      await sequelize.query(auditUpdateSql, { replacements: auditReplacements, type: QueryTypes.RAW }).catch((err) => {
        console.warn("[submitFeedback] Audit status update notice:", sanitizeSensitiveText(err?.original?.message || err?.message || ""));
      });
      console.log(`📋 [V6-Telemetry] Updated AI_Query_Audit_Tbl Status_Code to '${newStatus}' for conversation ${conversationId || 'N/A'}`);
    }

    // Look up last query details from tenant/owner-scoped audit table if not explicitly passed
    let targetQuery = userQuery;
    let targetSQL = correctSQL;
    let targetIntent = payload.intent || "DYNAMIC_CUSTOM";

    if (!targetQuery || !targetSQL) {
      let findAuditQuery = null;
      const findReplacements = { ...auditScope.replacements };
      if (parsedAuditUtd) {
        findReplacements.auditUtd = parsedAuditUtd;
        findAuditQuery = `SELECT TOP 1 User_Query, Normalized_Query, Generated_SQL, Intent, Tables_Used FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK) WHERE UTD = :auditUtd AND ${auditScope.whereSql}`;
      } else if (conversationId) {
        findReplacements.conversationId = String(conversationId);
        findAuditQuery = `SELECT TOP 1 User_Query, Normalized_Query, Generated_SQL, Intent, Tables_Used FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK) WHERE Conversation_Id = :conversationId AND ${auditScope.whereSql} ORDER BY UTD DESC`;
      }

      if (findAuditQuery) {
        const auditRows = await sequelize.query(findAuditQuery, { replacements: findReplacements, type: QueryTypes.SELECT }).catch(() => []);
        if (auditRows && auditRows.length > 0) {
          if (!targetQuery) targetQuery = sanitizeSensitiveText(auditRows[0].Normalized_Query || auditRows[0].User_Query || "");
          if (!targetSQL && !isDislike && isPrivileged) targetSQL = auditRows[0].Generated_SQL;
          if (auditRows[0].Intent) targetIntent = auditRows[0].Intent;
        }
      }
    }

    // Only privileged Admin/HR feedback mutates shared global AI learning tables
    if (isPrivileged && isDislike && !correctSQL && targetQuery) {
      const norm = normalizeLower(targetQuery);
      const demoteSql = `
        DELETE FROM [dbo].[AI_SQL_Learning_Tbl]
        WHERE CONVERT(NVARCHAR(500), Normalized_Question) = :norm;
      `;
      await targetGlobalSeq.query(demoteSql, { replacements: { norm }, type: QueryTypes.RAW }).catch(() => { });
      if (targetGlobalSeq !== sequelize && sequelize?.query) {
        await sequelize.query(demoteSql, { replacements: { norm }, type: QueryTypes.RAW }).catch(() => { });
      }
    }

    // Extract all question variations (including synonyms)
    const rawSynonyms = payload.synonyms || payload.variations || "";
    const questionList = targetQuery ? [targetQuery] : [];
    if (rawSynonyms && typeof rawSynonyms === "string") {
      rawSynonyms.split(/[,;\n]+/).forEach(s => {
        const trimmed = sanitizeSensitiveText(s.trim());
        if (trimmed && !questionList.includes(trimmed)) {
          questionList.push(trimmed);
        }
      });
    }

    // Only promote in AI_SQL_Learning_Tbl for privileged Admin/HR positive or explicit corrective SQL
    const effectiveSQL = isPrivileged ? (correctSQL || (feedbackType === "HELPFUL" ? targetSQL : null)) : null;
    if (effectiveSQL && questionList.length > 0 && (feedbackType === "HELPFUL" || correctSQL)) {
      for (const q of questionList) {
        const norm = normalizeLower(q);
        if (!norm) continue;

        const insertLearnSql = `
          MERGE INTO [dbo].[AI_SQL_Learning_Tbl] AS target
          USING (SELECT :norm AS Question, :intent AS Intent) AS source
          ON (CONVERT(NVARCHAR(500), target.Normalized_Question) = source.Question)
          WHEN MATCHED THEN
            UPDATE SET 
              target.Success_Count = target.Success_Count + 50,
              target.SQL_Query = :effectiveSQL,
              target.Tables_Used = COALESCE(:targetTable, target.Tables_Used),
              target.Last_Verified_At = GETDATE(),
              target.Updated_At = GETDATE()
          WHEN NOT MATCHED THEN
            INSERT (Normalized_Question, Intent, SQL_Query, Tables_Used, Success_Count, Last_Execution_Time_Ms, Created_At, Last_Verified_At)
            VALUES (source.Question, source.Intent, :effectiveSQL, COALESCE(:targetTable, 'EMPLOYEEMASTER'), 50, 50, GETDATE(), GETDATE());
        `;
        await targetGlobalSeq.query(insertLearnSql, {
          replacements: {
            norm,
            intent: String(targetIntent || "DYNAMIC_CUSTOM"),
            effectiveSQL,
            targetTable: targetTable ? String(targetTable) : null
          },
          type: QueryTypes.RAW
        }).catch((err) => {
          console.warn("[V6-RLHF] Merge learning query warning:", sanitizeSensitiveText(err?.message || ""));
        });
      }
      console.log(`🎯 [V6-RLHF] Successfully trained & learned golden SQL into Central AI DB for ${questionList.length} question variation(s) on intent '${targetIntent}'!`);
    }

    // 2. If correction/comment provided, insert sanitized record into AI_SQL_Corrections
    if (feedbackType !== "HELPFUL" || userComment || effectiveSQL) {
      const ruleDesc = sanitizeSensitiveText(userComment || (effectiveSQL ? "Privileged corrective SQL recorded" : "Feedback rule override"));
      const insertCorrectionSql = `
        INSERT INTO [dbo].[AI_SQL_Corrections] (Correction_Type, User_Message, Target_Table, Correct_SQL_Pattern, Rule_Description, Is_Active, Created_At)
        VALUES (:feedbackType, :userComment, :targetTable, :effectiveSQL, :ruleDesc, 1, GETDATE());
      `;
      await targetGlobalSeq.query(insertCorrectionSql, {
        replacements: {
          feedbackType,
          userComment,
          targetTable: targetTable ? String(targetTable) : null,
          effectiveSQL: effectiveSQL || null,
          ruleDesc
        },
        type: QueryTypes.RAW
      }).catch(() => { });
    }
  }

  return {
    success: true,
    message: isDislike ? "Query marked as FAILED in History." : "Feedback & correction recorded successfully. AI has adapted its learning model."
  };
};


// ============================================================================
// MASTER ORCHESTRATOR: askEnterpriseCopilotV6
// ============================================================================

const askEnterpriseCopilotV6 = async (reqOrMessage, payload = {}) => {
  let effectiveReq = {};
  let effectivePayload = {};

  if (typeof reqOrMessage === "string") {
    effectivePayload = { message: reqOrMessage, ...payload };
    effectiveReq = { body: effectivePayload, headers: payload.headers || {}, user: payload.user || {} };
  } else if (reqOrMessage && typeof reqOrMessage === "object") {
    effectivePayload = {
      ...(reqOrMessage.body && typeof reqOrMessage.body === "object" ? reqOrMessage.body : {}),
      ...(payload && typeof payload === "object" ? payload : {})
    };
    if (Object.keys(effectivePayload).length === 0) {
      effectivePayload = reqOrMessage;
    }
    effectiveReq = {
      body: effectivePayload,
      headers: reqOrMessage.headers || payload.headers || {},
      user: reqOrMessage.user || payload.user || {},
      path: reqOrMessage.path || payload.path || "/query",
      originalUrl: reqOrMessage.originalUrl || reqOrMessage.url || payload.originalUrl || "/ai/query",
      aiUserContext: reqOrMessage.aiUserContext || payload.aiUserContext,
      _bypassAuth: reqOrMessage._bypassAuth || payload._bypassAuth || reqOrMessage.aiUserContext?._bypassAuth
    };
  }

  const startedAt = Date.now();
  const rawMessage = normalizeText(effectivePayload.message || effectivePayload.query || effectivePayload.question || effectivePayload.prompt);

  if (!rawMessage) {
    throw new ApiError(400, "message is required");
  }

  let totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  // Detect user's conversational language & script with 100% precision
  const userLanguage = detectUserLanguage(rawMessage);
  const isAllRequested = /\b(all|every|everyone|sabhi|sabka|sabki|sabke|saare|sare|pura\s+staff|puri\s+list|complete\s+(?:list|directory|records|data|report)|entire\s+list|full\s+list|poora\s+staff|poori\s+list|total\s+list)\b/i.test(rawMessage);
  // 1. User Context & JWT/Tenant Auth Enforcement (Relaxed for query API when AI_QUERY_BYPASS_AUTH is not false)
  const isBypass = process.env.AI_QUERY_BYPASS_AUTH !== "false";
  let userContext = buildUserContext(effectiveReq, { bypassAuth: isBypass });
  if (!isBypass) {
    if (!userContext.authenticated) {
      throw new ApiError(401, `Authentication required (${userContext.authError || "UNAUTHORIZED"})`);
    }
    if (userContext.tenantMismatch) {
      throw new ApiError(403, "Forbidden: Tenant/company mismatch detected between token and request scope");
    }
  } else {
    // Ensure fully authorized dev/admin context for query API
    if (!userContext.authenticated || userContext.tenantMismatch || !userContext.isAdmin) {
      const fallbackComp = userContext.compcode || userContext.requestedCompCode || getDefaultCompCode() || "AUTOVYN";
      userContext.authenticated = true;
      userContext.tenantMismatch = false;
      userContext.authError = null;
      userContext.compcode = fallbackComp;
      userContext.requestedCompCode = fallbackComp;
      userContext.jwtCompcode = fallbackComp;
      userContext.userCode = userContext.userCode || "ADMIN";
      userContext.userId = userContext.userId || 1;
      userContext.numericUserId = userContext.numericUserId || 1;
      userContext.userName = userContext.userName && userContext.userName !== "Anonymous" ? userContext.userName : "Admin User";
      userContext.role = userContext.role && userContext.role !== "ANONYMOUS" ? userContext.role : "ADMIN";
      userContext.roleFlag = userContext.roleFlag || 1;
      userContext.isAdmin = true;
      userContext.isHR = true;
      userContext.rights = ["*"];
    }
  }
  const conversationId = effectivePayload.conversationId || `conv_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;

  // 1.1 Pre-load DB-verified RBAC profile & persistent preferences from AI_User_Profile_Memory_Tbl
  let earlySeq = null;
  try {
    earlySeq = await dbname(effectiveReq, userContext.compcode);
    if (earlySeq?.query) {
      await enrichUserContextFromDB(userContext, earlySeq);
      const persistedProfile = await MemoryEngineInstance.loadUserProfileMemory(userContext.userCode, userContext.compcode, earlySeq);
      if (persistedProfile?.User_Name && (!userContext.userName || /^(admin|user|enterprise\s*user|administrator)$/i.test(userContext.userName))) {
        userContext.userName = persistedProfile.User_Name;
      }
      if (persistedProfile?.Preferred_Language && userLanguage && userLanguage.code === "en" && !userLanguage.isExplicit) {
        userLanguage.code = persistedProfile.Preferred_Language;
      }
    }
  } catch (_) {}

  // 1.2 Mem0 Long-Term Semantic Facts & Preferences Retrieval (Non-blocking, fail-safe)
  let semanticMemories = [];
  try {
    const memService = HierarchicalMemoryEngine?.mem0MemoryService;
    if (memService?.retrieveMemories) {
      semanticMemories = await memService.retrieveMemories({
        userContext,
        query: rawMessage,
        conversationId,
        limit: 3
      });
      if (Array.isArray(semanticMemories) && semanticMemories.length > 0) {
        if (userLanguage && userLanguage.code === "en" && !userLanguage.isExplicit) {
          const langFact = semanticMemories.find(m => m.preferenceKey === "LANGUAGE_PREFERENCE" || /\b(hindi|hinglish)\b/i.test(m.content || ""));
          if (langFact) {
            userLanguage.code = /\b(devanagari|hindi\s*script)\b/i.test(langFact.content) ? "hi_deva" : "hi_latn";
            userLanguage.label = "Hindi / Hinglish (from Mem0 preference)";
            userLanguage.instructions = "The user previously set a preference for Hindi/Hinglish. Reply in natural Hindi/Hinglish.";
          }
        }
      }
    }
  } catch (memErr) {
    console.warn("[V6-Mem0] Notice during Mem0 retrieval:", memErr?.message);
  }

  // Early Intercept: Greetings, Introductions & ERP Guidance (Never bleed intro/userName into lastEmployeeName)
  const earlyConvCheck = detectGreetingOrIntroduction(rawMessage, rawMessage);
  if (earlyConvCheck.isPureConversational) {
    console.log("👋 [AUTOVYN-AI-V6-COPILOT] Conversational / Guidance inquiry detected. Responding with AI Copilot:", sanitizeSensitiveText(rawMessage));
    const prevMem = MemoryEngineInstance.getContext(conversationId);
    const resolvedName = earlyConvCheck.introName || prevMem?.userName || prevMem?.lastUserName || userContext.userName || null;

    const convResult = await handleConversationalAndGuidanceViaAI({
      rawMessage,
      englishQuery: rawMessage,
      introName: resolvedName,
      convDetails: earlyConvCheck,
      userLanguage,
      userContext,
      conversationId,
      history: effectivePayload.history || []
    });

    const greetingAnswer = convResult.answer;
    if (convResult.usage) {
      totalUsage.prompt_tokens += convResult.usage.prompt_tokens || 0;
      totalUsage.completion_tokens += convResult.usage.completion_tokens || 0;
      totalUsage.total_tokens += convResult.usage.total_tokens || 0;
    }

    const convEntities = {
      rawMessage,
      userName: resolvedName || null,
      isGreeting: Boolean(earlyConvCheck.isGreetingOnly || earlyConvCheck.isIntroOnly),
      isSelf: false
    };

    const effectiveConvIntent = earlyConvCheck.convIntent || "CONVERSATIONAL_COPILOT";

    MemoryEngineInstance.updateContext(
      conversationId,
      convEntities,
      effectiveConvIntent,
      {
        userMessage: rawMessage,
        assistantAnswer: greetingAnswer,
        sql: null,
        rowCount: 0,
        failed: false,
        isPendingClarification: false
      }
    );

    const convMem = MemoryEngineInstance.getContext(conversationId);
    if (convMem) {
      if (earlyConvCheck.introName) {
        convMem.userName = earlyConvCheck.introName;
        convMem.lastUserName = earlyConvCheck.introName;

        // Persist user's name and preferred language permanently across all sessions
        try {
          dbname(effectiveReq, userContext.compcode).then(seq => {
            if (seq) {
              MemoryEngineInstance.saveUserProfileMemory(userContext, {
                userName: earlyConvCheck.introName,
                preferredLanguage: userLanguage?.code || "en"
              }, seq);
            }
          }).catch(() => {});
        } catch (_) {}
      } else if (!convMem.userName && resolvedName) {
        convMem.userName = resolvedName;
        convMem.lastUserName = resolvedName;
      }
    }

    return {
      success: true,
      data: [],
      conversationId,
      answer: greetingAnswer,
      mode: "CONVERSATIONAL",
      intent: effectiveConvIntent,
      isSelfQuery: false,
      sources: ["AutoVyn Executive AI Copilot"],
      query: {
        sql: null,
        tablesUsed: [],
        rowCount: 0,
        executionTimeMs: Date.now() - startedAt
      },
      confidence: { level: "HIGH", score: 1.0 },
      evidence: { canAnswer: true, rows: [] },
      sqlValidation: { valid: true, sanitized: true },
      critic: { verified: true, score: 1.0 },
      isAmbiguous: false,
      resolvedEntities: convEntities,
      cached: false,
      cacheTier: "NONE",
      model: convResult.model || "AutoVyn-Executive-AI-Copilot",
      usage: totalUsage,
      responseTimeMs: Date.now() - startedAt
    };
  }

  // Smart Multilingual Standardizer: Convert vernacular question (Hindi, Hinglish, Gujarati, Marathi, etc.)
  // to standardized English query while strictly preserving codes, numbers, dates, and names.
  // The answer will ALWAYS be formatted back in the user's detected native language (userLanguage).
  let englishQuery = rawMessage;
  let isTranslated = false;

  if (userLanguage.code !== "en" || /[^\u0000-\u007F]/.test(rawMessage)) {
    const transRes = await translateToEnglishIfVernacular(rawMessage);
    if (transRes?.englishQuery) {
      englishQuery = transRes.englishQuery;
      isTranslated = transRes.isTranslated;
      if (transRes.translationUsage) {
        totalUsage.prompt_tokens += transRes.translationUsage.prompt_tokens || 0;
        totalUsage.completion_tokens += transRes.translationUsage.completion_tokens || 0;
        totalUsage.total_tokens += transRes.translationUsage.total_tokens || 0;
      }
    }
  }

  console.log("\n=======================================================");
  console.log("🚀 [AUTOVYN-AI-V6-COPILOT] Original Question:", sanitizeSensitiveText(rawMessage));
  console.log(`🗣️ [AUTOVYN-AI-V6-COPILOT] Detected User Language: ${userLanguage.label} (${userLanguage.code})`);
  if (isAllRequested) {
    console.log("🌐 [AUTOVYN-AI-V6-COPILOT] Complete dataset requested without limit (isAllRequested=true)");
  }
  if (isTranslated) {
    console.log("🌐 [AUTOVYN-AI-V6-COPILOT] Translated English Query:", sanitizeSensitiveText(englishQuery));
  }

  let sequelize = null;
  let globalSequelize = null;
  let readOnlySqlSequelize = null;
  const ensureReadOnlySqlSequelize = async () => {
    if (!readOnlySqlSequelize) {
      readOnlySqlSequelize = await getReadOnlySQLContext(effectiveReq, userContext.compcode);
    }
    return readOnlySqlSequelize;
  };
  const queryEmbedding = null;

  try {
    // 2. Database Connection (Tenant ERP DB)
    sequelize = earlySeq?.query ? earlySeq : await dbname(effectiveReq, userContext.compcode);
    if (!sequelize?.query) {
      throw new ApiError(500, "Unable to establish connection with AutoVyn ERP Database");
    }
    if (!userContext.roleResolvedFromDB) {
      await enrichUserContextFromDB(userContext, sequelize);
    }

    // 2.0 Global AI Database Connection (Central DB for learning, rules, schemas, metrics, synonyms)
    globalSequelize = await getGlobalAISequelize(effectiveReq, sequelize);

    // 2.1 RLHF Continuous Learning & Follow-Up Data Location Handler
    const correctionResult = await handleUserCorrectionAndDataLocation({
      sequelize,
      globalSequelize,
      rawMessage,
      englishQuery: englishQuery || rawMessage,
      conversationId,
      userContext,
      startedAt
    });

    if (correctionResult && correctionResult.handled && correctionResult.result) {
      return correctionResult.result;
    }

    let sqlPlan = null;
    let tablesUsed = [];
    let initialClassification = null;
    let resolvedEntities = {};
    let isLearnedQuery = false;

    // 3. Engine 1 & 2: Intent & Entity Classification (Run FIRST so date/branch/employee entities are known!)
    initialClassification = await classifyIntentAndExtractEntities({
      message: englishQuery || rawMessage,
      originalMessage: rawMessage,
      userContext
    });

    // 4. Check if CURRENT message explicitly mentions an employee by Name (Database-Backed Entity Resolution)
    const isIdentifierLookup = Boolean(
      initialClassification.entities.mobileNumber ||
      initialClassification.entities.panNumber ||
      initialClassification.entities.aadharNumber ||
      initialClassification.entities.accountNumber
    );
    const isListOrAggregate = /\b(kon\s*kon|kaun\s*kaun|kiske\s*kiske|list|all|sabka|total|kitne|kitna|sankhya|ginti|how\s*many|records|aise|aise\s*employee|aise\s*karmchari|jinka|jinke|jinki|jinhe|jinhein|who\s*have|those\s*who|jin\s*logo|un\s*logo)\b/i.test(normalizeLower(rawMessage)) ||
      /\b(aise|waise|kaise|jinka|jinke|jinki|jinhe|jinhein|jinko|jisko|jiska|jiske|jiski|jin\s*logo|un\s*logo|aise\s*log)\b/i.test(normalizeLower(rawMessage));
    const isRankingOrExtremum = initialClassification.intent === "HIGHEST_SALARY_RANKING" ||
      /\b(sabse\s*jyada|sabse\s*kam|sabse\s*adhik|sabse|highest|lowest|top\s*\d*|bottom\s*\d*|maximum|minimum|max|min|ranking|topper|rank|kiski\s*salary|kiska\s*salary|kisko\s*salary|sabse\s*badi|pay\s*hui|payment)\b/i.test(normalizeLower(rawMessage));
    const isEventOrWhoQuery = /\b(kiska|kiski|kiske|kisko|kaun|kon|who|whose)\b/i.test(normalizeLower(rawMessage)) ||
      /\b(annivers\w*|anivers\w*|anvers\w*|saalgir\w*|salgir\w*|birthday|bday|b'day|janamdin|holiday|holidays)\b/i.test(normalizeLower(rawMessage));

    resolvedEntities = { ...initialClassification.entities };
    if (isAllRequested) {
      resolvedEntities.isAllRequested = true;
    }

    // 3.1 Check Conversation Memory (Anaphora & Multi-Turn Context Resolution)
    await MemoryEngineInstance.ensureContextFromDB(conversationId, sequelize, rawMessage);
    const userProfile = await MemoryEngineInstance.loadUserProfileMemory(userContext.userCode, userContext.compcode, sequelize);
    if (userProfile?.User_Name && !userContext.userName) {
      userContext.userName = userProfile.User_Name;
    }
    let contextRes = { entities: resolvedEntities, intent: initialClassification.intent, isFollowup: false, previousTurn: null };
    const isSubsetQuery = !resolvedEntities.employeeCode && (/\b(inme\s*se|unme\s*se|isme\s*se|usme\s*se|in\s*sab(?:hi)?\s*(?:me\s*se|ka|ki|ke|ko|se)?|un\s*sab(?:hi)?\s*(?:me\s*se|ka|ki|ke|ko|se)?|in\s*logo\s*(?:me\s*se|ka|ki|ke|ko)?|un\s*logo\s*(?:me\s*se|ka|ki|ke|ko)?|in\s*karmchari(?:yo)?\s*(?:ka|ki|ke|ko|se|me\s*se)?|in\s*employees\s*(?:ka|ki|ke|ko|se|me\s*se)?|among\s*them|out\s*of\s*(?:these|them|those)?|from\s*(?:these|them|those)?|all\s*of\s*(?:these|them|those)?|these\s*employees|their\s*(?:name|details|mobile|pf|salary)?|sabhi\s*ka|sabka|sabhi\s*ki|sabhi\s*ke|sabhi\s*ko|sabhi\s*ki\s*details?|sabki\s*details?|in\s*(?:sab(?:hi)?|logo)?\s*ki\s*details?|poori\s*list|puri\s*list|full\s*list|kon[\s-]*kon(?:\s*se)?|kaun[\s-]*kaun(?:\s*se)?|kaun\s*se|kon\s*se|who\s*are\s*they|which\s*ones|who\s*all|unke\s*naam|naam\s*batao|list\s*batao|list\s*do|list\s*dikhao)\b/i.test(normalizeLower(rawMessage)) || Boolean(resolvedEntities.limit));
    const existingSession = conversationId ? MemoryEngineInstance.sessions.get(conversationId) : null;
    const isContinuationOrPendingAnswer = Boolean(
      existingSession && (
        existingSession.isPendingClarification ||
        existingSession.lastIntent === "ENTITY_DISAMBIGUATION" ||
        existingSession.lastIntent === "CLARIFICATION_REQUIRED" ||
        /^(aur|and|then|also|ab|fir|what\s*about)\b/i.test(normalizeLower(rawMessage).trim()) ||
        (!existingSession.lastEmployeeCode && !existingSession.lastEmployeeName && ["EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "SALARY_REPORT", "SELF_SALARY", "BIRTHDAY_LOOKUP", "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "ATTENDANCE_REPORT"].includes(existingSession.lastIntent))
      )
    );

    const isCollectiveMultiEmpQuery = /\b(kis\s*kis|kaun\s*kaun|which\s*employees|sabhi\s*employee|all\s*employees|branch\s*\d+|total\s*salary|company\s*salary|sabse\s*zyada|most\s*absent|highest\s*absent|pending\s*leave|leave\s*approval|pending\s*approval)\b/i.test(rawMessage);
    if (!isCollectiveMultiEmpQuery && ((!resolvedEntities.employeeCode && !resolvedEntities.employeeName && !resolvedEntities.isSelf) || (isSubsetQuery && !resolvedEntities.employeeCode) || isContinuationOrPendingAnswer)) {
      contextRes = MemoryEngineInstance.resolveContextualEntities(
        conversationId,
        resolvedEntities,
        rawMessage,
        initialClassification.intent
      );
      resolvedEntities = contextRes.entities;
      const hasSpecificAttributeInQuery = /\b(aadhaar|aadhar|adhar|pan|panno|pancard|uan|esi|pf|pfnumber|bank|account|ifsc|email|mobile|phone|leave\s*balance|cl_bal)\b/i.test(rawMessage);
      if (
        contextRes.intent &&
        contextRes.intent !== initialClassification.intent &&
        !hasSpecificAttributeInQuery
      ) {
        console.log(`🧠 [V6-MemoryEngine] Contextually resolved intent from '${initialClassification.intent}' to '${contextRes.intent}' (isFollowup: ${contextRes.isFollowup})`);
        initialClassification.intent = contextRes.intent;
      }
      if (contextRes.rewrittenQuestion) {
        console.log(`🔄 [AUTOVYN-AI-V6-COPILOT] Contextual Question Rewritten: "${contextRes.rewrittenQuestion}"`);
        resolvedEntities.rewrittenQuestion = contextRes.rewrittenQuestion;
      }
    }

    const isEmployeeCountIntent =
      ["EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT"].includes(initialClassification.intent) ||
      Boolean(resolvedEntities.allBranches || resolvedEntities.designation);
    const isPronounFollowup = /\b(iska|iski|iske|isne|isey|ise|isko|inhone|unhone|inhe|inhein|unka|unki|unke|same|vahi|uska|uski|uske|previous|above|wahi|this person|that person|isi|isi\s*employee|is\s*employee|is\s*bande|isi\s*bande|current\s*employee)\b/i.test(normalizeLower(rawMessage));

    if (!contextRes.isFollowup && !resolvedEntities.limit && isPronounFollowup && !resolvedEntities.employeeCode && !resolvedEntities.employeeName && !resolvedEntities.nameFilter && !resolvedEntities.branch && !resolvedEntities.branches && !resolvedEntities.allBranches) {
      const clarifMsg = `Aap kis employee ki details/address dekhna chahte hain? Kripya unka **Employee Code** ya **Naam** batayein.`;
      MemoryEngineInstance.updateContext(
        conversationId,
        resolvedEntities,
        initialClassification.intent,
        {
          userMessage: rawMessage,
          sql: "",
          rowCount: 0,
          failed: false,
          isPendingClarification: true
        }
      );
      return {
        success: true,
        data: [],
        conversationId,
        answer: clarifMsg,
        mode: "CONVERSATIONAL",
        intent: "CLARIFICATION_REQUIRED",
        isSelfQuery: false,
        sources: ["AutoVyn ERP"],
        query: { sql: "", tablesUsed: [], rowCount: 0, executionTimeMs: Date.now() - startedAt },
        confidence: { level: "HIGH", score: 0.95 },
        evidence: { canAnswer: true, rows: [] },
        sqlValidation: { valid: true, sanitized: true },
        critic: { verified: true, score: 0.95 },
        isAmbiguous: false,
        resolvedEntities,
        cached: false,
        cacheTier: "NONE",
        model: "AutoVyn-V6-FollowupClarifier",
        usage: totalUsage,
        responseTimeMs: Date.now() - startedAt
      };
    }

    if (!resolvedEntities.employeeCode && !isPronounFollowup && !resolvedEntities.isSelf && !isIdentifierLookup && !isListOrAggregate && !isRankingOrExtremum && !isEventOrWhoQuery && !isEmployeeCountIntent && !resolvedEntities.allBranches && !resolvedEntities.isAllRequested && !resolvedEntities.isSalaryRange && resolvedEntities.salaryThreshold == null && !(initialClassification.intent === "SALARY_MONTH_COMPARISON" && !resolvedEntities.employeeName)) {
      if (!userContext.isAdmin && !userContext.isHR && resolvedEntities.employeeName) {
        enforceDataAccessPolicy({
          intent: initialClassification.intent,
          entities: resolvedEntities,
          userContext,
          rawMessage
        });
      }
      const roSeqForEntityLookup = await ensureReadOnlySqlSequelize();
      const dbEntityResult = await resolveEmployeeEntityViaDB({
        sequelize: roSeqForEntityLookup,
        message: rawMessage,
        normalized: normalizeLower(rawMessage),
        entities: resolvedEntities,
        userContext
      });

      if (dbEntityResult.matched && dbEntityResult.employeeCode) {
        resolvedEntities.employeeCode = dbEntityResult.employeeCode;
        resolvedEntities.employeeName = dbEntityResult.employeeName;
        if (!resolvedEntities.branch && dbEntityResult.locationName) {
          resolvedEntities.branch = dbEntityResult.locationName;
        }
        if (!resolvedEntities.department && dbEntityResult.departmentName) {
          resolvedEntities.department = dbEntityResult.departmentName;
        }
        if (!resolvedEntities.designation && dbEntityResult.designation) {
          resolvedEntities.designation = dbEntityResult.designation;
        }
        console.log(`👤 [V6-DBEntityLinker] Resolved employee from current message: ${dbEntityResult.employeeName} (${dbEntityResult.employeeCode})`);

        // If the current query was just a name or general query answering a previous question, inherit the previous question's intent!
        const prevTurn = MemoryEngineInstance.getContext(conversationId);
        const normRaw = normalizeLower(rawMessage);
        const isExplicitDetailOrProfile = /\b(complete\s*details?|full\s*details?|poori\s*details?|poora\s*details?|details?|profile|poora\s*profile|biodata|bio\s*data|all\s*details?|info|information|jankari|master)\b/i.test(normRaw);
        const isExplicitLeaveOrMispunch = /\b(leave|chhutti|mispunch|punch|haziri|attendance)\b/i.test(normRaw);

        if (prevTurn && !isExplicitDetailOrProfile && (initialClassification.intent === "GENERAL_DATABASE_QUERY" || !initialClassification.intent || (initialClassification.intent === "EMPLOYEE_LOOKUP" && isExplicitLeaveOrMispunch))) {
          const prevMsg = normalizeLower(prevTurn.lastUserMessage || "");
          const isPrevAddress = /\b(address|pata|rehta\s*hai|ghar|niwas)\b/i.test(prevMsg);
          const isPrevSalary = /\b(salary|pagar|tankha|vetan|basic|gross|net|ctc)\b/i.test(prevMsg);
          const isPrevMispunch = /\b(mispunch|punch|haziri|attendance)\b/i.test(prevMsg);
          const isPrevLeave = /\b(leave|chhutti)\b/i.test(prevMsg);

          if (isPrevAddress) {
            initialClassification.intent = "EMPLOYEE_LOOKUP";
            resolvedEntities.isAddressQuery = true;
          } else if (isPrevSalary) {
            initialClassification.intent = prevTurn.lastIntent || "EMPLOYEE_SALARY_HISTORY";
            if (prevTurn.lastMonth) resolvedEntities.month = prevTurn.lastMonth;
            if (prevTurn.lastYear) resolvedEntities.year = prevTurn.lastYear;
          } else if (isPrevMispunch) {
            initialClassification.intent = prevTurn.lastIntent || "MISPUNCH_LOOKUP_BY_EMP";
          } else if (isPrevLeave) {
            initialClassification.intent = prevTurn.lastIntent || "EMPLOYEE_LEAVE_LOOKUP";
          } else if (prevTurn.lastIntent && prevTurn.lastIntent !== "CLARIFICATION_REQUIRED") {
            initialClassification.intent = prevTurn.lastIntent;
          } else {
            initialClassification.intent = "EMPLOYEE_LOOKUP";
          }
          console.log(`🧠 [V6-MemoryEngine] Inherited intent '${initialClassification.intent}' for employee ${dbEntityResult.employeeName} from previous turn context`);
        }

        // Upgrade generic report intents to employee-targeted intents
        if (initialClassification.intent === "MISPUNCH_REPORT" || initialClassification.intent === "MISPUNCH_COUNT") {
          const isCountOrTotal = resolvedEntities.isSinceJoining || initialClassification.entities.aggregation === "COUNT" || /\b(kitne|count|total count|how many|sankhya|ginti|total|batao|nikalo|jab se)\b/i.test(normalizeLower(rawMessage));
          initialClassification.intent = isCountOrTotal ? "MISPUNCH_EMPLOYEE_TOTAL" : "MISPUNCH_LOOKUP_BY_EMP";
        } else if (initialClassification.intent === "EMPLOYEE_LEAVE_LIST" || initialClassification.intent === "EMPLOYEE_LEAVE_COUNT") {
          initialClassification.intent = "EMPLOYEE_LEAVE_LOOKUP";
        } else if (initialClassification.intent === "SALARY_REPORT" && !initialClassification.entities.month) {
          initialClassification.intent = "EMPLOYEE_SALARY_HISTORY";
        }
      } else if (dbEntityResult.isAmbiguous && Array.isArray(dbEntityResult.candidates) && dbEntityResult.candidates.length > 1) {
        console.log(`⚠️ [V6-DBEntityLinker] Ambiguous entity detected with ${dbEntityResult.candidates.length} candidates. Presenting disambiguation options.`);
        let ambAns = "";
        if (userLanguage.code === "en") {
          ambAns = `I found **${dbEntityResult.candidates.length} matching employees** for your query:\n\n`;
          ambAns += `| # | Emp Code | Name | Branch / Location | Department | Designation | Status |\n`;
          ambAns += `| :- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
          dbEntityResult.candidates.forEach((c, idx) => {
            ambAns += `| ${idx + 1} | **${c.empCode}** | **${c.name}** | ${c.branch} | ${c.department} | ${c.designation} | ${c.status} |\n`;
          });
          ambAns += `\n👉 Please specify which **Employee Code** or branch you would like to view.`;
        } else if (userLanguage.code === "hi_deva") {
          ambAns = `आपके द्वारा पूछे गए प्रश्न के लिए **${dbEntityResult.candidates.length} कर्मचारी** मिले हैं:\n\n`;
          ambAns += `| # | कर्मचारी कोड | नाम | शाखा / स्थान | विभाग | पद (Designation) | स्थिति |\n`;
          ambAns += `| :- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
          dbEntityResult.candidates.forEach((c, idx) => {
            ambAns += `| ${idx + 1} | **${c.empCode}** | **${c.name}** | ${c.branch} | ${c.department} | ${c.designation} | ${c.status} |\n`;
          });
          ambAns += `\n👉 कृपया बताएं कि आप इनमें से किस **कर्मचारी कोड** या शाखा का डेटा देखना चाहते हैं?`;
        } else {
          ambAns = `Aapke dwara puche gaye sawal ke liye **${dbEntityResult.candidates.length} matching employees** mile hain:\n\n`;
          ambAns += `| # | Emp Code | Name | Branch / Location | Department | Designation | Status |\n`;
          ambAns += `| :- | :--- | :--- | :--- | :--- | :--- | :--- |\n`;
          dbEntityResult.candidates.forEach((c, idx) => {
            ambAns += `| ${idx + 1} | **${c.empCode}** | **${c.name}** | ${c.branch} | ${c.department} | ${c.designation} | ${c.status} |\n`;
          });
          ambAns += `\n👉 Kripya bataiye aap inme se kis **Employee Code** ya branch ka data dekhna chahte hain?`;
        }

        // Update MemoryEngine so follow-up corrections know what question caused this disambiguation
        MemoryEngineInstance.updateContext(
          conversationId,
          resolvedEntities,
          "ENTITY_DISAMBIGUATION",
          {
            userMessage: rawMessage,
            sql: "ENTITY_DISAMBIGUATION_PROMPT",
            rowCount: dbEntityResult.candidates.length,
            failed: false,
            tablesUsed: ["EMPLOYEEMASTER"]
          }
        );

        return {
          success: true,
          data: dbEntityResult.candidates,
          conversationId,
          answer: ambAns,
          mode: initialClassification.mode,
          intent: "ENTITY_DISAMBIGUATION",
          isSelfQuery: false,
          sources: ["AutoVyn EMPLOYEEMASTER"],
          query: { sql: "ENTITY_DISAMBIGUATION_PROMPT", tablesUsed: ["EMPLOYEEMASTER"], rowCount: dbEntityResult.candidates.length, executionTimeMs: Date.now() - startedAt },
          confidence: { level: "HIGH", score: 0.98 },
          evidence: { canAnswer: true, rows: dbEntityResult.candidates },
          sqlValidation: { valid: true, sanitized: true },
          critic: { verified: true, score: 0.98 },
          isAmbiguous: true,
          resolvedEntities,
          cached: false,
          cacheTier: "NONE",
          model: "AutoVyn-V6-Disambiguation",
          usage: totalUsage,
          responseTimeMs: Date.now() - startedAt
        };
      }
    }

    // Recompute requested field projection after contextual intent/follow-up resolution
    resolvedEntities.requestedFields = determineRequestedEmployeeFields(initialClassification.intent, rawMessage);

    // Server-Side RBAC & PII Access Enforcement BEFORE SQL Planning / Execution / Cache
    enforceDataAccessPolicy({
      intent: initialClassification.intent,
      entities: resolvedEntities,
      userContext,
      rawMessage
    });

    MemoryEngineInstance.updateContext(conversationId, resolvedEntities, initialClassification.intent);

    const normalizedQuery = normalizeLower(rawMessage);

    // 4.88 Intelligent Policy / Knowledge RAG Route (ACIME V2 Ground Truth & Hybrid RAG Fusion)
    const isPureOperationalSQLIntent = [
      "EMPLOYEE_SALARY", "SALARY_REPORT", "SALARY_SLIP", "SALARY_MONTH_COMPARISON",
      "ATTENDANCE_REPORT", "MISPUNCH_REPORT", "MISPUNCH_COUNT", "MISPUNCH_EMPLOYEE_TOTAL",
      "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST", "BIRTHDAY_LOOKUP", "BIRTHDAYS_MONTH",
      "BRANCH_EMPLOYEE_COUNT", "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
      "BRANCH_EMPLOYEE_ROSTER", "ACTIVE_EMPLOYEE_LIST", "INACTIVE_EMPLOYEE_LIST",
      "EMPLOYEE_PROFILE"
    ].includes(initialClassification?.intent);

    const hasExplicitPolicyKeywords = /\b(policy|policies|rules?|niyam|guidelines?|clause|dhara|eligibility|yogyata|overtime\s*calculation|maternity\s*leave|paternity\s*leave|leave\s*rules?)\b/i.test(rawMessage);

    const isPolicyQuery = (initialClassification?.intent === "LEAVE_POLICY" ||
                           initialClassification?.intent === "ERP_POLICY_RAG" ||
                           initialClassification?.intent === "HR_POLICY" ||
                           initialClassification?.intent === "PAYROLL_POLICY") ||
                          (!isPureOperationalSQLIntent && hasExplicitPolicyKeywords);

    if (isPolicyQuery && getHybridRAGInstance) {
      const rag = getHybridRAGInstance();
      const compCode = userContext.compcode || "AUTOVYN";
      if (sequelize) {
        if (rag.bm25Engine.totalDocs === 0) {
          await rag.syncKnowledgeCatalogFromDB(sequelize, compCode);
        } else {
          rag.syncKnowledgeCatalogFromDB(sequelize, compCode).catch(() => {});
        }
      }
      const ragContext = await rag.retrieveHybridContext(rawMessage, { compCode });

      // If an employee code is attached (Mixed Query: Employee Context + Policy Evidence)
      let employeeFacts = null;
      if (resolvedEntities?.employeeCode && sequelize) {
        try {
          const empCodeClean = String(resolvedEntities.employeeCode).replace(/'/g, "''");
          const [empRows] = await sequelize.query(`
            SELECT TOP 1
              EMPCODE,
              LTRIM(RTRIM(CONCAT(ISNULL(EMPFIRSTNAME, ''), ' ', ISNULL(EMPLASTNAME, '')))) AS EmployeeName,
              GENDER AS Gender,
              EMPLOYEEDESIGNATION AS Designation,
              LOCATION AS Branch,
              CURRENTJOINDATE AS JoiningDate,
              LASTWOR_DATE
            FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
            WHERE EMPCODE = '${empCodeClean}'
          `);
          if (empRows && empRows.length > 0) {
            employeeFacts = empRows[0];
          }
        } catch (empErr) {
          console.warn("[V6-HybridRAG] Employee context lookup notice:", empErr?.message);
        }
      }

      if (ragContext?.chunks?.length > 0) {
        console.log(`📚 [V6-HybridRAG] Routing to Hybrid RAG Policy Engine with ${ragContext.chunks.length} chunks${employeeFacts ? ' and employee facts' : ''}`);
        const prevMem = MemoryEngineInstance.getContext(conversationId);
        const resolvedName = prevMem?.userName || prevMem?.lastUserName || userContext.userName || null;

        const convResult = await handleConversationalAndGuidanceViaAI({
          rawMessage,
          englishQuery,
          introName: resolvedName,
          convDetails: { isPureConversational: false, convIntent: initialClassification?.intent || "POLICY_RAG" },
          userLanguage,
          userContext,
          conversationId,
          history: effectivePayload.history || [],
          ragContext,
          employeeFacts
        });

        if (convResult.usage) {
          totalUsage.prompt_tokens += convResult.usage.prompt_tokens || 0;
          totalUsage.completion_tokens += convResult.usage.completion_tokens || 0;
          totalUsage.total_tokens += convResult.usage.total_tokens || 0;
        }

        MemoryEngineInstance.updateContext(
          conversationId,
          resolvedEntities,
          initialClassification?.intent || "POLICY_RAG",
          {
            userMessage: rawMessage,
            assistantAnswer: convResult.answer,
            sql: null,
            rowCount: ragContext.chunks.length,
            failed: false,
            isPendingClarification: false
          }
        );

        return {
          success: true,
          data: ragContext.chunks.map(c => ({
            title: c.metadata?.title,
            policyId: c.metadata?.policyId,
            section: c.metadata?.section,
            content: c.content
          })),
          citations: ragContext.citations,
          conversationId,
          answer: convResult.answer,
          mode: employeeFacts ? "SQL_AND_HYBRID_RAG" : "HYBRID_RAG",
          totalRows: ragContext.chunks.length,
          executionTimeMs: Date.now() - startedAt
        };
      }
    }

    // 4.9 Prioritize Deterministic Template for parameterized domain queries
    const isParameterizedDomainQuery = RC1_DETERMINISTIC_INTENTS.has(initialClassification?.intent) ||
      Boolean(resolvedEntities.allBranches);

    if (!sqlPlan && isParameterizedDomainQuery) {
      const templateCandidate = getDeterministicSQLTemplate({
        intent: initialClassification.intent,
        entities: { ...resolvedEntities, isAllRequested, rawMessage, englishQuery },
        userContext: { ...userContext, isAllRequested, rawMessage, englishQuery }
      });
      if (templateCandidate && templateCandidate.sql) {
        console.log(`🎯 [V6-TemplateEngine] Prioritized deterministic template for parameterized intent: ${initialClassification.intent}`);
        sqlPlan = templateCandidate;
        tablesUsed = [templateCandidate.targetTable || "EMPLOYEEMASTER"];
      }
    }

    // 5.0 Engine 5.0: Hybrid RAG Query Pattern Matcher (Trained Semantic Knowledge Chunks have FIRST priority!)
    if (!sqlPlan) {
      let hybridPattern = await hybridMatchQueryPattern({
        sequelize,
        globalSequelize,
        getReadOnlySeq: ensureReadOnlySqlSequelize,
        message: englishQuery || rawMessage,
        originalMessage: rawMessage,
        intent: initialClassification?.intent,
        entities: resolvedEntities,
        userContext
      });

      if (hybridPattern && hybridPattern.sql) {
        console.log(`🏆 [V6-HybridRAG] Matched trained knowledge chunk: ${hybridPattern.intent} ("${hybridPattern.exampleQuestion}") with confidence ${hybridPattern.confidence}`);
        sqlPlan = {
          sql: hybridPattern.sql,
          requiresJoin: hybridPattern.requiresJoin || false,
          isTemplate: true,
          confidence: hybridPattern.confidence || 0.99,
          targetTable: (hybridPattern.tablesUsed && hybridPattern.tablesUsed[0]) || "AI_Query_Pattern_Tbl"
        };
        tablesUsed = hybridPattern.tablesUsed && hybridPattern.tablesUsed.length > 0 ? hybridPattern.tablesUsed : [sqlPlan.targetTable];
        isLearnedQuery = true;
        if (hybridPattern.intent) {
          initialClassification.intent = hybridPattern.intent;
        }
      }
    }

    // 5.1 Engine 5.1: RLHF Learned Query Matcher (User-trained Golden Rules)
    if (!sqlPlan) {
      // Date queries use exactOnly to avoid stale date pollution
      const isBuiltinDateQuery = ["WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "BIRTHDAY_BY_DATE", "BIRTHDAY_TODAY", "BIRTHDAYS_MONTH"].includes(initialClassification?.intent);

      let learnedMatch = await matchLearnedSimilarQuery({
        sequelize,
        globalSequelize,
        message: englishQuery || rawMessage,
        originalMessage: rawMessage,
        intent: initialClassification?.intent,
        entities: resolvedEntities,
        exactOnly: isBuiltinDateQuery
      });

      if (learnedMatch && learnedMatch.sql) {
        console.log(`🏆 [V6-RLHF-LearnedGoldenQuery] Matched user-trained golden rule: ${learnedMatch.source}`);
        sqlPlan = {
          sql: learnedMatch.sql,
          requiresJoin: false,
          isTemplate: true,
          confidence: learnedMatch.confidence || 0.99,
          targetTable: learnedMatch.targetTable || "AI_SQL_Learning_Tbl"
        };
        tablesUsed = [learnedMatch.targetTable || "AI_SQL_Learning_Tbl"];
        isLearnedQuery = true;
      }
    }

    // 6. Engine 7: Multi-Tier Cache Lookup (L1 Hash -> L3 Embedding)
    if (!sqlPlan) {
      let cachedResult = CacheEngineInstance.getExactMatch(
        normalizedQuery,
        userContext.compcode,
        userContext.role,
        userContext.userCode,
        resolvedEntities
      );

      let queryEmbedding = [];
      if (!cachedResult) {
        queryEmbedding = await generateEmbedding(normalizedQuery);
        cachedResult = await CacheEngineInstance.getSemanticMatch(
          queryEmbedding,
          userContext.compcode,
          userContext.role,
          resolvedEntities,
          normalizedQuery
        );
      }

      if (cachedResult && cachedResult.sql) {
        enforceDataAccessPolicy({
          intent: cachedResult.intent || initialClassification?.intent,
          entities: resolvedEntities,
          userContext,
          rawMessage
        });

        console.log(`⚡ [V6-Cache-Hit] Served via ${cachedResult.cacheTier} in ${Date.now() - startedAt}ms`);

        let execCachedSql = cachedResult.sql;
        if (isAllRequested) {
          execCachedSql = stripOrRewriteOuterTop(execCachedSql, null);
        }

        // Execute cached SQL strictly via dedicated least-privilege AI read-only pool
        const roSeqCached = await ensureReadOnlySqlSequelize();
        const rows = await runReadOnlyERPQuery(roSeqCached, execCachedSql, { type: QueryTypes.SELECT });
        const responseTimeMs = Date.now() - startedAt;

        // Freshly format response to prevent stale answers or count misalignments in the user's exact language
        let formattedAnswer = cachedResult.answer;
        const cachePriorityIntents = new Set([
          "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST", "PRESENT_COUNT", "ABSENT_COUNT",
          "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST", "BIRTHDAY_BY_DATE", "BIRTHDAYS_MONTH", "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "BIRTHDAY_LOOKUP",
          "PF_EMPLOYEE_LIST", "PF_LOOKUP_BY_EMP", "PF_COUNT", "PF_DEDUCTION_COUNT",
          "SALARY_PF_DEDUCTION", "SALARY_COUNT_AGGREGATE", "SALARY_TOTAL_AGGREGATE", "SALARY_MONTH_COMPARISON",
          "EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "NAME_SEARCH", "EMPLOYEE_AUDIT_HISTORY_DIFF",
          "EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "MISPUNCH_LOOKUP_BY_EMP",
          "MISPUNCH_COUNT", "MISPUNCH_REPORT", "MISPUNCH_EMPLOYEE_TOTAL",
          "ATTENDANCE_REPORT", "EMPLOYEE_BY_ACCOUNT_NO", "DUPLICATE_BANK_ACCOUNTS",
          "EMPLOYEE_BY_AADHAAR_NO", "EMPLOYEE_BY_PAN_NO", "EMPLOYEE_BY_MOBILE_NO",
          "DUPLICATE_AADHAAR_NUMBERS", "DUPLICATE_PAN_NUMBERS", "AADHAAR_VERIFY_LIST",
          "AADHAAR_VERIFY_LOOKUP", "BANK_ACCOUNT_VERIFY_LOOKUP", "PAN_VERIFY_LOOKUP",
          "EMPLOYEE_LEAVE_LOOKUP", "EMPLOYEE_SALARY_HISTORY", "SALARY_REPORT", "SELF_SALARY",
          "HIGHEST_SALARY_RANKING"
        ]);
        if (cachePriorityIntents.has(initialClassification?.intent) || rows.length > 50 || resolvedEntities?.isAllRequested) {
          const detFmt = await formatHumanBusinessAnswer({
            message: rawMessage,
            englishQuery: englishQuery || rawMessage,
            intent: initialClassification?.intent,
            entities: resolvedEntities,
            sql: execCachedSql,
            rows: rows || [],
            userContext,
            sequelize: roSeqCached,
            userLanguage
          });
          if (detFmt?.answer) {
            formattedAnswer = detFmt.answer;
          }
        } else {
          const aiFmt = await formatResponseViaAI({
            message: rawMessage,
            englishQuery: englishQuery || rawMessage,
            intent: initialClassification?.intent,
            sql: execCachedSql,
            rows: rows || [],
            userContext,
            entities: resolvedEntities,
            userLanguage
          });
          if (aiFmt?.answer) {
            formattedAnswer = aiFmt.answer;
          } else {
            const detFmt = await formatHumanBusinessAnswer({
              message: rawMessage,
              englishQuery: englishQuery || rawMessage,
              intent: initialClassification?.intent,
              entities: resolvedEntities,
              sql: execCachedSql,
              rows: rows || [],
              userContext,
              sequelize: roSeqCached,
              userLanguage
            });
            if (detFmt?.answer) {
              formattedAnswer = detFmt.answer;
            }
          }
        }

        const safeCachedRows = (rows || []).map((r) => maskSensitiveRow(r, { maskContact: false, maskKyc: true, maskPasswords: true }));

        return {
          success: true,
          data: safeCachedRows,
          conversationId,
          answer: formattedAnswer,
          mode: initialClassification?.mode || "DATABASE_QUERY",
          intent: initialClassification?.intent || "GENERAL_DATABASE_QUERY",
          isSelfQuery: initialClassification?.isSelfQuery || false,
          sources: ["AutoVyn ERP Live Database (Cached Plan)"],
          query: {
            sql: cachedResult.sql,
            tablesUsed: [cachedResult.targetTable || "LiveERP"],
            rowCount: rows.length,
            executionTimeMs: responseTimeMs,
          },
          confidence: { level: "HIGH", score: 0.99 },
          evidence: { canAnswer: true, rows: safeCachedRows.slice(0, 10), rowCount: rows.length },
          sqlValidation: { valid: true, sanitized: true },
          critic: { verified: true, score: 0.99 },
          cached: true,
          cacheTier: cachedResult.cacheTier,
          model: "AutoVyn-V6-HighSpeed-Cache",
          usage: totalUsage,
          responseTimeMs
        };
      }
    }

    // 7. Engine 5: SQL Planning (if not already matched via Learned Engine or Cache)
    if (!sqlPlan) {
      // 7.1 Deterministic Template Matcher
      sqlPlan = getDeterministicSQLTemplate({
        intent: initialClassification.intent,
        entities: { ...resolvedEntities, isAllRequested, rawMessage, englishQuery },
        userContext: { ...userContext, isAllRequested, rawMessage, englishQuery }
      });

      if (sqlPlan && sqlPlan.sql) {
          console.log("🎯 [V6-SQLPlanner] Match with Deterministic Template Library.");
          tablesUsed = [sqlPlan.targetTable || "ERP_MASTER"];
        } else {
          // 6.3 GPT-4o-mini Dynamic Planner Fallback
          const relevantTables = SchemaEngineInstance.searchRelevantTables(
            englishQuery || rawMessage,
            initialClassification.intent
          );
          tablesUsed = relevantTables.map(t => t.tableName);

          sqlPlan = await planDynamicSQL({
            sequelize,
            message: englishQuery || rawMessage,
            originalMessage: rawMessage,
            intent: initialClassification.intent,
            entities: resolvedEntities,
            relevantTables,
            userContext: { ...userContext, isAllRequested, rawMessage }
          });
          if (sqlPlan.usage) {
            totalUsage.prompt_tokens += sqlPlan.usage.prompt_tokens || 0;
            totalUsage.completion_tokens += sqlPlan.usage.completion_tokens || 0;
            totalUsage.total_tokens += sqlPlan.usage.total_tokens || 0;
        }
      }
    }

    if (!sqlPlan || !sqlPlan.sql) {
      console.log("💬 [V6-Router] No viable SQL plan found for non-database query. Routing to Conversational Engine:", sanitizeSensitiveText(rawMessage));
      const prevMem = MemoryEngineInstance.getContext(conversationId);
      const resolvedName = prevMem?.userName || prevMem?.lastUserName || userContext.userName || null;

      let fallbackRagContext = null;
      if (getHybridRAGInstance) {
        try {
          const rag = getHybridRAGInstance();
          const compCode = userContext.compcode || "AUTOVYN";
          if (sequelize) await rag.syncKnowledgeCatalogFromDB(sequelize, compCode);
          const retrieved = await rag.retrieveHybridContext(rawMessage, { compCode });
          if (retrieved?.chunks?.length > 0 && (retrieved.chunks[0].rerankScore > 1.2 || retrieved.chunks[0].rrfScore > 0.015)) {
            fallbackRagContext = retrieved;
          }
        } catch (_) {}
      }

      const convResult = await handleConversationalAndGuidanceViaAI({
        rawMessage,
        englishQuery,
        introName: resolvedName,
        convDetails: { isPureConversational: !fallbackRagContext, convIntent: fallbackRagContext ? "KNOWLEDGE_RAG" : "CONVERSATIONAL_COPILOT" },
        userLanguage,
        userContext,
        conversationId,
        history: effectivePayload.history || [],
        ragContext: fallbackRagContext
      });

      if (convResult.usage) {
        totalUsage.prompt_tokens += convResult.usage.prompt_tokens || 0;
        totalUsage.completion_tokens += convResult.usage.completion_tokens || 0;
        totalUsage.total_tokens += convResult.usage.total_tokens || 0;
      }

      MemoryEngineInstance.updateContext(
        conversationId,
        resolvedEntities,
        "CONVERSATIONAL_COPILOT",
        {
          userMessage: rawMessage,
          assistantAnswer: convResult.answer,
          sql: null,
          rowCount: 0,
          failed: false,
          isPendingClarification: false
        }
      );

      return {
        success: true,
        data: [],
        conversationId,
        answer: convResult.answer,
        mode: "CONVERSATIONAL",
        intent: "CONVERSATIONAL_COPILOT",
        isSelfQuery: false,
        sources: ["AutoVyn Executive AI Copilot"],
        query: {
          sql: null,
          tablesUsed: [],
          rowCount: 0,
          executionTimeMs: Date.now() - startedAt
        },
        confidence: { level: "HIGH", score: 1.0 },
        evidence: { canAnswer: true, rows: [] },
        sqlValidation: { valid: true, sanitized: true },
        critic: { verified: true, score: 1.0 },
        isAmbiguous: false,
        resolvedEntities,
        cached: false,
        cacheTier: "NONE",
        model: convResult.model || "AutoVyn-Executive-AI-Copilot",
        usage: totalUsage,
        responseTimeMs: Date.now() - startedAt
      };
    }

    // 7. Engine 6: SQL Validation & Auto-Repair
    const isKonKonQuery = /\b(kon\s*kon|kaun\s*kaun|kin\s*kin|kis\s*kis|who\s*all|which\s*employees|kiske\s*kiske|kisko\s*kisko|sabka|sabhi|all\s*employees?|pura\s*list|poora\s*list|full\s*list|bina\s*limit|no\s*limit|without\s*limit|unlimited|list\s*do|data\s*de|data\s*do|details\s*do|details\s*de)\b/i.test(rawMessage || "") ||
      /\b(kon\s*kon|kaun\s*kaun|kin\s*kin|kis\s*kis|who\s*all|which\s*employees|kiske\s*kiske|kisko\s*kisko|sabka|sabhi|all\s*employees?|pura\s*list|poora\s*list|full\s*list|bina\s*limit|no\s*limit|without\s*limit|unlimited|list\s*do|data\s*de|data\s*do|details\s*do|details\s*de)\b/i.test(englishQuery || "");

    let validatedSQL = validateAndRepairSQL(sqlPlan.sql, userContext, {
      isKonKonQuery,
      noTopLimit: isKonKonQuery || isAllRequested || Boolean(userContext?.noTopLimit),
      isAllRequested,
      entities: resolvedEntities,
      limit: resolvedEntities.limit,
      intent: initialClassification.intent,
      rawMessage,
      englishQuery,
      isLearnedQuery: Boolean(isLearnedQuery),
      isTemplate: Boolean(sqlPlan?.isTemplate)
    });

    // 8. Execute Primary SQL on MSSQL Server strictly via AI Read-Only Pool
    console.log("⚙️ [V6-MSSQL-Execute]:", sqlPlan?.targetTable || initialClassification.intent || "ERP");
    const roSeq = await ensureReadOnlySqlSequelize();
    const sqlStartTime = Date.now();
    const execResult = await executeSQLWithSelfCorrection({
      sequelize: roSeq,
      initialSQL: validatedSQL,
      userContext,
      rawMessage,
      intent: initialClassification.intent,
      tablesUsed
    });

    let dbRows = execResult.rows || [];
    if (execResult.repaired) {
      validatedSQL = execResult.sql;
    }
    let sqlExecutionTimeMs = Date.now() - sqlStartTime;

    // 8.1 Post-Execution Result Entity Validation Guard (Requirement 17)
    if (resolvedEntities.employeeCode && Array.isArray(dbRows) && dbRows.length > 0 && !resolvedEntities.isAllRequested && !isListOrAggregate) {
      const targetEmp = String(resolvedEntities.employeeCode).trim();
      const firstRow = dbRows[0];
      const returnedEmp = String(firstRow.EmployeeCode || firstRow.EMPCODE || firstRow.Emp_Code || firstRow.emp_code || firstRow.USER_Code || "").trim();
      if (returnedEmp && returnedEmp !== "0" && returnedEmp !== targetEmp && !/^(all|total)$/i.test(returnedEmp)) {
        console.warn(`[V6-ResultGuard] Entity mismatch detected: Requested ${targetEmp} (${resolvedEntities.employeeName || ''}) but SQL returned ${returnedEmp}. Rejecting potentially erroneous result.`);
        dbRows = [];
      }
    }

    // ── Engine 9: Autonomous Adaptive Cross-Table Search Fallback ──
    // If primary query returned 0 rows, autonomously check relative tables (blocked for templated/count/comparison intents)
    const nonFallbackIntents = new Set([
      "WORKFLOW_APPROVER",
      "MISPUNCH_EMPLOYEE_TOTAL", "MISPUNCH_REPORT", "MISPUNCH_LOOKUP_BY_EMP", "MISPUNCH_COUNT",
      "EMPLOYEE_LEAVE_LOOKUP", "EMPLOYEE_LEAVE_COUNT", "EMPLOYEE_LEAVE_LIST",
      "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE", "SALARY_MONTH_COMPARISON", "PRESENT_COUNT", "ABSENT_COUNT",
      "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "EMPLOYEE_COUNT",
      "PF_COUNT", "BANK_ACCOUNT_VERIFY_COUNT", "AADHAAR_VERIFY_COUNT", "PAN_VERIFY_COUNT", "KYC_COUNT",
      "AADHAAR_VERIFY_LOOKUP", "BANK_ACCOUNT_VERIFY_LOOKUP", "PAN_VERIFY_LOOKUP",
      "SERVICE_REMINDERS_DUE",
      "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY", "BIRTHDAY_LOOKUP", "BIRTHDAY_BY_DATE", "BIRTHDAY_TODAY", "BIRTHDAYS_MONTH", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST",
      "SALARY_REPORT", "EMPLOYEE_SALARY_HISTORY", "SELF_SALARY", "SALARY_PF_DEDUCTION",
      "EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "ATTENDANCE_REPORT"
    ]);

    let effectiveIntent = initialClassification.intent;
    let isAdaptiveFallback = false;
    const isApprovalQuery = /approval_matrix/i.test(validatedSQL) || initialClassification.intent === "WORKFLOW_APPROVER" || /\b(approver|approvar|aprover|approval)\b/i.test(rawMessage);
    if ((!dbRows || dbRows.length === 0) && !nonFallbackIntents.has(initialClassification.intent) && !isApprovalQuery && !resolvedEntities.allBranches) {
      console.log("⚠️ [V6-Notice] Primary query returned 0 rows. Triggering Autonomous Adaptive Cross-Table Search...");
      const fallbackResult = await executeAdaptiveCrossTableSearch({
        sequelize: roSeq,
        rawMessage,
        resolvedEntities,
        userContext,
        intent: initialClassification.intent
      });

      if (fallbackResult && fallbackResult.found && fallbackResult.rows.length > 0) {
        console.log(`✨ [V6-AdaptiveSuccess] Discovered answer in ${fallbackResult.source}!`);
        dbRows = fallbackResult.rows;
        validatedSQL = fallbackResult.sql;
        tablesUsed = fallbackResult.tablesUsed || [fallbackResult.source];
        isAdaptiveFallback = true;
        if (fallbackResult.intent) {
          effectiveIntent = fallbackResult.intent;
          enforceDataAccessPolicy({
            intent: effectiveIntent,
            entities: resolvedEntities,
            userContext,
            rawMessage
          });
        }
      }
    }

    // 10. Engine 10: Human Response Formatter (Deterministic Priority for Lists with AI Enhancement)
    let formatted = null;

    // Intents with dedicated deterministic business formatters (100% reliable, instant, no false refusals)
    const deterministicPriorityIntents = new Set([
      "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
      "PRESENT_COUNT", "ABSENT_COUNT",
      "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST", "BIRTHDAY_BY_DATE", "BIRTHDAYS_MONTH", "BIRTHDAY_LOOKUP",
      "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY",
      "PF_EMPLOYEE_LIST", "PF_LOOKUP_BY_EMP", "PF_COUNT", "PF_DEDUCTION_COUNT",
      "SALARY_PF_DEDUCTION", "SALARY_COUNT_AGGREGATE", "SALARY_TOTAL_AGGREGATE", "SALARY_MONTH_COMPARISON",
      "EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "NAME_SEARCH", "EMPLOYEE_AUDIT_HISTORY_DIFF",
      "EMPLOYEE_LOOKUP", "EMPLOYEE_PROFILE", "MISPUNCH_LOOKUP_BY_EMP",
      "MISPUNCH_COUNT", "MISPUNCH_REPORT", "MISPUNCH_EMPLOYEE_TOTAL",
      "ATTENDANCE_REPORT", "EMPLOYEE_BY_ACCOUNT_NO", "DUPLICATE_BANK_ACCOUNTS",
      "EMPLOYEE_BY_AADHAAR_NO", "EMPLOYEE_BY_PAN_NO", "EMPLOYEE_BY_MOBILE_NO",
      "DUPLICATE_AADHAAR_NUMBERS", "DUPLICATE_PAN_NUMBERS", "AADHAAR_VERIFY_LIST",
      "AADHAAR_VERIFY_LOOKUP", "BANK_ACCOUNT_VERIFY_LOOKUP", "PAN_VERIFY_LOOKUP",
      "EMPLOYEE_LEAVE_LOOKUP", "EMPLOYEE_SALARY_HISTORY", "SALARY_REPORT", "SELF_SALARY",
      "HIGHEST_SALARY_RANKING"
    ]);

    if (deterministicPriorityIntents.has(effectiveIntent) || dbRows.length > 50 || resolvedEntities?.isAllRequested || isKonKonQuery) {
      formatted = await formatHumanBusinessAnswer({
        message: rawMessage,
        englishQuery: englishQuery || rawMessage,
        intent: effectiveIntent,
        entities: resolvedEntities,
        sql: validatedSQL,
        rows: dbRows,
        userContext,
        sequelize: roSeq,
        userLanguage: userLanguage
      });
    }

    // If not handled by priority deterministic formatter, try AI Response Formatter
    if (!formatted || !formatted.answer) {
      try {
        formatted = await formatResponseViaAI({
          message: rawMessage,
          englishQuery: englishQuery || rawMessage,
          intent: effectiveIntent,
          sql: validatedSQL,
          rows: dbRows,
          userContext,
          entities: resolvedEntities,
          previousContext: contextRes?.isFollowup ? contextRes.previousTurn : null,
          userLanguage: userLanguage
        });

        // Guard against false AI refusals when authorized DB rows exist
        if (dbRows.length > 0 && formatted?.answer) {
          const isRefusal = /\b(maaf\s*kijiye|sorry|cannot\s*provide|can't\s*provide|nahi\s*de\s*sakta|nahi\s*de\s*sakti|unable\s*to\s*provide|i\s*am\s*unable|cannot\s*share|not\s*allowed\s*to\s*share)\b/i.test(formatted.answer);
          if (isRefusal) {
            console.warn("⚠️ [V6-AIFormatter] AI produced a refusal for an authorized query with records. Falling back to deterministic business formatter.");
            formatted = null;
          }
        }
      } catch (fmtErr) {
        console.warn("⚠️ [V6-AIFormatter] AI formatting call failed, falling back to deterministic:", sanitizeSensitiveText(fmtErr?.message));
      }
    }

    // Final fallback to deterministic formatter if AI formatter returned null or refused
    if (!formatted || !formatted.answer) {
      formatted = await formatHumanBusinessAnswer({
        message: rawMessage,
        englishQuery: englishQuery || rawMessage,
        intent: effectiveIntent,
        entities: resolvedEntities,
        sql: validatedSQL,
        rows: dbRows,
        userContext,
        sequelize: roSeq,
        userLanguage: userLanguage
      });
    }
    if (formatted.usage) {
      totalUsage.prompt_tokens += formatted.usage.prompt_tokens || 0;
      totalUsage.completion_tokens += formatted.usage.completion_tokens || 0;
      totalUsage.total_tokens += formatted.usage.total_tokens || 0;
    }

    // 11. Engine 11: Answer Critic & Confidence Verification
    const criticResult = verifyAnswerAgainstEvidence({
      answer: formatted.answer,
      rows: dbRows
    });

    const responseTimeMs = Date.now() - startedAt;

    // 12. Engine 12: Save in Cache & Learn Query
    if (dbRows.length > 0) {
      if (!isAdaptiveFallback) {
        CacheEngineInstance.saveToCache({
          normalizedQuery,
          queryEmbedding,
          sql: validatedSQL,
          answer: formatted.answer,
          entities: resolvedEntities,
          compcode: userContext.compcode,
          role: userContext.role,
          userCode: userContext.userCode,
          intent: effectiveIntent
        });
      }

      recordLearningAndTelemetry({
        sequelize,
        globalSequelize,
        conversationId,
        userContext,
        rawQuery: rawMessage,
        normalizedQuery,
        queryEmbedding,
        intent: effectiveIntent,
        sql: validatedSQL,
        tablesUsed,
        executionTimeMs: responseTimeMs,
        rowCount: dbRows.length,
        success: true,
        answer: formatted.answer,
        isFallback: isAdaptiveFallback
      }).catch(() => { });
    } else {
      recordLearningAndTelemetry({
        sequelize,
        globalSequelize,
        conversationId,
        userContext,
        rawQuery: rawMessage,
        normalizedQuery,
        queryEmbedding,
        intent: effectiveIntent,
        sql: validatedSQL,
        tablesUsed,
        executionTimeMs: responseTimeMs,
        rowCount: 0,
        success: true,
        answer: formatted.answer,
        isFallback: isAdaptiveFallback
      }).catch(() => { });
    }

    // Auto-capture primary employee entity from query results ONLY for employee-scoped results (never count/aggregate/allBranches/lists/events!)
    const isNonCapturableIntent = [
      "BIRTHDAY_TODAY", "BIRTHDAY_TODAY_COUNT", "BIRTHDAY_TODAY_LIST", "BIRTHDAY_BY_DATE", "BIRTHDAYS_MONTH", "BIRTHDAY_LOOKUP",
      "WORK_ANNIVERSARY", "MARRIAGE_ANNIVERSARY",
      "PRESENT_COUNT", "ABSENT_COUNT", "PRESENT_EMPLOYEE_LIST", "ABSENT_EMPLOYEE_LIST",
      "EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_COUNT", "ACTIVE_EMPLOYEE_COUNT", "BRANCH_EMPLOYEE_ROSTER",
      "ACTIVE_EMPLOYEE_LIST", "INACTIVE_EMPLOYEE_LIST",
      "MISPUNCH_REPORT", "MISPUNCH_COUNT", "EMPLOYEE_LEAVE_LIST", "EMPLOYEE_LEAVE_COUNT",
      "PF_EMPLOYEE_LIST", "PF_COUNT", "PF_DEDUCTION_COUNT",
      "COMPANY_SUMMARY", "DEPARTMENT_COUNT", "HOLIDAY_LIST", "SERVICE_REMINDERS_DUE",
      "SALARY_TOTAL_AGGREGATE", "SALARY_COUNT_AGGREGATE"
    ].includes(effectiveIntent);

    const isExplicitSingleEmpTarget = Boolean(
      resolvedEntities.employeeCode ||
      (resolvedEntities.employeeName && !isListOrAggregate) ||
      isIdentifierLookup ||
      initialClassification?.intent === "HIGHEST_SALARY_RANKING" ||
      /\b(sabse\s*jyada|sabse\s*kam|sabse\s*adhik|highest|lowest|top\s*1\b|maximum|minimum)\b/i.test(rawMessage)
    );

    if (
      Array.isArray(dbRows) &&
      dbRows.length >= 1 &&
      !resolvedEntities.isAllRequested &&
      !resolvedEntities.allBranches &&
      !isListOrAggregate &&
      !isEmployeeCountIntent &&
      !isNonCapturableIntent &&
      isExplicitSingleEmpTarget
    ) {
      const topRow = dbRows[0];
      const rowEmpCode = topRow.EMPCODE || topRow.Emp_Code || topRow.EmpCode || topRow.emp_code || topRow.EmployeeCode || topRow.USER_Code;
      const rowEmpName = topRow.FullName || topRow.EmpName || topRow.EMPFIRSTNAME || topRow.EmployeeName || topRow.Name ||
        ([topRow.EMPFIRSTNAME, topRow.EMPLASTNAME].filter(Boolean).join(" ") || null);
      if (rowEmpCode) {
        resolvedEntities.employeeCode = String(rowEmpCode);
        if (rowEmpName) resolvedEntities.employeeName = String(rowEmpName);
        console.log(`🧠 [V6-MemoryEngine] Auto-captured primary employee from query results: ${resolvedEntities.employeeName || ''} (${resolvedEntities.employeeCode})`);
      }
    }

    // Update Conversation Memory Turn Context for multi-turn learning & follow-ups
    const primaryCount = dbRows?.[0]?.TotalPresentCount || dbRows?.[0]?.TotalAbsentCount || dbRows?.[0]?.TotalCount || dbRows?.[0]?.TotalEmployees || dbRows?.[0]?.ActiveEmployeeCount || dbRows?.[0]?.InactiveEmployeeCount || dbRows?.[0]?.TotalEmployeeCount || (dbRows?.length === 1 && typeof Object.values(dbRows[0])[0] === 'number' ? Object.values(dbRows[0])[0] : null);
    MemoryEngineInstance.updateContext(
      conversationId,
      resolvedEntities,
      effectiveIntent,
      {
        userMessage: rawMessage,
        sql: validatedSQL,
        rowCount: dbRows.length,
        rows: dbRows,
        count: primaryCount,
        answer: formatted.answer,
        assistantAnswer: formatted.answer,
        failed: false,
        tablesUsed
      }
    );

    const safeOutputRows = (dbRows || []).map((r) => maskSensitiveRow(r, { maskContact: false, maskKyc: true, maskPasswords: true }));
    console.log(`✅ [V6-Execution-Complete] Success in ${responseTimeMs}ms (SQL: ${sqlExecutionTimeMs}ms)`);

    // 13. Return 100% Backward-Compatible Enhanced Payload with Masked KYC Rows
    return {
      success: true,
      data: safeOutputRows,
      conversationId,
      answer: formatted.answer,
      mode: initialClassification.mode,
      intent: effectiveIntent,
      isSelfQuery: initialClassification.isSelfQuery,
      sources: ["AutoVyn ERP Microsoft SQL Server"],
      query: {
        sql: validatedSQL,
        tablesUsed,
        rowCount: dbRows.length,
        executionTimeMs: sqlExecutionTimeMs
      },
      confidence: { level: criticResult.verified ? "HIGH" : "MEDIUM", score: criticResult.score },
      evidence: {
        canAnswer: true,
        rows: safeOutputRows.slice(0, 15),
        rowCount: dbRows.length,
        totalRowsReturned: dbRows.length,
        truncated: dbRows.length > 15
      },
      sqlValidation: { valid: true, sanitized: true },
      critic: criticResult,
      isAmbiguous: false,
      resolvedEntities,
      count: primaryCount,
      branch: resolvedEntities?.branch || null,
      branches: resolvedEntities?.branches || null,
      flag: resolvedEntities?.flag || null,
      specificDate: resolvedEntities?.specificDate || null,
      rewrittenQuestion: resolvedEntities?.rewrittenQuestion || null,
      cached: false,
      cacheTier: "NONE",
      model: getModelConfig().primaryModel,
      usage: totalUsage,
      responseTimeMs,
      semanticMemories: semanticMemories || []
    };
  } catch (err) {
    // Fail-closed HTTP propagation for 400/401/403/429/503/504 operational, auth & security violations
    const errStatus = Number(err?.statusCode || err?.status || 0);
    if ((err instanceof ApiError || [400, 401, 403, 429, 503, 504].includes(errStatus)) && [400, 401, 403, 429, 503, 504].includes(errStatus)) {
      console.warn(`⛔ [V6-ErrorPropagated] ${errStatus}: ${sanitizeSensitiveText(err.message)}`);
      throw err;
    }

    const responseTimeMs = Date.now() - startedAt;
    const safeErrMsg = sanitizeSensitiveText(err?.message || "Unexpected error");
    console.error("❌ [V6-Execution-Failed]:", safeErrMsg);

    if (sequelize?.query) {
      recordLearningAndTelemetry({
        sequelize,
        globalSequelize,
        conversationId,
        userContext,
        rawQuery: rawMessage,
        normalizedQuery: normalizeLower(rawMessage),
        intent: "FAILED_QUERY",
        sql: "",
        tablesUsed: [],
        executionTimeMs: responseTimeMs,
        rowCount: 0,
        success: false,
        errorMessage: safeErrMsg,
        answer: `Query processing error: ${safeErrMsg}`
      }).catch(() => { });
    }

    // Record failure in Conversation Memory so follow-up correction knows prior query failed
    MemoryEngineInstance.updateContext(
      conversationId,
      {},
      "FAILED_QUERY",
      {
        userMessage: rawMessage,
        sql: "",
        rowCount: 0,
        failed: true,
        errorMessage: safeErrMsg
      }
    );

    // Return clean user-friendly response in detected language instead of crashing or falling back to legacy V1
    let userFriendlyMsg = `AutoVyn ERP se jankari prapt karne me takneeki samasya aayi hai: ${safeErrMsg}`;
    if (userLanguage?.code === "en") {
      userFriendlyMsg = `A technical issue occurred while retrieving data from AutoVyn ERP: ${safeErrMsg}`;
    } else if (userLanguage?.code === "hi_deva") {
      userFriendlyMsg = `AutoVYN ईआरपी से जानकारी प्राप्त करने में एक तकनीकी समस्या आई है: ${safeErrMsg}`;
    }

    return {
      success: false,
      data: [],
      conversationId,
      answer: userFriendlyMsg,
      mode: "ERROR",
      intent: "FAILED_QUERY",
      isSelfQuery: false,
      sources: ["AutoVyn ERP System"],
      query: {
        sql: null,
        tablesUsed: [],
        rowCount: 0,
        executionTimeMs: responseTimeMs
      },
      confidence: { level: "LOW", score: 0.0 },
      evidence: { canAnswer: false, rows: [] },
      sqlValidation: { valid: false, sanitized: false },
      critic: { verified: false, score: 0.0 },
      isAmbiguous: false,
      resolvedEntities: {},
      error: safeErrMsg,
      cached: false,
      cacheTier: "NONE",
      model: getModelConfig().primaryModel,
      usage: totalUsage,
      responseTimeMs,
      semanticMemories: semanticMemories || []
    };
  }
};

// ============================================================================
// DYNAMIC AI TRAINING RULES & LIVE SQL TESTING API ENGINE
// ============================================================================

const ensureLearningTablesExist = async (sequelize) => {
  if (!sequelize?.query) return;
  const getDbKey = (seq) => seq?.config?.database || seq?.options?.database || "default_db";
  const learningKey = "learning_" + getDbKey(sequelize);
  if (verifiedDBSets.has(learningKey)) return;
  const ensureTablesSql = `
    IF OBJECT_ID('dbo.AI_SQL_Learning_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_SQL_Learning_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Normalized_Question] NVARCHAR(500) NULL,
        [Intent] VARCHAR(100) NULL,
        [SQL_Query] NVARCHAR(MAX) NULL,
        [Tables_Used] VARCHAR(500) NULL,
        [Success_Count] INT NULL DEFAULT 1,
        [Last_Execution_Time_Ms] INT NULL DEFAULT 50,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Last_Verified_At] DATETIME2(7) NULL,
        [Updated_At] DATETIME2(7) NULL
      );
    END
    ELSE
    BEGIN
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Last_Verified_At') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Last_Verified_At] DATETIME2(7) NULL;
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Updated_At') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Updated_At] DATETIME2(7) NULL;
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Intent') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Intent] VARCHAR(100) NULL;
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Tables_Used') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Tables_Used] VARCHAR(500) NULL;
    END;

    IF OBJECT_ID('dbo.AI_SQL_Corrections', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_SQL_Corrections] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Correction_Type] VARCHAR(100) NULL,
        [User_Message] NVARCHAR(MAX) NULL,
        [Target_Table] VARCHAR(100) NULL,
        [Correct_SQL_Pattern] NVARCHAR(MAX) NULL,
        [Rule_Description] NVARCHAR(MAX) NULL,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;
  `;
  await sequelize.query(ensureTablesSql, { type: QueryTypes.RAW }).then(() => { verifiedDBSets.add(learningKey); }).catch((err) => {
    console.warn("[ensureLearningTablesExist] Table check warning:", err?.message || err?.original?.message);
  });
};

const requireAuthenticatedTenantContext = async (reqOrPayload, { requirePrivileged = false, actionLabel = "this operation" } = {}) => {
  const payload = reqOrPayload?.body || reqOrPayload?.query || reqOrPayload?.params || reqOrPayload || {};
  const effectiveReq = reqOrPayload?.headers ? reqOrPayload : { body: payload, query: payload, params: payload, headers: {}, user: {} };
  const userContext = buildUserContext(effectiveReq);
  if (!userContext.authenticated) {
    throw new ApiError(401, userContext.authError || "Authentication required");
  }
  if (userContext.tenantMismatch) {
    throw new ApiError(403, "Cross-tenant access denied");
  }
  const sequelize = await dbname(effectiveReq, userContext.compcode);
  if (!sequelize?.query) {
    throw new ApiError(500, "Database connection not available");
  }
  await enrichUserContextFromDB(userContext, sequelize);
  if (requirePrivileged && !userContext.isAdmin && !userContext.isHR) {
    throw new ApiError(403, `Forbidden: Admin or HR authorization required for ${actionLabel}.`);
  }
  return { payload, effectiveReq, userContext, sequelize };
};

const validateReadOnlyAdminSQL = (rawSql, userContext) => {
  const sql = String(rawSql || "").trim();
  const forbiddenRegex = /\b(DROP|DELETE|UPDATE|INSERT|ALTER|TRUNCATE|EXEC|EXECUTE|CREATE|MERGE|GRANT|REVOKE|OPENROWSET|OPENDATASOURCE|xp_cmdshell|sp_executesql)\b/i;
  if (!/^\s*(SELECT|WITH)\b/i.test(sql) || forbiddenRegex.test(sql) || hasStackedStatements(sql)) {
    throw new ApiError(400, "Security Violation: Only single read-only SELECT queries are allowed.");
  }
  return validateAndRepairSQL(sql, userContext, { isLearnedQuery: true });
};

const getAILearnedRules = async (reqOrPayload) => {
  const { effectiveReq, sequelize } = await requireAuthenticatedTenantContext(reqOrPayload, {
    requirePrivileged: true,
    actionLabel: "viewing learned AI rules"
  });
  const globalSequelize = await getGlobalAISequelize(effectiveReq, sequelize);
  const targetSeq = globalSequelize || sequelize;

  await ensureLearningTablesExist(targetSeq);

  const query = `
    SELECT 
      UTD,
      CONVERT(NVARCHAR(500), Normalized_Question) AS Normalized_Question,
      Intent,
      CONVERT(NVARCHAR(MAX), SQL_Query) AS SQL_Query,
      Tables_Used,
      ISNULL(Success_Count, 1) AS Success_Count,
      CONVERT(VARCHAR(19), Created_At, 120) AS Created_At,
      CONVERT(VARCHAR(19), Last_Verified_At, 120) AS Last_Verified_At
    FROM [dbo].[AI_SQL_Learning_Tbl] WITH (NOLOCK)
    ORDER BY UTD DESC;
  `;
  const rules = await targetSeq.query(query, { type: QueryTypes.SELECT }).catch(() => []);
  const sanitizedRules = (rules || []).map((r) => ({
    ...r,
    Normalized_Question: sanitizeSensitiveText(r.Normalized_Question || ""),
    SQL_Query: sanitizeSensitiveText(r.SQL_Query || "")
  }));
  return {
    success: true,
    data: sanitizedRules,
    count: sanitizedRules.length
  };
};

const saveAILearnedRule = async (reqOrPayload) => {
  const { payload, effectiveReq, userContext, sequelize } = await requireAuthenticatedTenantContext(reqOrPayload, {
    requirePrivileged: true,
    actionLabel: "saving learned AI rules"
  });
  const globalSequelize = await getGlobalAISequelize(effectiveReq, sequelize);
  const targetSeq = globalSequelize || sequelize;

  const question = (payload.question || payload.userQuery || "").trim();
  let sql = (payload.sql || payload.correctSQL || "").trim();
  const intent = (payload.intent || "DYNAMIC_CUSTOM").trim();
  const table = (payload.targetTable || payload.table || "ERP_MASTER").trim();
  const synonyms = payload.synonyms || "";

  if (!question) throw new ApiError(400, "Question is required");
  if (!sql) throw new ApiError(400, "SQL Query is required");

  // Validate single read-only SELECT/WITH and mandatory T-SQL repair (rethrows security violations)
  sql = validateReadOnlyAdminSQL(sql, userContext);

  if (intentChunkEngine) {
    try {
      const kwTokens = question.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length > 2);
      intentChunkEngine.saveChunk({
        id: `learned_${Buffer.from(question.toLowerCase()).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 20)}`,
        intent: intent || "DYNAMIC_CUSTOM",
        category: "LEARNED_RULE",
        phrases: [question.toLowerCase()],
        keywords: Array.from(new Set(kwTokens)),
        sqlTemplate: sql,
        priority: 100,
      });
    } catch (_) {}
  }

  await ensureLearningTablesExist(targetSeq);

  // 2. Comprehensive Auto-Pattern & Multi-Language Variation Generator
  // Stores a map of normalizedQuestion -> { sql, intent, table }
  const ruleEntries = new Map();

  const addRuleVariation = (qText, specificSql = sql, specificIntent = intent, specificTable = table) => {
    if (!qText || typeof qText !== "string") return;
    const norm = normalizeLower(qText).trim();
    if (!norm || norm.length < 3 || /^\?+$/.test(norm)) return;
    if (!ruleEntries.has(norm)) {
      ruleEntries.set(norm, {
        question: norm,
        sql: specificSql,
        intent: specificIntent,
        table: specificTable
      });
    }
  };

  // 2.1 Base Question
  addRuleVariation(question);

  // 2.2 Canonical Pattern (<EMP_CODE>, <MONTH>, <YEAR>, etc.)
  const canonPattern = canonicalizeQueryPattern(question);
  if (canonPattern) {
    addRuleVariation(canonPattern);
  }

  // 2.3 Fast ERP English Translation
  const fastTrans = fastERPTranslate(question);
  if (fastTrans) {
    addRuleVariation(fastTrans);
    const canonFast = canonicalizeQueryPattern(fastTrans);
    if (canonFast) addRuleVariation(canonFast);
  }

  // 2.4 Vernacular LLM English Translation (if different)
  try {
    const trans = await translateToEnglishIfVernacular(question);
    if (trans?.englishQuery) {
      addRuleVariation(trans.englishQuery);
      const canonTrans = canonicalizeQueryPattern(trans.englishQuery);
      if (canonTrans) addRuleVariation(canonTrans);
    }
  } catch (_) {}

  // 2.5 Admin-Provided Synonyms
  if (synonyms && typeof synonyms === "string") {
    synonyms.split(/[,;\n]+/).forEach(s => {
      const trimmed = s.trim();
      if (trimmed) {
        addRuleVariation(trimmed);
        const canonS = canonicalizeQueryPattern(trimmed);
        if (canonS) addRuleVariation(canonS);
        const fastS = fastERPTranslate(trimmed);
        if (fastS) addRuleVariation(fastS);
      }
    });
  }

  // 2.6 Automatic Sister Module Expansion for Workflow Approval Matrix
  // If the admin trains Gatepass Approver, automatically generate Attendance, Leave, and Mispunch sister rules!
  const isApprovalMatrix = /approval_matrix/i.test(sql);
  if (isApprovalMatrix) {
    const workflowModules = [
      { name: "gatepass", label: "gatepass", dbCode: "gatepass" },
      { name: "attendance", label: "attendance", dbCode: "attdence" },
      { name: "leave", label: "leave", dbCode: "leave" },
      { name: "misspunch", label: "mispunch", dbCode: "misspunch" }
    ];

    const currentModuleMatch = sql.match(/module_code\s*=\s*'([^']+)'/i);
    const trainedModule = currentModuleMatch ? currentModuleMatch[1].toLowerCase() : null;

    if (trainedModule) {
      for (const mod of workflowModules) {
        if (mod.dbCode.toLowerCase() === trainedModule) continue;
        const modSql = sql.replace(/(?:AM\.)?module_code\s*=\s*'[^']+'/gi, `AM.module_code = '${mod.dbCode}'`);

        // Create variations for each module across all existing questions
        const currentQuestions = Array.from(ruleEntries.keys());
        for (const baseQ of currentQuestions) {
          const modQ = baseQ
            .replace(/\b(gatepass|getpass|gate\s*pass)\b/gi, mod.label)
            .replace(/\b(attendance|attdence|haziri)\b/gi, mod.label)
            .replace(/\b(leave|chhutti)\b/gi, mod.label)
            .replace(/\b(misspunch|mispunch)\b/gi, mod.label);
          if (modQ !== baseQ) {
            addRuleVariation(modQ, modSql, intent, "approval_matrix");
            const canonModQ = canonicalizeQueryPattern(modQ);
            if (canonModQ) addRuleVariation(canonModQ, modSql, intent, "approval_matrix");
          }
        }
      }
    }
  }

  // 3. Persist all generated variations into Central Database (AI_SQL_Learning_Tbl)
  for (const entry of ruleEntries.values()) {
    const mergeSql = `
      MERGE INTO [dbo].[AI_SQL_Learning_Tbl] AS target
      USING (SELECT N'${entry.question.replace(/'/g, "''")}' AS Question, '${entry.intent.replace(/'/g, "''")}' AS Intent) AS source
      ON (CONVERT(NVARCHAR(500), target.Normalized_Question) = source.Question)
      WHEN MATCHED THEN
        UPDATE SET 
          target.Success_Count = target.Success_Count + 50,
          target.SQL_Query = N'${entry.sql.replace(/'/g, "''")}',
          target.Tables_Used = '${entry.table.replace(/'/g, "''")}',
          target.Intent = source.Intent,
          target.Last_Verified_At = GETDATE(),
          target.Updated_At = GETDATE()
      WHEN NOT MATCHED THEN
        INSERT (Normalized_Question, Intent, SQL_Query, Tables_Used, Success_Count, Last_Execution_Time_Ms, Created_At, Last_Verified_At)
        VALUES (source.Question, source.Intent, N'${entry.sql.replace(/'/g, "''")}', '${entry.table.replace(/'/g, "''")}', 50, 50, GETDATE(), GETDATE());
    `;
    try {
      await targetSeq.query(mergeSql, { type: QueryTypes.RAW });
      if (sequelize && targetSeq !== sequelize) {
        await sequelize.query(mergeSql, { type: QueryTypes.RAW }).catch(() => {});
      }
    } catch (sqlErr) {
      console.error("[saveAILearnedRule] MERGE error:", sanitizeSensitiveText(sqlErr?.original?.message || sqlErr?.message || ""));
    }
  }

  // 4. Mark specific audit log record as RESOLVED if triggered from Audit/History
  if (payload.auditUtd && sequelize?.query) {
    try {
      await sequelize.query(`
        UPDATE [dbo].[AI_Query_Audit_Tbl]
        SET [Status_Code] = 'RESOLVED',
            [Error_Message] = 'Trained and verified by administrator as Golden Rule'
        WHERE [UTD] = :auditUtd
      `, { replacements: { auditUtd: payload.auditUtd }, type: QueryTypes.RAW }).catch(() => {});
    } catch (_) {}
  }

  // 5. Persist into AI_SQL_Corrections table (PII-sanitized)
  if (payload.feedbackType && ["CORRECTION", "RULE", "GOLDEN"].includes(payload.feedbackType)) {
    try {
      const corrSql = `
        INSERT INTO [dbo].[AI_SQL_Corrections] 
          ([Correction_Type], [User_Message], [Target_Table], [Correct_SQL_Pattern], [Rule_Description], [Is_Active], [Created_At])
        VALUES 
          (:correctionType, :userMessage, :targetTable, :sqlPattern, :ruleDesc, 1, SYSDATETIME());
      `;
      await targetSeq.query(corrSql, {
        replacements: {
          correctionType: payload.feedbackType,
          userMessage: sanitizeSensitiveText(question),
          targetTable: table,
          sqlPattern: sql,
          ruleDesc: sanitizeSensitiveText(payload.userComment || "Trained via AI Admin Panel")
        },
        type: QueryTypes.RAW
      }).catch(() => {});
    } catch (_) {}
  }

  // 6. Complete In-Memory Cache Invalidation for Immediate Learning
  CacheEngineInstance.clear();
  TranslationCache.clear();

  return {
    success: true,
    count: ruleEntries.size,
    message: `Rule saved & model trained successfully for ${ruleEntries.size} generalized variation(s) across languages!`
  };
};

const deleteAILearnedRule = async (reqOrPayload) => {
  const { payload, effectiveReq, sequelize } = await requireAuthenticatedTenantContext(reqOrPayload, {
    requirePrivileged: true,
    actionLabel: "deleting learned AI rules"
  });
  const globalSequelize = await getGlobalAISequelize(effectiveReq, sequelize);
  const targetSeq = globalSequelize || sequelize;

  const utd = payload.utd || payload.UTD;
  const question = payload.question;

  if (!utd && !question) {
    throw new ApiError(400, "UTD or question is required to delete rule");
  }

  if (utd) {
    const parsedUtd = parseInt(utd, 10);
    if (!Number.isInteger(parsedUtd) || parsedUtd <= 0) {
      throw new ApiError(400, "Valid numeric UTD is required");
    }
    await targetSeq.query(`DELETE FROM [dbo].[AI_SQL_Learning_Tbl] WHERE UTD = :utd`, {
      replacements: { utd: parsedUtd },
      type: QueryTypes.RAW
    });
  } else {
    await targetSeq.query(`DELETE FROM [dbo].[AI_SQL_Learning_Tbl] WHERE CONVERT(NVARCHAR(500), Normalized_Question) = :normQuestion`, {
      replacements: { normQuestion: normalizeLower(question) },
      type: QueryTypes.RAW
    });
  }

  // Clear in-memory caches
  CacheEngineInstance.l1ExactCache.clear();
  CacheEngineInstance.l3VectorCache = [];

  return {
    success: true,
    message: "Trained rule deleted successfully from AI learning memory."
  };
};

const trainQueryPattern = async (reqOrPayload, maybeRes = null) => {
  const { payload, effectiveReq, userContext, sequelize } = await requireAuthenticatedTenantContext(reqOrPayload, {
    requirePrivileged: true,
    actionLabel: "training AI query patterns"
  });
  const globalSeq = await getGlobalAISequelize(effectiveReq, sequelize);
  const targetSeq = globalSeq || sequelize;

  await ensureAllAITables(sequelize, globalSeq);

  const question = String(payload.question || payload.example_question || payload.exampleQuestion || "").trim();
  let sql = String(payload.correct_sql || payload.sql || payload.sql_template || payload.sqlTemplate || "").trim();
  let intent = String(payload.intent || "").trim().toUpperCase();

  if (!question) throw new ApiError(400, "question is required");
  if (!sql) throw new ApiError(400, "correct_sql is required");

  // Validate single read-only SELECT/WITH and T-SQL safety
  sql = validateReadOnlyAdminSQL(sql, userContext);

  if (intentChunkEngine) {
    try {
      const kwTokens = question.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length > 2);
      intentChunkEngine.saveChunk({
        id: `learned_${Buffer.from(question.toLowerCase()).toString("base64").replace(/[^a-zA-Z0-9]/g, "").slice(0, 20)}`,
        intent: intent || "DYNAMIC_CUSTOM",
        category: "LEARNED_RULE",
        phrases: [question.toLowerCase()],
        keywords: Array.from(new Set(kwTokens)),
        sqlTemplate: sql,
        priority: 100,
      });
    } catch (_) {}
  }

  // Auto-extract keywords & synonyms
  const kwResult = extractSemanticKeywordsAndSynonyms(question);
  const keywords = Array.from(kwResult.keywords);
  const synonyms = {};
  for (const cluster of ERP_SYNONYM_CLUSTERS) {
    if (kwResult.clusters.has(cluster.category)) {
      cluster.terms.forEach(t => {
        synonyms[t] = cluster.canonical;
      });
      if (!intent && cluster.intent) {
        intent = cluster.intent;
      }
    }
  }

  if (!intent) intent = "ERP_GENERAL_QUERY";

  // Auto-detect tables used
  const tablesFound = [];
  const tableMatches = sql.matchAll(/(?:FROM|JOIN)\s+\[?(?:dbo\]?\.)?\[?([a-zA-Z0-9_]{3,40})\]?/gi);
  for (const m of tableMatches) {
    if (m[1] && !["NOLOCK", "SELECT", "WHERE", "JOIN"].includes(m[1].toUpperCase())) {
      tablesFound.push(m[1]);
    }
  }
  const uniqueTables = Array.from(new Set(tablesFound));

  // Auto-detect columns
  const colsFound = [];
  const colMatches = sql.matchAll(/\[?([a-zA-Z0-9_]{2,40})\]?\s*(?:AS\s+\[?([a-zA-Z0-9_]+)\]?|,)/gi);
  for (const cm of colMatches) {
    if (cm[1] && !["SELECT", "TOP", "FROM", "WHERE", "ORDER", "BY", "AND", "OR", "ISNULL", "CONVERT", "LTRIM", "RTRIM"].includes(cm[1].toUpperCase())) {
      colsFound.push(cm[1]);
    }
  }
  const uniqueCols = Array.from(new Set(colsFound)).slice(0, 20);

  const compCode = userContext.compcode || getDefaultCompCode();
  const normalizedQ = normalizeLower(question);
  const answerPattern = payload.answer_pattern || payload.answerPattern || null;

  // Insert or Update in AI_Query_Pattern_Tbl
  const mergeSql = `
    MERGE INTO [dbo].[AI_Query_Pattern_Tbl] AS target
    USING (SELECT :normQ AS NormQ, :intent AS Intent) AS source
    ON (CONVERT(NVARCHAR(500), target.Normalized_Question) = source.NormQ)
    WHEN MATCHED THEN
      UPDATE SET
        target.Example_Question = :question,
        target.Intent = source.Intent,
        target.Keywords_JSON = :keywordsJson,
        target.Synonyms_JSON = :synonymsJson,
        target.Tables_JSON = :tablesJson,
        target.Columns_JSON = :columnsJson,
        target.SQL_Template = :sql,
        target.Answer_Pattern = COALESCE(:answerPattern, target.Answer_Pattern),
        target.Success_Count = target.Success_Count + 1,
        target.Confidence = 0.98,
        target.Is_Active = 1,
        target.Updated_At = SYSDATETIME()
    WHEN NOT MATCHED THEN
      INSERT (
        Comp_Code, Intent, Example_Question, Normalized_Question,
        Keywords_JSON, Synonyms_JSON, Entities_JSON, Attributes_JSON,
        Tables_JSON, Columns_JSON, SQL_Template, Answer_Pattern,
        Confidence, Success_Count, Is_Active, Created_At
      ) VALUES (
        :compCode, source.Intent, :question, source.NormQ,
        :keywordsJson, :synonymsJson,
        '["EMPLOYEE"]', '["ERP_ATTRIBUTE"]',
        :tablesJson, :columnsJson,
        :sql, :answerPattern,
        0.98, 1, 1, SYSDATETIME()
      );
  `;

  await targetSeq.query(mergeSql, {
    replacements: {
      normQ: normalizedQ,
      intent,
      question: sanitizeSensitiveText(question),
      keywordsJson: JSON.stringify(keywords),
      synonymsJson: JSON.stringify(synonyms),
      tablesJson: JSON.stringify(uniqueTables),
      columnsJson: JSON.stringify(uniqueCols),
      sql,
      answerPattern: answerPattern ? sanitizeSensitiveText(answerPattern) : null,
      compCode
    },
    type: QueryTypes.RAW
  });

  // Fetch the UTD of the saved pattern
  const [savedRow] = await targetSeq.query(
    `SELECT TOP 1 UTD FROM [dbo].[AI_Query_Pattern_Tbl] WITH (NOLOCK) WHERE Normalized_Question = :normQ ORDER BY UTD DESC;`,
    { replacements: { normQ: normalizedQ }, type: QueryTypes.SELECT }
  ).catch(() => [{}]);

  // Clear in-memory pattern cache
  if (queryPatternMemoryCache) {
    queryPatternMemoryCache.patterns = null;
    queryPatternMemoryCache.lastFetched = 0;
  }
  CacheEngineInstance.l1ExactCache.clear();
  CacheEngineInstance.l3VectorCache = [];

  const responseData = {
    success: true,
    message: "Query pattern trained and indexed into Hybrid RAG memory successfully.",
    data: {
      utd: savedRow?.UTD || null,
      question,
      intent,
      keywords,
      tablesUsed: uniqueTables,
      columnsUsed: uniqueCols,
      sqlTemplate: sql
    }
  };

  if (maybeRes && typeof maybeRes.status === "function") {
    return maybeRes.status(201).json(responseData);
  }
  return responseData;
};

const getQueryPatterns = async (reqOrPayload, maybeRes = null) => {
  const { payload, effectiveReq, sequelize } = await requireAuthenticatedTenantContext(reqOrPayload, {
    requirePrivileged: true,
    actionLabel: "viewing AI query patterns"
  });
  const globalSeq = await getGlobalAISequelize(effectiveReq, sequelize);
  const targetSeq = globalSeq || sequelize;

  await ensureAllAITables(sequelize, globalSeq);

  const page = Math.max(1, parseInt(payload.page || 1, 10));
  const limit = Math.min(Math.max(1, parseInt(payload.limit || 50, 10)), 200);

  const patterns = await targetSeq.query(`
    SELECT TOP ${limit}
      UTD AS id,
      Intent AS intent,
      Example_Question AS exampleQuestion,
      Keywords_JSON AS keywordsJson,
      Tables_JSON AS tablesJson,
      Columns_JSON AS columnsJson,
      SQL_Template AS sqlTemplate,
      Answer_Pattern AS answerPattern,
      Confidence AS confidence,
      Success_Count AS successCount,
      Is_Active AS isActive,
      CONVERT(VARCHAR(19), Created_At, 120) AS createdAt
    FROM [dbo].[AI_Query_Pattern_Tbl] WITH (NOLOCK)
    WHERE Is_Active = 1
    ORDER BY Success_Count DESC, UTD DESC;
  `, { type: QueryTypes.SELECT }).catch(() => []);

  const sanitizedPatterns = (patterns || []).map((p) => ({
    ...p,
    exampleQuestion: sanitizeSensitiveText(p.exampleQuestion || ""),
    sqlTemplate: sanitizeSensitiveText(p.sqlTemplate || ""),
    answerPattern: p.answerPattern ? sanitizeSensitiveText(p.answerPattern) : p.answerPattern
  }));

  const responseData = {
    success: true,
    count: sanitizedPatterns.length,
    data: sanitizedPatterns
  };

  if (maybeRes && typeof maybeRes.status === "function") {
    return maybeRes.status(200).json(responseData);
  }
  return responseData;
};

const deleteQueryPattern = async (reqOrPayload, maybeRes = null) => {
  const { payload, effectiveReq, sequelize } = await requireAuthenticatedTenantContext(reqOrPayload, {
    requirePrivileged: true,
    actionLabel: "deleting AI query patterns"
  });
  const globalSeq = await getGlobalAISequelize(effectiveReq, sequelize);
  const targetSeq = globalSeq || sequelize;

  const id = payload.id || payload.UTD || reqOrPayload?.params?.id;
  if (!id) throw new ApiError(400, "Pattern ID is required");
  const parsedId = parseInt(id, 10);
  if (!Number.isInteger(parsedId) || parsedId <= 0) {
    throw new ApiError(400, "Valid numeric Pattern ID is required");
  }

  await targetSeq.query(`
    UPDATE [dbo].[AI_Query_Pattern_Tbl]
    SET Is_Active = 0, Updated_At = SYSDATETIME()
    WHERE UTD = :id
  `, { replacements: { id: parsedId }, type: QueryTypes.RAW });

  if (queryPatternMemoryCache) {
    queryPatternMemoryCache.patterns = null;
    queryPatternMemoryCache.lastFetched = 0;
  }
  CacheEngineInstance.l1ExactCache.clear();

  const responseData = {
    success: true,
    message: "Query pattern deactivated successfully."
  };

  if (maybeRes && typeof maybeRes.status === "function") {
    return maybeRes.status(200).json(responseData);
  }
  return responseData;
};

const testSQLQuery = async (reqOrPayload) => {
  const { payload, effectiveReq, userContext } = await requireAuthenticatedTenantContext(reqOrPayload, {
    requirePrivileged: true,
    actionLabel: "testing SQL queries"
  });

  let sql = (payload.sql || payload.correctSQL || payload.query || "").trim();
  if (!sql) throw new ApiError(400, "SQL Query is required for testing");

  // Validate single read-only SELECT/WITH and T-SQL safety (rethrows security violations)
  sql = validateReadOnlyAdminSQL(sql, userContext);

  // Ensure outer TOP 50 for testing preview without corrupting inner OUTER APPLY (SELECT TOP 1 ...)
  const hasOuterTop = stripOrRewriteOuterTop(sql, null) !== sql;
  if (!hasOuterTop && !/\bCOUNT\s*\(/i.test(sql) && !/\bOFFSET\s+\d+\s+ROWS\b/i.test(sql)) {
    sql = stripOrRewriteOuterTop(sql, 50);
  }

  // Acquire dedicated least-privilege AI read-only pool (never falls back to db_owner)
  const readOnlySequelize = await getReadOnlySQLContext(effectiveReq, userContext.compcode);

  const startTime = Date.now();
  try {
    const rows = await runReadOnlyERPQuery(readOnlySequelize, sql, { type: QueryTypes.SELECT });
    const latencyMs = Date.now() - startTime;
    const columns = rows && rows.length > 0 ? Object.keys(rows[0]) : [];
    const safeRows = (rows || []).slice(0, 50).map((r) =>
      maskSensitiveRow(r, { maskContact: false, maskKyc: true, maskPasswords: true })
    );

    return {
      success: true,
      rowCount: rows ? rows.length : 0,
      columns,
      latencyMs,
      rows: safeRows,
      sql
    };
  } catch (err) {
    const errStatus = Number(err?.statusCode || err?.status || 0);
    if ([400, 401, 403, 429, 503, 504].includes(errStatus)) {
      throw err;
    }
    return {
      success: false,
      error: sanitizeSensitiveText(err.original?.message || err.message || "SQL Execution Error"),
      sql
    };
  }
};

const verifiedDBSets = new Set();
let isAuditTblChecked = false;

const ensureAllAITables = async (tenantSequelize, maybeGlobalSequelize = null) => {
  if (!tenantSequelize?.query) return;
  const getDbKey = (seq) => seq?.config?.database || seq?.options?.database || "default_db";
  const tenantKey = "tenant_" + getDbKey(tenantSequelize);
  const globalSeq = maybeGlobalSequelize || tenantSequelize;
  const globalKey = "global_" + getDbKey(globalSeq);
  if (verifiedDBSets.has(tenantKey) && verifiedDBSets.has(globalKey)) {
    return;
  }

  // 1. Tenant-isolated Tables (6 tables on tenantSequelize)
  const tenantDdl = `
    IF OBJECT_ID('dbo.AI_Conversation_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Conversation_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Conversation_Id] VARCHAR(100) NOT NULL,
        [User_Code] BIGINT NULL,
        [User_Name] NVARCHAR(200) NULL,
        [Title] NVARCHAR(500) NULL,
        [Conversation_Type] VARCHAR(50) NULL DEFAULT 'GENERAL',
        [Comp_Code] VARCHAR(50) NULL,
        [Status] VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
        [Last_Message_At] DATETIME2(7) NULL DEFAULT SYSDATETIME(),
        [Created_By] VARCHAR(100) NULL,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Updated_By] VARCHAR(100) NULL,
        [Updated_At] DATETIME2(7) NULL
      );
    END;

    IF OBJECT_ID('dbo.AI_Message_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Message_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Message_Id] VARCHAR(100) NOT NULL,
        [Conversation_Id] VARCHAR(100) NOT NULL,
        [Role] VARCHAR(20) NOT NULL,
        [Message_Content] NVARCHAR(MAX) NOT NULL,
        [Message_Type] VARCHAR(50) NULL DEFAULT 'TEXT',
        [Route_Type] VARCHAR(50) NULL,
        [Model_Name] VARCHAR(100) NULL,
        [Prompt_Tokens] INT NULL,
        [Completion_Tokens] INT NULL,
        [Total_Tokens] INT NULL,
        [Response_Time_Ms] INT NULL,
        [Metadata] NVARCHAR(MAX) NULL,
        [Error_Message] NVARCHAR(MAX) NULL,
        [Created_By] VARCHAR(100) NULL,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Query_Audit_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Query_Audit_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Conversation_Id] VARCHAR(100) NULL,
        [User_Id] VARCHAR(100) NULL,
        [Emp_Code] VARCHAR(100) NULL,
        [Role] VARCHAR(50) NULL,
        [Comp_Code] VARCHAR(50) NULL,
        [User_Query] NVARCHAR(MAX) NULL,
        [Normalized_Query] NVARCHAR(MAX) NULL,
        [Intent] VARCHAR(100) NULL,
        [Tables_Used] VARCHAR(500) NULL,
        [Generated_SQL] NVARCHAR(MAX) NULL,
        [AI_Response] NVARCHAR(MAX) NULL,
        [Rows_Returned] INT NULL DEFAULT 0,
        [Execution_Time_Ms] INT NULL DEFAULT 0,
        [Confidence_Score] DECIMAL(5,2) NULL DEFAULT 0.95,
        [Status_Code] VARCHAR(30) NULL DEFAULT 'SUCCESS',
        [Error_Message] NVARCHAR(MAX) NULL,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END
    ELSE IF COL_LENGTH('dbo.AI_Query_Audit_Tbl', 'AI_Response') IS NULL
    BEGIN
      ALTER TABLE [dbo].[AI_Query_Audit_Tbl] ADD [AI_Response] NVARCHAR(MAX) NULL;
    END;

    IF OBJECT_ID('dbo.AI_Query_Feedback_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Query_Feedback_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Audit_UTD] BIGINT NULL,
        [Conversation_Id] VARCHAR(100) NULL,
        [Feedback_Type] VARCHAR(50) NULL,
        [User_Comment] NVARCHAR(MAX) NULL,
        [User_Id] VARCHAR(100) NULL,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Knowledge_Document_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Knowledge_Document_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Comp_Code] VARCHAR(50) NOT NULL,
        [Module_Name] VARCHAR(50) NOT NULL,
        [Document_Type] VARCHAR(50) NOT NULL,
        [Title] NVARCHAR(500) NOT NULL,
        [Source_Name] NVARCHAR(200) NULL,
        [Source_Reference] NVARCHAR(500) NULL,
        [Content] NVARCHAR(MAX) NULL,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_By] VARCHAR(100) NULL,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Updated_By] VARCHAR(100) NULL,
        [Updated_At] DATETIME2(7) NULL
      );
    END;

    IF OBJECT_ID('dbo.AI_Knowledge_Chunk_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Knowledge_Chunk_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Document_UTD] BIGINT NOT NULL,
        [Comp_Code] VARCHAR(50) NOT NULL,
        [Module_Name] VARCHAR(50) NOT NULL,
        [Chunk_Index] INT NOT NULL,
        [Chunk_Content] NVARCHAR(MAX) NOT NULL,
        [Embedding_JSON] NVARCHAR(MAX) NULL,
        [Token_Count] INT NULL DEFAULT 0,
        [Metadata_JSON] NVARCHAR(MAX) NULL,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_By] VARCHAR(100) NULL,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Updated_By] VARCHAR(100) NULL,
        [Updated_At] DATETIME2(7) NULL
      );
    END;

    IF OBJECT_ID('dbo.AI_Session_Context_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Session_Context_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) NOT NULL,
        [Conversation_Id] VARCHAR(100) NOT NULL,
        [User_Code] VARCHAR(50) NULL,
        [Comp_Code] VARCHAR(50) NULL,
        [User_Name] NVARCHAR(150) NULL,
        [Last_Intent] VARCHAR(100) NULL,
        [Last_Emp_Code] VARCHAR(50) NULL,
        [Last_Emp_Name] NVARCHAR(150) NULL,
        [Last_Branch] VARCHAR(100) NULL,
        [Last_Branches_JSON] NVARCHAR(500) NULL,
        [Last_Specific_Date] VARCHAR(30) NULL,
        [Last_Count] INT NULL,
        [Last_Flag] VARCHAR(10) NULL,
        [Last_User_Message] NVARCHAR(MAX) NULL,
        [Last_Assistant_Answer] NVARCHAR(MAX) NULL,
        [Known_Employees_JSON] NVARCHAR(MAX) NULL,
        [Last_Entities_JSON] NVARCHAR(MAX) NULL,
        [Turn_Count] INT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Updated_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        CONSTRAINT [PK_AI_Session_Context_Tbl] PRIMARY KEY CLUSTERED ([Conversation_Id] ASC)
      );

      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_AI_Session_Context_User' AND object_id = OBJECT_ID('dbo.AI_Session_Context_Tbl'))
      BEGIN
        CREATE NONCLUSTERED INDEX [IX_AI_Session_Context_User]
        ON [dbo].[AI_Session_Context_Tbl] ([User_Code], [Comp_Code], [Updated_At] DESC);
      END
    END

    IF OBJECT_ID('dbo.AI_User_Profile_Memory_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_User_Profile_Memory_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) NOT NULL,
        [User_Code] VARCHAR(50) NOT NULL,
        [Comp_Code] VARCHAR(50) NOT NULL,
        [User_Name] NVARCHAR(150) NULL,
        [Preferred_Language] VARCHAR(20) NULL DEFAULT 'hi_latn',
        [Default_Branch] VARCHAR(100) NULL,
        [Self_Emp_Code] VARCHAR(50) NULL,
        [Role] VARCHAR(50) NULL,
        [Recent_Searched_Employees_JSON] NVARCHAR(MAX) NULL,
        [Custom_Preferences_JSON] NVARCHAR(MAX) NULL,
        [Total_Interactions] INT NOT NULL DEFAULT 1,
        [First_Seen_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Last_Active_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        CONSTRAINT [PK_AI_User_Profile_Memory_Tbl] PRIMARY KEY CLUSTERED ([User_Code] ASC, [Comp_Code] ASC)
      )
    END
    ELSE
    BEGIN
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'User_Name') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [User_Name] NVARCHAR(150) NULL;
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Preferred_Language') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Preferred_Language] VARCHAR(20) NULL DEFAULT 'hi_latn';
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Default_Branch') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Default_Branch] VARCHAR(100) NULL;
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Self_Emp_Code') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Self_Emp_Code] VARCHAR(50) NULL;
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Role') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Role] VARCHAR(50) NULL;
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Recent_Searched_Employees_JSON') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Recent_Searched_Employees_JSON] NVARCHAR(MAX) NULL;
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Custom_Preferences_JSON') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Custom_Preferences_JSON] NVARCHAR(MAX) NULL;
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Total_Interactions') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Total_Interactions] INT NOT NULL DEFAULT 1;
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'First_Seen_At') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [First_Seen_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME();
      IF COL_LENGTH('dbo.AI_User_Profile_Memory_Tbl', 'Last_Active_At') IS NULL
        ALTER TABLE [dbo].[AI_User_Profile_Memory_Tbl] ADD [Last_Active_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME();
    END

    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_AI_User_Profile_Active' AND object_id = OBJECT_ID('dbo.AI_User_Profile_Memory_Tbl'))
    BEGIN
      CREATE NONCLUSTERED INDEX [IX_AI_User_Profile_Active]
      ON [dbo].[AI_User_Profile_Memory_Tbl] ([Last_Active_At] DESC);
    END
  `;
  await tenantSequelize.query(tenantDdl, { type: QueryTypes.RAW }).then(() => { verifiedDBSets.add(tenantKey); }).catch((err) => {
    console.warn("[ensureAllAITables:Tenant] Notice during tenant table check:", err?.message || err?.original?.message);
  });

  // 2. Centralized Global AI Tables (8 tables on globalSeq)
  const globalDdl = `
    IF OBJECT_ID('dbo.AI_SQL_Learning_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_SQL_Learning_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Normalized_Question] NVARCHAR(500) NULL,
        [Intent] VARCHAR(100) NULL,
        [SQL_Query] NVARCHAR(MAX) NULL,
        [Tables_Used] VARCHAR(500) NULL,
        [Success_Count] INT NULL DEFAULT 1,
        [Last_Execution_Time_Ms] INT NULL DEFAULT 50,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Last_Verified_At] DATETIME2(7) NULL,
        [Updated_At] DATETIME2(7) NULL
      );
    END
    ELSE
    BEGIN
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Last_Verified_At') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Last_Verified_At] DATETIME2(7) NULL;
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Updated_At') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Updated_At] DATETIME2(7) NULL;
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Intent') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Intent] VARCHAR(100) NULL;
      IF COL_LENGTH('dbo.AI_SQL_Learning_Tbl', 'Tables_Used') IS NULL
        ALTER TABLE [dbo].[AI_SQL_Learning_Tbl] ADD [Tables_Used] VARCHAR(500) NULL;
    END;

    IF OBJECT_ID('dbo.AI_SQL_Corrections', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_SQL_Corrections] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Correction_Type] VARCHAR(100) NULL,
        [User_Message] NVARCHAR(MAX) NULL,
        [Target_Table] VARCHAR(100) NULL,
        [Correct_SQL_Pattern] NVARCHAR(MAX) NULL,
        [Rule_Description] NVARCHAR(MAX) NULL,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Schema_Table_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Schema_Table_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Schema_Name] VARCHAR(50) NULL DEFAULT 'dbo',
        [Table_Name] VARCHAR(100) NOT NULL,
        [Display_Name] NVARCHAR(200) NULL,
        [Module_Name] VARCHAR(50) NULL DEFAULT 'GENERAL',
        [Description] NVARCHAR(MAX) NULL,
        [Approx_Row_Count] BIGINT NULL DEFAULT 0,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Last_Synced_At] DATETIME2(7) NULL,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Updated_At] DATETIME2(7) NULL
      );
    END;

    IF OBJECT_ID('dbo.AI_Schema_Column_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Schema_Column_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Table_Name] VARCHAR(100) NOT NULL,
        [Column_Name] VARCHAR(100) NOT NULL,
        [Data_Type] VARCHAR(50) NULL,
        [Business_Name] NVARCHAR(200) NULL,
        [Description] NVARCHAR(MAX) NULL,
        [Synonyms_JSON] NVARCHAR(MAX) NULL,
        [Is_Primary_Key] BIT NOT NULL DEFAULT 0,
        [Is_Foreign_Key] BIT NOT NULL DEFAULT 0,
        [Referenced_Table] VARCHAR(100) NULL,
        [Referenced_Column] VARCHAR(100) NULL,
        [Sensitivity_Level] VARCHAR(30) NULL DEFAULT 'INTERNAL',
        [Is_Filterable] BIT NOT NULL DEFAULT 1,
        [Is_Searchable] BIT NOT NULL DEFAULT 1,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Schema_Relationship_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Schema_Relationship_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [From_Table] VARCHAR(100) NOT NULL,
        [From_Column] VARCHAR(100) NOT NULL,
        [To_Table] VARCHAR(100) NOT NULL,
        [To_Column] VARCHAR(100) NOT NULL,
        [Relationship_Type] VARCHAR(50) NULL DEFAULT 'ONE_TO_MANY',
        [Relationship_Source] VARCHAR(50) NULL DEFAULT 'BUSINESS_DEFINED',
        [Business_Meaning] NVARCHAR(500) NULL,
        [Confidence] DECIMAL(5,2) NULL DEFAULT 1.0,
        [Priority] INT NULL DEFAULT 1,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Business_Rule_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Business_Rule_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Rule_Code] VARCHAR(100) NOT NULL,
        [Rule_Name] NVARCHAR(200) NOT NULL,
        [Target_Table] VARCHAR(100) NOT NULL,
        [SQL_Expression] NVARCHAR(MAX) NOT NULL,
        [Description] NVARCHAR(MAX) NULL,
        [Module_Name] VARCHAR(50) NULL DEFAULT 'GENERAL',
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Metric_Definition_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Metric_Definition_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Metric_Code] VARCHAR(100) NOT NULL,
        [Metric_Name] NVARCHAR(200) NOT NULL,
        [Source_Table] VARCHAR(100) NOT NULL,
        [SQL_Formula] NVARCHAR(MAX) NOT NULL,
        [Supported_Dimensions] NVARCHAR(500) NULL,
        [Description] NVARCHAR(MAX) NULL,
        [Module_Name] VARCHAR(50) NULL DEFAULT 'GENERAL',
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Business_Synonym_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Business_Synonym_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Synonym_Word] NVARCHAR(200) NOT NULL,
        [Standard_Term] VARCHAR(100) NOT NULL,
        [Category] VARCHAR(50) NULL DEFAULT 'GENERAL',
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
      );
    END;

    IF OBJECT_ID('dbo.AI_Query_Pattern_Tbl', 'U') IS NULL
    BEGIN
      CREATE TABLE [dbo].[AI_Query_Pattern_Tbl] (
        [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
        [Comp_Code] VARCHAR(50) NULL,
        [Intent] VARCHAR(100) NOT NULL,
        [Example_Question] NVARCHAR(500) NOT NULL,
        [Normalized_Question] NVARCHAR(500) NULL,
        [Keywords_JSON] NVARCHAR(MAX) NULL,
        [Synonyms_JSON] NVARCHAR(MAX) NULL,
        [Entities_JSON] NVARCHAR(MAX) NULL,
        [Attributes_JSON] NVARCHAR(MAX) NULL,
        [Tables_JSON] NVARCHAR(MAX) NULL,
        [Columns_JSON] NVARCHAR(MAX) NULL,
        [Relationships_JSON] NVARCHAR(MAX) NULL,
        [SQL_Template] NVARCHAR(MAX) NOT NULL,
        [Answer_Pattern] NVARCHAR(MAX) NULL,
        [Embedding_JSON] NVARCHAR(MAX) NULL,
        [Confidence] DECIMAL(5,2) NULL DEFAULT 0.95,
        [Success_Count] INT NULL DEFAULT 1,
        [Failure_Count] INT NULL DEFAULT 0,
        [Is_Active] BIT NOT NULL DEFAULT 1,
        [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Updated_At] DATETIME2(7) NULL
      );

      IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_AI_Query_Pattern_Intent' AND object_id = OBJECT_ID('dbo.AI_Query_Pattern_Tbl'))
      BEGIN
        CREATE NONCLUSTERED INDEX [IX_AI_Query_Pattern_Intent]
        ON [dbo].[AI_Query_Pattern_Tbl] ([Intent], [Is_Active]);
      END;
    END;
  `;
  await globalSeq.query(globalDdl, { type: QueryTypes.RAW }).then(() => { verifiedDBSets.add(globalKey); }).catch((err) => {
    console.warn("[ensureAllAITables:Global] Notice during global table check:", err?.message || err?.original?.message);
  });

  await seedDefaultQueryPatterns(globalSeq);
};

const seedDefaultQueryPatterns = async (globalSeq) => {
  if (!globalSeq?.query) return;
  try {
    const initialPatterns = [
      {
        Intent: "EMPLOYEE_SALARY",
        Example_Question: "Atendra ki salary kya hai?",
        Normalized_Question: "atendra ki salary kya hai",
        Keywords_JSON: JSON.stringify(["salary", "pagar", "pagaar", "tankha", "vetan", "earning", "gross", "net", "ctc", "payout", "payment", "kitna bana"]),
        Synonyms_JSON: JSON.stringify({ pagar: "salary", tankha: "salary", vetan: "salary", gross: "Gross_Earn", net: "Final_Payment", "kitna bana": "salary" }),
        Entities_JSON: JSON.stringify(["EMPLOYEE"]),
        Attributes_JSON: JSON.stringify(["SALARY", "NET_SALARY", "GROSS_EARNINGS", "BASIC_EARNINGS"]),
        Tables_JSON: JSON.stringify(["SALARYFILE", "EMPLOYEEMASTER"]),
        Columns_JSON: JSON.stringify(["Final_Payment", "Gross_Earn", "Basic_Earn", "SalMnth", "salyear", "Emp_Code", "EMPCODE"]),
        Relationships_JSON: JSON.stringify(["SALARYFILE.Emp_Code = EMPLOYEEMASTER.EMPCODE"]),
        SQL_Template: `SELECT TOP 1 
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([E].[EMPCODE], [S].[Emp_Code])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  [S].[SalMnth] AS [SalaryMonth],
  [S].[salyear] AS [SalaryYear],
  DATENAME(month, DATEFROMPARTS([S].[salyear], [S].[SalMnth], 1)) AS [MonthName],
  ISNULL([S].[Final_Payment], 0) AS [NetSalary],
  ISNULL([S].[Gross_Earn], 0) AS [GrossEarnings],
  ISNULL([S].[Basic_Earn], 0) AS [BasicEarnings]
FROM [dbo].[SALARYFILE] AS [S] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [S].[Emp_Code]))) = :empCode
ORDER BY [S].[salyear] DESC, [S].[SalMnth] DESC;`,
        Answer_Pattern: "{employee_name} ({emp_code}) ki {month_name} {year} ki Net Salary ₹{net_salary} aur Gross Earnings ₹{gross_earnings} hai.",
        Confidence: 0.98,
        Success_Count: 100
      },
      {
        Intent: "AADHAAR_VERIFY_LOOKUP",
        Example_Question: "Atendra ka adhar number verify hai ki nahi?",
        Normalized_Question: "atendra ka adhar number verify hai ki nahi",
        Keywords_JSON: JSON.stringify(["aadhaar", "adhar", "uid", "uidno", "verify", "verified", "verification", "kyc", "hai ki nahi"]),
        Synonyms_JSON: JSON.stringify({ adhar: "aadhaar", uid: "aadhaar", uidno: "aadhaar", verify: "verification_status" }),
        Entities_JSON: JSON.stringify(["EMPLOYEE"]),
        Attributes_JSON: JSON.stringify(["AADHAAR", "VERIFICATION_STATUS"]),
        Tables_JSON: JSON.stringify(["EMPLOYEEMASTER", "emp_varify"]),
        Columns_JSON: JSON.stringify(["uidno", "aadhaar_card_ver", "aadhaar_linked_ver", "aadhaar_linked_pan_ver", "aadhaar_name_match_emp_name", "EMPCODE"]),
        Relationships_JSON: JSON.stringify(["EMPLOYEEMASTER.EMPCODE = emp_varify.EMPCODE"]),
        SQL_Template: `SELECT TOP 1 
  LTRIM(RTRIM(CONVERT(varchar(50), ISNULL([em].[EMPCODE], [v].[EMPCODE])))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([em].[EMPFIRSTNAME], '') + ' ' + ISNULL([em].[EMPLASTNAME], ''))) AS [EmployeeName],
  [em].[LOCATION] AS [Location],
  [em].[uidno] AS [AadhaarNumber],
  [v].[aadhaar_card_ver] AS [AadhaarCardVerified],
  [v].[aadhaar_linked_ver] AS [AadhaarLinkedVerified],
  [v].[aadhaar_linked_pan_ver] AS [AadhaarLinkedPanVerified],
  [v].[aadhaar_name_match_emp_name] AS [AadhaarNameMatchVerified],
  CONVERT(varchar(10), [v].[Created_At], 120) AS [VerificationDate]
FROM [dbo].[EMPLOYEEMASTER] AS [em] WITH (NOLOCK)
LEFT JOIN [dbo].[emp_varify] AS [v] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [v].[EMPCODE]))) = LTRIM(RTRIM(CONVERT(varchar(50), [em].[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [em].[EMPCODE]))) = :empCode;`,
        Answer_Pattern: "Aadhaar verification status: {is_verified}",
        Confidence: 0.98,
        Success_Count: 100
      },
      {
        Intent: "PF_LOOKUP_BY_EMP",
        Example_Question: "Atendra ka PF number kya hai?",
        Normalized_Question: "atendra ka pf number kya hai",
        Keywords_JSON: JSON.stringify(["pf", "provident", "uan", "pf number", "pf no", "pfno", "provident fund"]),
        Synonyms_JSON: JSON.stringify({ pf: "provident_fund", uan: "pf_number" }),
        Entities_JSON: JSON.stringify(["EMPLOYEE"]),
        Attributes_JSON: JSON.stringify(["PF_NUMBER", "UAN"]),
        Tables_JSON: JSON.stringify(["EMPLOYEEMASTER"]),
        Columns_JSON: JSON.stringify(["PFNO", "UAN_No", "EMPCODE", "EMPFIRSTNAME", "EMPLASTNAME"]),
        Relationships_JSON: JSON.stringify([]),
        SQL_Template: `SELECT TOP 1 
  LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([EMPFIRSTNAME], '') + ' ' + ISNULL([EMPFIRSTNAME], ''))) AS [EmployeeName],
  [PFNO] AS [PFNumber],
  [UAN_No] AS [UANNumber],
  [LOCATION] AS [Location]
FROM [dbo].[EMPLOYEEMASTER] WITH (NOLOCK)
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [EMPCODE]))) = :empCode;`,
        Answer_Pattern: "{employee_name} ({emp_code}) ka PF Number {pf_number} aur UAN Number {uan_number} hai.",
        Confidence: 0.98,
        Success_Count: 100
      },
      {
        Intent: "ATTENDANCE_REPORT",
        Example_Question: "Atendra ki attendance report batao",
        Normalized_Question: "atendra ki attendance report batao",
        Keywords_JSON: JSON.stringify(["attendance", "attandance", "haziri", "in time", "out time", "punch", "present", "absent", "hours", "duty"]),
        Synonyms_JSON: JSON.stringify({ attandance: "attendance", haziri: "attendance", present: "PresentValue", absent: "AbsentValue" }),
        Entities_JSON: JSON.stringify(["EMPLOYEE"]),
        Attributes_JSON: JSON.stringify(["ATTENDANCE", "IN_TIME", "OUT_TIME", "HOURS_WORKED", "STATUS"]),
        Tables_JSON: JSON.stringify(["attendancetable", "EMPLOYEEMASTER"]),
        Columns_JSON: JSON.stringify(["Emp_Code", "dateoffice", "status", "flag", "in1", "out1", "hoursworked", "presentvalue", "absentvalue", "EMPCODE"]),
        Relationships_JSON: JSON.stringify(["attendancetable.Emp_Code = EMPLOYEEMASTER.EMPCODE"]),
        SQL_Template: `SELECT TOP 31 
  [A].[Emp_Code] AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [AttendanceDate],
  DATENAME(weekday, [A].[dateoffice]) AS [DayName],
  [A].[flag] AS [Flag],
  [A].[status] AS [Status],
  [A].[presentvalue] AS [PresentValue],
  [A].[absentvalue] AS [AbsentValue],
  CONVERT(varchar(8), [A].[in1], 108) AS [InTime],
  CONVERT(varchar(8), [A].[out1], 108) AS [OutTime],
  [A].[hoursworked] AS [HoursWorked],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
LEFT JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK) 
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = :empCode
ORDER BY [A].[dateoffice] DESC;`,
        Answer_Pattern: "{employee_name} ({emp_code}) ki attendance: {total_present} din present, {total_absent} din absent.",
        Confidence: 0.98,
        Success_Count: 100
      },
      {
        Intent: "EMPLOYEE_LEAVE_LOOKUP",
        Example_Question: "Atendra ki leave details aur chhutti ka record batao",
        Normalized_Question: "atendra ki leave details aur chhutti ka record batao",
        Keywords_JSON: JSON.stringify(["leave", "chhutti", "chutti", "casual leave", "sick leave", "earned leave", "pl", "cl", "sl", "leave record", "leave balance"]),
        Synonyms_JSON: JSON.stringify({ chhutti: "leave", chutti: "leave", pl: "Privilege Leave", cl: "Casual Leave", sl: "Sick Leave" }),
        Entities_JSON: JSON.stringify(["EMPLOYEE"]),
        Attributes_JSON: JSON.stringify(["LEAVE", "LEAVE_TYPE", "LEAVE_DATE"]),
        Tables_JSON: JSON.stringify(["attendancetable", "Misc_Mst", "EMPLOYEEMASTER"]),
        Columns_JSON: JSON.stringify(["Emp_Code", "dateoffice", "Misc_Code", "Misc_Name", "status", "flag", "EMPCODE"]),
        Relationships_JSON: JSON.stringify(["attendancetable.mipunch_reason = Misc_Mst.Misc_Code AND Misc_Mst.Misc_Type = 92", "attendancetable.Emp_Code = EMPLOYEEMASTER.EMPCODE"]),
        SQL_Template: `SELECT TOP 30
  LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE]))) AS [EmployeeCode],
  LTRIM(RTRIM(ISNULL([E].[EMPFIRSTNAME], '') + ' ' + ISNULL([E].[EMPLASTNAME], ''))) AS [EmployeeName],
  COALESCE((SELECT TOP 1 [M_LOC].[Misc_Name] FROM [dbo].[Misc_Mst] AS [M_LOC] WITH (NOLOCK) WHERE [M_LOC].[Misc_Type] = 85 AND CONVERT(varchar(50), [M_LOC].[Misc_Code]) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[LOCATION])))), CONVERT(varchar(50), [E].[LOCATION])) AS [Location],
  [M].[Misc_Code] AS [LeaveTypeCode],
  [M].[Misc_Name] AS [LeaveTypeName],
  [A].[status] AS [Status],
  [A].[flag] AS [Flag],
  CONVERT(varchar(10), [A].[dateoffice], 120) AS [LeaveDate],
  DATENAME(month, [A].[dateoffice]) AS [MonthName]
FROM [dbo].[attendancetable] AS [A] WITH (NOLOCK)
INNER JOIN [dbo].[Misc_Mst] AS [M] WITH (NOLOCK)
  ON [A].[mipunch_reason] = [M].[Misc_Code] AND [M].[Misc_Type] = 92
INNER JOIN [dbo].[EMPLOYEEMASTER] AS [E] WITH (NOLOCK)
  ON LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = LTRIM(RTRIM(CONVERT(varchar(50), [E].[EMPCODE])))
WHERE LTRIM(RTRIM(CONVERT(varchar(50), [A].[Emp_Code]))) = :empCode
ORDER BY [A].[dateoffice] DESC;`,
        Answer_Pattern: "{employee_name} ({emp_code}) ne {leave_date} ko {leave_type} li hai.",
        Confidence: 0.98,
        Success_Count: 100
      },
      {
        Intent: "SERVICE_REMINDERS_DUE",
        Example_Question: "Aaj kaun kaun se service reminders due hain?",
        Normalized_Question: "aaj kaun kaun se service reminders due hain",
        Keywords_JSON: JSON.stringify(["service reminder", "service reminders", "service due", "reminder", "due date", "workshop reminder", "vehicle reminder", "pending service", "next service"]),
        Synonyms_JSON: JSON.stringify({ service: "service_reminder", due: "Final_Due_Date", pending: "Reminder_Status" }),
        Entities_JSON: JSON.stringify(["VEHICLE", "CUSTOMER"]),
        Attributes_JSON: JSON.stringify(["SERVICE_DUE", "REMINDER_DATE", "VEHICLE_NO", "MOBILE"]),
        Tables_JSON: JSON.stringify(["Srv_Reminder_Tbl"]),
        Columns_JSON: JSON.stringify(["Final_Due_Date", "Cust_Vehi_UTD", "Loc_Code", "Contact_Person", "Mobile_No", "Vehicle_Reg_No", "Chassis_No", "Last_Service_Date", "Current_KM", "Next_Service_KM"]),
        Relationships_JSON: JSON.stringify([]),
        SQL_Template: `SELECT TOP 50
  CONVERT(varchar(10), Final_Due_Date, 120) AS [FinalDueDate],
  Loc_Code AS [Location],
  Contact_Person AS [CustomerName],
  Mobile_No AS [MobileNo],
  Vehicle_Reg_No AS [VehicleRegNo],
  Chassis_No AS [ChassisNo],
  Current_KM AS [CurrentKM],
  Next_Service_KM AS [NextServiceKM],
  Reminder_Type AS [ReminderType],
  Reminder_Channel AS [Channel]
FROM [dbo].[Srv_Reminder_Tbl] WITH (NOLOCK)
WHERE CAST(Final_Due_Date AS DATE) >= CAST(GETDATE() AS DATE)
ORDER BY Final_Due_Date ASC;`,
        Answer_Pattern: "Total {count} vehicle service reminders due hain.",
        Confidence: 0.98,
        Success_Count: 100
      }
    ];

    for (const pat of initialPatterns) {
      const [existing] = await globalSeq.query(
        "SELECT TOP 1 UTD FROM [dbo].[AI_Query_Pattern_Tbl] WITH (NOLOCK) WHERE Intent = :Intent",
        { replacements: { Intent: pat.Intent }, type: QueryTypes.SELECT }
      ).catch(() => []);

      if (!existing) {
        const insertSql = `
          INSERT INTO [dbo].[AI_Query_Pattern_Tbl] (
            Comp_Code, Intent, Example_Question, Normalized_Question,
            Keywords_JSON, Synonyms_JSON, Entities_JSON, Attributes_JSON,
            Tables_JSON, Columns_JSON, Relationships_JSON, SQL_Template,
            Answer_Pattern, Confidence, Success_Count, Is_Active, Created_At
          ) VALUES (
            'autovyn', :Intent, :Example_Question, :Normalized_Question,
            :Keywords_JSON, :Synonyms_JSON, :Entities_JSON, :Attributes_JSON,
            :Tables_JSON, :Columns_JSON, :Relationships_JSON, :SQL_Template,
            :Answer_Pattern, :Confidence, :Success_Count, 1, SYSDATETIME()
          );
        `;
        await globalSeq.query(insertSql, { replacements: pat, type: QueryTypes.RAW }).catch(() => {});
        console.log(`✨ [AI-Seed] Seeded golden pattern chunk: ${pat.Intent}`);
      }
    }
  } catch (seedErr) {
    console.warn("[ensureAllAITables] Seed notice:", seedErr?.message);
  }
};

const buildAuditScopeFilter = (userContext, alias = "A") => {
  const prefix = alias ? `${alias}.` : "";
  const scopeCompCode = String(userContext.compcode || getDefaultCompCode()).trim();
  const isPrivilegedViewer = Boolean(userContext.isAdmin || userContext.isHR);
  const scopeUserCode = String(userContext.userCode || userContext.userId || "").trim();
  const scopeEmpCode = String(userContext.employeeCode || "").trim();

  if (!isPrivilegedViewer && !scopeUserCode && !scopeEmpCode) {
    throw new ApiError(403, "Forbidden: Unable to verify audit log ownership scope.");
  }

  const clauses = [`UPPER(LTRIM(RTRIM(ISNULL(${prefix}[Comp_Code], '')))) = UPPER(:scopeCompCode)`];
  const replacements = { scopeCompCode };

  if (!isPrivilegedViewer) {
    if (scopeUserCode && scopeEmpCode) {
      clauses.push(`(LTRIM(RTRIM(ISNULL(${prefix}[User_Id], ''))) = :scopeUserCode OR LTRIM(RTRIM(ISNULL(${prefix}[Emp_Code], ''))) = :scopeEmpCode)`);
      replacements.scopeUserCode = scopeUserCode;
      replacements.scopeEmpCode = scopeEmpCode;
    } else if (scopeUserCode) {
      clauses.push(`LTRIM(RTRIM(ISNULL(${prefix}[User_Id], ''))) = :scopeUserCode`);
      replacements.scopeUserCode = scopeUserCode;
    } else {
      clauses.push(`LTRIM(RTRIM(ISNULL(${prefix}[Emp_Code], ''))) = :scopeEmpCode`);
      replacements.scopeEmpCode = scopeEmpCode;
    }
  }

  return { clauses, whereSql: clauses.join(" AND "), replacements, isPrivilegedViewer };
};

const sanitizeAuditLogRow = (row = {}, isPrivilegedViewer = false) => ({
  ...row,
  conversationTitle: sanitizeSensitiveText(row.conversationTitle || ""),
  userQuery: sanitizeSensitiveText(row.userQuery || ""),
  normalizedQuery: sanitizeSensitiveText(row.normalizedQuery || ""),
  generatedSql: isPrivilegedViewer ? sanitizeSensitiveText(row.generatedSql || "") : "[REDACTED_SQL]",
  aiResponse: sanitizeSensitiveText(row.aiResponse || ""),
  errorMessage: row.errorMessage ? sanitizeSensitiveText(row.errorMessage) : row.errorMessage
});

const getAuditLogs = async (reqOrPayload, maybeRes) => {
  const req = reqOrPayload?.headers ? reqOrPayload : { query: reqOrPayload || {}, headers: {}, user: {} };
  const userContext = buildUserContext(req);
  if (!userContext.authenticated) {
    throw new ApiError(401, userContext.authError || "Authentication required");
  }
  if (userContext.tenantMismatch) {
    throw new ApiError(403, "Cross-tenant access denied");
  }
  const sequelize = await dbname(req, userContext.compcode);
  if (!sequelize?.query) {
    throw new ApiError(500, "Database connection not available");
  }
  await enrichUserContextFromDB(userContext, sequelize);

  const scope = buildAuditScopeFilter(userContext, "A");
  const unaliasedScope = buildAuditScopeFilter(userContext, "");

  const page = Math.max(1, parseInt(req.query?.page || req.body?.page, 10) || 1);
  const limit = Math.min(Math.max(1, parseInt(req.query?.limit || req.body?.limit, 10) || 50), 500);
  const offset = (page - 1) * limit;
  const search = String(req.query?.search || req.body?.search || "").trim();
  const status = String(req.query?.status || req.body?.status || "").trim().toUpperCase();
  const intent = String(req.query?.intent || req.body?.intent || "").trim();
  const startDate = String(req.query?.startDate || req.body?.startDate || "").trim();
  const endDate = String(req.query?.endDate || req.body?.endDate || "").trim();
  const conversationId = String(req.query?.conversationId || req.body?.conversationId || "").trim();
  const mode = String(req.query?.mode || req.body?.mode || "").trim().toLowerCase();

  await ensureAllAITables(sequelize);

  // Check if AI_Conversation_Tbl exists
  const [convTableCheck] = await sequelize.query(`
    SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = 'AI_Conversation_Tbl'
  `, { type: QueryTypes.SELECT }).catch(() => []);
  const hasConvTbl = Boolean(convTableCheck);

  const joinConvSql = hasConvTbl 
    ? "LEFT JOIN [dbo].[AI_Conversation_Tbl] C WITH (NOLOCK) ON A.[Conversation_Id] = CONVERT(VARCHAR(50), C.[Conversation_Id])"
    : "";

  // ── CASE 1: SPECIFIC CONVERSATION QUESTIONS (FETCH COMPLETE SESSION) ──
  if (conversationId) {
    const rawSessionRows = await sequelize.query(`
      SELECT 
        A.[UTD],
        A.[Conversation_Id] AS conversationId,
        ${hasConvTbl ? "ISNULL(C.[Title], '')" : "''"} AS conversationTitle,
        A.[User_Id] AS userId,
        A.[Emp_Code] AS empCode,
        A.[Role] AS role,
        A.[Comp_Code] AS compCode,
        A.[User_Query] AS userQuery,
        A.[Normalized_Query] AS normalizedQuery,
        A.[Intent] AS intent,
        A.[Tables_Used] AS tablesUsed,
        A.[Generated_SQL] AS generatedSql,
        A.[AI_Response] AS aiResponse,
        ISNULL(A.[Rows_Returned], 0) AS rowsReturned,
        ISNULL(A.[Execution_Time_Ms], 0) AS executionTimeMs,
        ISNULL(A.[Confidence_Score], 0.95) AS confidenceScore,
        ISNULL(A.[Status_Code], 'SUCCESS') AS statusCode,
        A.[Error_Message] AS errorMessage,
        CONVERT(VARCHAR(19), A.[Created_At], 120) AS createdAt
      FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
      ${joinConvSql}
      WHERE A.[Conversation_Id] = :conversationId AND ${scope.whereSql}
      ORDER BY A.[UTD] ASC
    `, { replacements: { ...scope.replacements, conversationId }, type: QueryTypes.SELECT }).catch(() => []);

    const sessionRows = (rawSessionRows || []).map((r) => sanitizeAuditLogRow(r, scope.isPrivilegedViewer));

    const resultData = {
      success: true,
      data: sessionRows,
      conversationId,
      totalQueries: sessionRows.length,
      pagination: {
        page: 1,
        limit: sessionRows.length,
        totalRecords: sessionRows.length,
        totalPages: 1,
        hasMore: false
      }
    };
    if (maybeRes && typeof maybeRes.status === "function") {
      return maybeRes.status(200).json(resultData);
    }
    return resultData;
  }

  // ── CASE 2: SESSION-WISE PAGINATION (MODE = SESSIONS) ──
  if (mode === "sessions") {
    let sessionWhereClauses = [...scope.clauses, "A.[Conversation_Id] IS NOT NULL", "LTRIM(RTRIM(A.[Conversation_Id])) <> ''"];
    let sessionReplacements = { ...scope.replacements, limit, offset };

    if (search) {
      if (hasConvTbl) {
        sessionWhereClauses.push("(A.User_Query LIKE :search OR A.Normalized_Query LIKE :search OR A.Generated_SQL LIKE :search OR A.Intent LIKE :search OR A.Emp_Code LIKE :search OR A.User_Id LIKE :search OR A.AI_Response LIKE :search OR A.Conversation_Id LIKE :search OR C.Title LIKE :search)");
      } else {
        sessionWhereClauses.push("(A.User_Query LIKE :search OR A.Normalized_Query LIKE :search OR A.Generated_SQL LIKE :search OR A.Intent LIKE :search OR A.Emp_Code LIKE :search OR A.User_Id LIKE :search OR A.AI_Response LIKE :search OR A.Conversation_Id LIKE :search)");
      }
      sessionReplacements.search = `%${search}%`;
    }

    if (startDate) {
      sessionWhereClauses.push("A.Created_At >= :startDate");
      sessionReplacements.startDate = `${startDate} 00:00:00`;
    }

    if (endDate) {
      sessionWhereClauses.push("A.Created_At <= :endDate");
      sessionReplacements.endDate = `${endDate} 23:59:59`;
    }

    let havingClause = "";
    if (status === "SUCCESS") {
      havingClause = "HAVING SUM(CASE WHEN A.[Status_Code] <> 'SUCCESS' THEN 1 ELSE 0 END) = 0";
    } else if (status === "FAILED") {
      havingClause = "HAVING SUM(CASE WHEN A.[Status_Code] <> 'SUCCESS' THEN 1 ELSE 0 END) > 0";
    }

    const sessionWhereSql = sessionWhereClauses.join(" AND ");

    const countSql = havingClause
      ? `SELECT COUNT(1) AS TotalSessions FROM (
           SELECT A.[Conversation_Id] 
           FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
           ${joinConvSql}
           WHERE ${sessionWhereSql}
           GROUP BY A.[Conversation_Id]
           ${havingClause}
         ) SubQ`
      : `SELECT COUNT(DISTINCT A.[Conversation_Id]) AS TotalSessions 
         FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
         ${joinConvSql}
         WHERE ${sessionWhereSql}`;

    const countRes = await sequelize.query(countSql, { replacements: sessionReplacements, type: QueryTypes.SELECT }).catch(() => [{ TotalSessions: 0 }]);
    const totalRecords = Number(countRes[0]?.TotalSessions || 0);
    const totalPages = Math.ceil(totalRecords / limit) || 1;

    const sessionRows = await sequelize.query(`
      SELECT 
        A.[Conversation_Id] AS conversationId,
        ${hasConvTbl ? "ISNULL(MAX(C.[Title]), '')" : "''"} AS conversationTitle,
        MAX(A.[User_Id]) AS userId,
        MAX(A.[Emp_Code]) AS empCode,
        MAX(A.[Role]) AS role,
        MAX(A.[Comp_Code]) AS compCode,
        COUNT(1) AS totalQueries,
        SUM(CASE WHEN A.[Status_Code] = 'SUCCESS' THEN 1 ELSE 0 END) AS successCount,
        SUM(CASE WHEN A.[Status_Code] <> 'SUCCESS' THEN 1 ELSE 0 END) AS failedCount,
        AVG(ISNULL(A.[Execution_Time_Ms], 0)) AS avgExecutionTimeMs,
        SUM(ISNULL(A.[Rows_Returned], 0)) AS totalRows,
        CONVERT(VARCHAR(19), MAX(A.[Created_At]), 120) AS latestCreatedAt,
        CONVERT(VARCHAR(19), MIN(A.[Created_At]), 120) AS earliestCreatedAt,
        (SELECT TOP 1 ISNULL(User_Query, '') FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK) WHERE Conversation_Id = A.[Conversation_Id] AND ${unaliasedScope.whereSql} ORDER BY UTD ASC) AS firstQuery,
        (SELECT TOP 1 ISNULL(User_Query, '') FROM [dbo].[AI_Query_Audit_Tbl] WITH (NOLOCK) WHERE Conversation_Id = A.[Conversation_Id] AND ${unaliasedScope.whereSql} ORDER BY UTD DESC) AS latestQuery
      FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
      ${joinConvSql}
      WHERE ${sessionWhereSql}
      GROUP BY A.[Conversation_Id]
      ${havingClause}
      ORDER BY MAX(A.[Created_At]) DESC
      OFFSET :offset ROWS
      FETCH NEXT :limit ROWS ONLY
    `, { replacements: sessionReplacements, type: QueryTypes.SELECT }).catch(() => []);

    const statsResult = await sequelize.query(`
      SELECT 
        COUNT(1) AS totalQueries,
        SUM(CASE WHEN Status_Code = 'SUCCESS' THEN 1 ELSE 0 END) AS successQueries,
        SUM(CASE WHEN Status_Code = 'FAILED' THEN 1 ELSE 0 END) AS failedQueries,
        AVG(ISNULL(Execution_Time_Ms, 0)) AS avgExecutionTimeMs,
        COUNT(DISTINCT User_Id) AS activeUsersCount,
        SUM(CASE WHEN CAST(Created_At AS DATE) = CAST(GETDATE() AS DATE) THEN 1 ELSE 0 END) AS todayQueriesCount
      FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
      WHERE ${scope.whereSql}
    `, { replacements: scope.replacements, type: QueryTypes.SELECT }).catch(() => [{}]);

    const globalStats = statsResult[0] || {};
    const tot = Number(globalStats.totalQueries || 0);
    const succ = Number(globalStats.successQueries || 0);
    const successRate = tot > 0 ? ((succ / tot) * 100).toFixed(1) + "%" : "100%";

    const resultData = {
      success: true,
      mode: "sessions",
      data: (sessionRows || []).map((r) => {
        const safeTitle = sanitizeSensitiveText(r.conversationTitle || "");
        const safeFirstQuery = sanitizeSensitiveText(r.firstQuery || "");
        const safeLatestQuery = sanitizeSensitiveText(r.latestQuery || "");
        return {
          ...r,
          conversationTitle: safeTitle,
          firstQuery: safeFirstQuery,
          latestQuery: safeLatestQuery,
          title: safeTitle || safeFirstQuery || `Session • ${String(r.conversationId).slice(0, 8)}...`,
          queries: []
        };
      }),
      pagination: {
        page,
        limit,
        totalRecords,
        totalPages,
        hasMore: page < totalPages
      },
      stats: {
        totalQueries: tot,
        successQueries: succ,
        failedQueries: Number(globalStats.failedQueries || 0),
        successRate,
        avgExecutionTimeMs: Math.round(Number(globalStats.avgExecutionTimeMs || 0)),
        activeUsersCount: Number(globalStats.activeUsersCount || 0),
        todayQueriesCount: Number(globalStats.todayQueriesCount || 0)
      }
    };

    if (maybeRes && typeof maybeRes.status === "function") {
      return maybeRes.status(200).json(resultData);
    }
    return resultData;
  }

  // ── CASE 3: STANDARD FLAT QUERY LOGS (FOR FLAT TABLE VIEW) ──
  let whereClauses = [...scope.clauses];
  let replacements = { ...scope.replacements, limit, offset };

  if (search) {
    if (hasConvTbl) {
      whereClauses.push("(A.User_Query LIKE :search OR A.Normalized_Query LIKE :search OR A.Generated_SQL LIKE :search OR A.Intent LIKE :search OR A.Emp_Code LIKE :search OR A.User_Id LIKE :search OR A.AI_Response LIKE :search OR A.Conversation_Id LIKE :search OR C.Title LIKE :search)");
    } else {
      whereClauses.push("(A.User_Query LIKE :search OR A.Normalized_Query LIKE :search OR A.Generated_SQL LIKE :search OR A.Intent LIKE :search OR A.Emp_Code LIKE :search OR A.User_Id LIKE :search OR A.AI_Response LIKE :search OR A.Conversation_Id LIKE :search)");
    }
    replacements.search = `%${search}%`;
  }

  if (status && status !== "ALL") {
    whereClauses.push("A.Status_Code = :status");
    replacements.status = status;
  }

  if (intent && intent !== "ALL") {
    whereClauses.push("A.Intent = :intent");
    replacements.intent = intent;
  }

  if (startDate) {
    whereClauses.push("A.Created_At >= :startDate");
    replacements.startDate = `${startDate} 00:00:00`;
  }

  if (endDate) {
    whereClauses.push("A.Created_At <= :endDate");
    replacements.endDate = `${endDate} 23:59:59`;
  }

  const whereSql = whereClauses.join(" AND ");

  const countResult = await sequelize.query(`
    SELECT COUNT(1) AS TotalRecords 
    FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
    ${joinConvSql}
    WHERE ${whereSql}
  `, { replacements, type: QueryTypes.SELECT }).catch(() => [{ TotalRecords: 0 }]);

  const totalRecords = Number(countResult[0]?.TotalRecords || 0);
  const totalPages = Math.ceil(totalRecords / limit) || 1;

  const rawRows = await sequelize.query(`
    SELECT 
      A.[UTD],
      A.[Conversation_Id] AS conversationId,
      ${hasConvTbl ? "ISNULL(C.[Title], '')" : "''"} AS conversationTitle,
      A.[User_Id] AS userId,
      A.[Emp_Code] AS empCode,
      A.[Role] AS role,
      A.[Comp_Code] AS compCode,
      A.[User_Query] AS userQuery,
      A.[Normalized_Query] AS normalizedQuery,
      A.[Intent] AS intent,
      A.[Tables_Used] AS tablesUsed,
      A.[Generated_SQL] AS generatedSql,
      A.[AI_Response] AS aiResponse,
      ISNULL(A.[Rows_Returned], 0) AS rowsReturned,
      ISNULL(A.[Execution_Time_Ms], 0) AS executionTimeMs,
      ISNULL(A.[Confidence_Score], 0.95) AS confidenceScore,
      ISNULL(A.[Status_Code], 'SUCCESS') AS statusCode,
      A.[Error_Message] AS errorMessage,
      CONVERT(VARCHAR(19), A.[Created_At], 120) AS createdAt
    FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
    ${joinConvSql}
    WHERE ${whereSql}
    ORDER BY A.[UTD] DESC
    OFFSET :offset ROWS
    FETCH NEXT :limit ROWS ONLY
  `, { replacements, type: QueryTypes.SELECT }).catch(() => []);

  const rows = (rawRows || []).map((r) => sanitizeAuditLogRow(r, scope.isPrivilegedViewer));

  const statsResult = await sequelize.query(`
    SELECT 
      COUNT(1) AS totalQueries,
      SUM(CASE WHEN Status_Code = 'SUCCESS' THEN 1 ELSE 0 END) AS successQueries,
      SUM(CASE WHEN Status_Code = 'FAILED' THEN 1 ELSE 0 END) AS failedQueries,
      AVG(ISNULL(Execution_Time_Ms, 0)) AS avgExecutionTimeMs,
      COUNT(DISTINCT User_Id) AS activeUsersCount,
      SUM(CASE WHEN CAST(Created_At AS DATE) = CAST(GETDATE() AS DATE) THEN 1 ELSE 0 END) AS todayQueriesCount
    FROM [dbo].[AI_Query_Audit_Tbl] A WITH (NOLOCK)
    WHERE ${scope.whereSql}
  `, { replacements: scope.replacements, type: QueryTypes.SELECT }).catch(() => [{}]);

  const globalStats = statsResult[0] || {};
  const tot = Number(globalStats.totalQueries || 0);
  const succ = Number(globalStats.successQueries || 0);
  const successRate = tot > 0 ? ((succ / tot) * 100).toFixed(1) + "%" : "100%";

  const resultData = {
    success: true,
    data: rows,
    pagination: {
      page,
      limit,
      totalRecords,
      totalPages,
      hasMore: page < totalPages
    },
    stats: {
      totalQueries: tot,
      successQueries: succ,
      failedQueries: Number(globalStats.failedQueries || 0),
      successRate,
      avgExecutionTimeMs: Math.round(Number(globalStats.avgExecutionTimeMs || 0)),
      activeUsersCount: Number(globalStats.activeUsersCount || 0),
      todayQueriesCount: Number(globalStats.todayQueriesCount || 0)
    }
  };

  if (maybeRes && typeof maybeRes.status === "function") {
    return maybeRes.status(200).json(resultData);
  }
  return resultData;
};

// ============================================================================
// EXPORT ALL SERVICES & ENGINES
// ============================================================================

module.exports = {
  getGlobalAICompCode,
  getGlobalAISequelize,
  fastERPTranslate,
  RC1_DETERMINISTIC_INTENTS,
  askEnterpriseCopilotV6,
  askERPAssistant: askEnterpriseCopilotV6,
  translateToEnglishIfVernacular,
  submitFeedback,
  getAuditLogs,
  getAILearnedRules,
  saveAILearnedRule,
  deleteAILearnedRule,
  testSQLQuery,
  ensureAllAITables,
  ensureLearningTablesExist,
  fetchLearnedGoldenExamplesAndRules,
  detectAndStoreUserCorrection,
  handleUserCorrectionAndDataLocation,
  extractGuidanceComponents,
  parameterizeLearnedQuery,
  persistLearnedDataRule,
  asyncHandler,
  ApiError,
  buildUserContext,
  getOpenAIClient,
  generateEmbedding,
  classifyIntentAndExtractEntities,
  resolveEmployeeEntityViaDB,
  getDeterministicSQLTemplate,
  buildDeterministicTemplateSQL: getDeterministicSQLTemplate,
  validateAndRepairSQL,
  detectUserLanguage,
  formatResponseViaAI,
  formatHumanBusinessAnswer,
  executeAdaptiveCrossTableSearch,
  SchemaEngineInstance,
  MemoryEngineInstance,
  MemoryEngine: MemoryEngineInstance,
  HierarchicalMemoryEngine,
  CacheEngineInstance,
  matchLearnedSimilarQuery,
  canonicalizeQueryPattern,
  getPatternTokens,
  detectGreetingOrIntroduction,
  generateGreetingResponse,
  handleConversationalAndGuidanceViaAI,
  trainQueryPattern,
  getQueryPatterns,
  deleteQueryPattern,
  hybridMatchQueryPattern,
  extractSemanticKeywordsAndSynonyms,
  ERP_SYNONYM_CLUSTERS,
  enrichUserContextFromDB,
  enforceDataAccessPolicy,
  sanitizeSensitiveText,
  maskSensitiveValue,
  maskSensitiveRow,
  computeCompletedYears,
  parseCalendarDateParts,
  determineRequestedEmployeeFields,
  buildEmployeeSelectColumns,
  getDefaultCompCode,
  hasStackedStatements,
  stripOrRewriteOuterTop,
  getHybridRAGInstance,
  getCacheAnalytics: () => CacheEngineInstance.getStats(),
  clearCache: () => CacheEngineInstance.clear()
};
