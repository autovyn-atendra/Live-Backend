"use strict";

/**
 * IntentChunkEngine — Fast Atomic Chunk-based Intent & CAG/RAG Matcher
 *
 * Breaks ERP intents and learned query patterns into small, atomic chunks
 * cached in memory (CAG) and persisted to disk (intent_chunks_store.json).
 * Provides fast tokenized + phrase scoring to understand the user's question
 * before routing to SQL / RAG / Memory handlers.
 */

const fs = require("fs");
const path = require("path");

const STORE_PATH = path.join(__dirname, "intent_chunks_store.json");

const DEFAULT_INTENT_CHUNKS = [
  {
    id: "emp_code_by_name",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_IDENTITY",
    phrases: [
      "employee code kya hai",
      "emp code kya hai",
      "emp code batao",
      "employee code batao",
      "ka employee code",
      "ka emp code",
      "employee id kya hai",
      "emp id kya hai",
      "what is employee code",
      "find employee code",
    ],
    keywords: ["empcode", "emp", "code", "employee", "id", "name", "kya", "batao"],
    entitiesHint: { askEmpCode: true },
    priority: 100,
  },
  {
    id: "emp_joining_date",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_PROFILE",
    phrases: [
      "joining date kya hai",
      "date of joining",
      "kab join kiya",
      "doj kya hai",
    ],
    keywords: ["joining", "doj", "join", "date", "kab"],
    entitiesHint: { askJoining: true },
    priority: 95,
  },
  {
    id: "emp_work_anniversary",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_PROFILE",
    phrases: [
      "work anniversary kya hai",
      "work anaversary kya hai",
      "work anniversary kab hai",
      "work aniversary kya hai",
    ],
    keywords: ["work", "anniversary", "anaversary", "anniversry", "aniversary", "joining", "doj"],
    entitiesHint: { askWorkAnniversary: true },
    priority: 96,
  },
  {
    id: "emp_location_name",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_PROFILE",
    phrases: [
      "branch kya hai",
      "location kya hai",
      "kis location se hai",
      "kis branch me hai",
      "loc_code kya hai",
    ],
    keywords: ["location", "branch", "loc_code", "loc", "kis", "kahan"],
    entitiesHint: { askLocation: true },
    sqlTemplate: "SELECT TOP 1 E.EMPCODE, E.EMPFIRSTNAME, E.EMPLASTNAME, E.LOCATION, M.Misc_Name AS LocationName FROM EMPLOYEEMASTER E INNER JOIN Misc_Mst M ON M.Misc_Code = E.LOCATION AND M.Misc_Type = 85 WHERE E.EMPCODE = :empCode",
    priority: 96,
  },
  {
    id: "emp_dob",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_PROFILE",
    phrases: [
      "date of birth kya hai",
      "dob kya hai",
      "birthday kab hai",
      "janamdin kab hai",
    ],
    keywords: ["dob", "birth", "birthday", "janamdin", "born"],
    entitiesHint: { askBirthday: true },
    priority: 95,
  },
  {
    id: "aadhaar_verified_employees",
    intent: "GENERAL_DATABASE_QUERY",
    category: "EMPLOYEE_KYC",
    phrases: [
      "kis kis employee ke adhar verify hai",
      "aadhaar verify hai",
      "adhar verify hai",
      "aadhaar verified employees",
    ],
    keywords: ["verify", "verified", "aadhaar", "aadhar", "adhar", "emp_varify"],
    entitiesHint: {},
    sqlTemplate: "SELECT TOP 100 Em.EMPCODE, LTRIM(RTRIM(CONCAT(ISNULL(Em.EMPFIRSTNAME,''), ' ', ISNULL(Em.EMPLASTNAME,'')))) AS EmployeeName, Em.LOCATION, Em.EMPLOYEEDESIGNATION, E.aadhaar_card_ver FROM emp_varify E INNER JOIN EMPLOYEEMASTER Em ON Em.EMPCODE = E.EMPCODE WHERE E.aadhaar_card_ver = 'true'",
    priority: 98,
  },
  {
    id: "emp_aadhaar",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_KYC",
    phrases: [
      "aadhar number kya hai",
      "aadhaar number kya hai",
      "adhar number kya hai",
    ],
    keywords: ["aadhaar", "aadhar", "adhar", "uid"],
    entitiesHint: { askAadhaar: true },
    priority: 95,
  },
  {
    id: "emp_pf_number",
    intent: "PF_LOOKUP_BY_EMP",
    category: "EMPLOYEE_KYC",
    phrases: [
      "pf number kya hai",
      "pfnumber kya hai",
      "pf no kya hai",
      "kitne employee ke pass pf number hai",
    ],
    keywords: ["pfnumber", "pf", "uan", "esi"],
    entitiesHint: { askPf: true },
    sqlTemplate: "SELECT TOP 100 EMPCODE, LTRIM(RTRIM(CONCAT(ISNULL(EMPFIRSTNAME,''), ' ', ISNULL(EMPLASTNAME,'')))) AS EmployeeName, pfnumber, UAN_No, ESINO FROM EMPLOYEEMASTER WHERE pfnumber IS NOT NULL AND LTRIM(RTRIM(CAST(pfnumber AS VARCHAR(100)))) <> ''",
    priority: 97,
  },
  {
    id: "duplicate_pan_numbers",
    intent: "DUPLICATE_PAN_NUMBERS",
    category: "EMPLOYEE_KYC",
    phrases: [
      "duplicate pan number wale employee",
      "duplicate pan",
      "same pan number",
    ],
    keywords: ["duplicate", "pan", "panno", "pancard", "same"],
    entitiesHint: {},
    priority: 100,
  },
  {
    id: "emp_pan",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_KYC",
    phrases: ["pan number kya hai", "pan card number"],
    keywords: ["pan", "panno", "pancard"],
    entitiesHint: { askPan: true },
    priority: 95,
  },
  {
    id: "emp_marital_status",
    intent: "EMPLOYEE_LOOKUP",
    category: "EMPLOYEE_PROFILE",
    phrases: [
      "single hai ya married",
      "single hai ya marriage",
      "shadi hui hai",
      "marital status kya hai",
      "marriage date kya hai",
    ],
    keywords: ["single", "married", "marriage", "marital", "shadi", "shaadi", "dom"],
    entitiesHint: { askMaritalStatus: true },
    priority: 95,
  },
  {
    id: "mispunch_reason_by_emp",
    intent: "MISPUNCH_EMPLOYEE_TOTAL",
    category: "LEAVE_ATTENDANCE",
    phrases: [
      "kitne mispunch hain",
      "mispunch reason",
      "mispunch report",
      "mispunch wale employee",
    ],
    keywords: ["mispunch", "mipunch", "reason", "punch", "attendance"],
    entitiesHint: {},
    sqlTemplate: "SELECT TOP 100 A.STATUS, A.MIPUNCH_REASON, M.Misc_Name AS ReasonName, A.dateoffice FROM attendancetable A LEFT JOIN Misc_Mst M ON M.Misc_Type = 92 AND M.Misc_Code = CONVERT(VARCHAR(20), A.MIPUNCH_REASON) WHERE A.Emp_Code = :empCode ORDER BY A.dateoffice DESC",
    priority: 95,
  },
  {
    id: "emp_leave_list",
    intent: "EMPLOYEE_LEAVE_LIST",
    category: "LEAVE_ATTENDANCE",
    phrases: [
      "compensatory off",
      "leave list",
      "chhutti li hai",
      "kitni chhutti",
      "leave details",
    ],
    keywords: ["leave", "leaves", "chhutti", "compensatory", "sick", "casual", "earned"],
    entitiesHint: {},
    priority: 85,
  },
  {
    id: "emp_salary_report",
    intent: "SALARY_REPORT",
    category: "PAYROLL",
    phrases: [
      "salary kya hai",
      "salary kitni hai",
      "net salary",
      "gross salary",
      "payslip",
    ],
    keywords: ["salary", "pagar", "tankha", "vetan", "payslip", "ctc", "gross", "net"],
    entitiesHint: { askSalary: true },
    priority: 85,
  },
  {
    id: "emp_ot_earn",
    intent: "GENERAL_DATABASE_QUERY",
    category: "PAYROLL_OT",
    phrases: ["overtime amount", "ot kitna bana", "overtime mila", "overtime policy"],
    keywords: ["overtime", "ot", "hours", "policy"],
    entitiesHint: {},
    priority: 90,
  },
  {
    id: "emp_asset_issue",
    intent: "GENERAL_DATABASE_QUERY",
    category: "ASSETS_DOCS",
    phrases: ["assets issue", "laptop issue", "asset_issue", "kya asset mila"],
    keywords: ["asset", "assets", "laptop", "issue"],
    entitiesHint: {},
    priority: 90,
  },
  {
    id: "emp_docs_uploaded",
    intent: "GENERAL_DATABASE_QUERY",
    category: "ASSETS_DOCS",
    phrases: ["documents uploaded", "emp_docs", "kaun se document"],
    keywords: ["document", "documents", "uploaded", "docs"],
    entitiesHint: {},
    priority: 90,
  },
  {
    id: "emp_fnf_settlement",
    intent: "GENERAL_DATABASE_QUERY",
    category: "PAYROLL_FNF",
    phrases: ["full and final", "fnf", "f&f", "settlement pending"],
    keywords: ["full", "final", "fnf", "settlement"],
    entitiesHint: {},
    priority: 90,
  },
  {
    id: "emp_incentive_deduction",
    intent: "GENERAL_DATABASE_QUERY",
    category: "PAYROLL",
    phrases: ["incentive mila", "total incentive", "emp_incentive", "emp_ded"],
    keywords: ["incentive", "deduction", "bonus"],
    entitiesHint: {},
    priority: 88,
  },
  {
    id: "emp_approval_matrix",
    intent: "GENERAL_DATABASE_QUERY",
    category: "MASTERS",
    phrases: ["approval matrix", "approver kaun hai"],
    keywords: ["approval", "matrix", "approver"],
    entitiesHint: {},
    priority: 88,
  },
  {
    id: "sales_new_car_target",
    intent: "GENERAL_DATABASE_QUERY",
    category: "SALES_MASTERS",
    phrases: ["new car sale", "car sale kitni hui", "performance target"],
    keywords: ["car", "sale", "sales", "target", "performance", "godown"],
    entitiesHint: {},
    priority: 88,
  },
];

function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function fuzzyTokenMatch(qToken, targetKw) {
  if (qToken === targetKw) return 1.0;
  const maxLen = Math.max(qToken.length, targetKw.length);
  if (maxLen < 4) return 0;
  const dist = levenshtein(qToken, targetKw);
  const maxAllowed = maxLen >= 6 ? 2 : 1;
  return dist <= maxAllowed ? 0.85 : 0;
}

class IntentChunkEngine {
  constructor() {
    this.chunks = [];
    this.loadChunks();
  }

  loadChunks() {
    const merged = new Map();
    for (const c of DEFAULT_INTENT_CHUNKS) {
      merged.set(c.id, c);
    }
    try {
      if (fs.existsSync(STORE_PATH)) {
        const raw = fs.readFileSync(STORE_PATH, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const c of parsed) {
            if (c && c.id && c.intent) {
              merged.set(c.id, c);
            }
          }
        }
      }
    } catch (err) {
      console.warn("[IntentChunkEngine] Could not load store:", err?.message);
    }
    this.chunks = Array.from(merged.values());
  }

  saveChunk(chunk) {
    if (!chunk || !chunk.id || !chunk.intent) {
      throw new Error("Chunk must have id and intent");
    }
    const idx = this.chunks.findIndex((c) => c.id === chunk.id);
    if (idx >= 0) {
      this.chunks[idx] = { ...this.chunks[idx], ...chunk, updatedAt: new Date().toISOString() };
    } else {
      this.chunks.push({ ...chunk, createdAt: new Date().toISOString() });
    }
    try {
      fs.writeFileSync(STORE_PATH, JSON.stringify(this.chunks, null, 2), "utf8");
    } catch (err) {
      console.warn("[IntentChunkEngine] Failed to persist chunk:", err?.message);
    }
    setImmediate(async () => {
      try {
        const { getHybridRAGInstance } = require("./HybridRAGService");
        const rag = getHybridRAGInstance();
        await rag.resolveClients();
        await rag.ensureCollection();
        await rag.ingestChunks([{
          id: this.chunks.length + 1,
          chunkId: chunk.id,
          text: `${(chunk.phrases || []).join(" | ")} [Intent: ${chunk.intent}]`,
          intent: chunk.intent,
          category: chunk.category || "LEARNED_RULE",
          question: (chunk.phrases || [])[0] || chunk.id,
          sqlTemplate: chunk.sqlTemplate || "",
          keywords: chunk.keywords || [],
        }]);
      } catch (_) {}
    });
    return chunk;
  }

  matchQuestion(question) {
    const norm = String(question || "").toLowerCase().trim();
    if (!norm) return null;

    const qTokens = new Set(tokenize(norm));
    let best = null;

    for (const chunk of this.chunks) {
      let score = 0;

      // 1. Exact phrase match (highest signal)
      if (Array.isArray(chunk.phrases)) {
        for (const phrase of chunk.phrases) {
          if (norm.includes(phrase.toLowerCase())) {
            score += 50;
          }
        }
      }

      // 2. Keyword overlap (exact + fuzzy typo-tolerant matching)
      if (Array.isArray(chunk.keywords) && chunk.keywords.length > 0) {
        let hits = 0;
        for (const kw of chunk.keywords) {
          const target = kw.toLowerCase();
          let bestKwScore = 0;
          for (const qt of qTokens) {
            const s = fuzzyTokenMatch(qt, target);
            if (s > bestKwScore) bestKwScore = s;
          }
          hits += bestKwScore;
        }
        score += (hits / chunk.keywords.length) * 35;
      }

      // 3. Priority tie-breaker
      score += (Number(chunk.priority || 50) / 100) * 15;

      if (!best || score > best.score) {
        best = { chunk, score };
      }
    }

    if (!best || best.score < 35) {
      return null;
    }

    return {
      intent: best.chunk.intent,
      category: best.chunk.category,
      chunkId: best.chunk.id,
      confidence: Math.min(1, Number((best.score / 100).toFixed(2))),
      entitiesHint: best.chunk.entitiesHint || {},
    };
  }
}

const intentChunkEngine = new IntentChunkEngine();

module.exports = {
  IntentChunkEngine,
  intentChunkEngine,
};
