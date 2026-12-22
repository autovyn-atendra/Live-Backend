"use strict";

const fs = require("fs");
const path = require("path");
const { runWithRequestContext } = require("./utils/requestContext");
const {
  sanitizeText,
  redactSqlForLog,
  sanitizeObject,
  sanitizeCompCodePath,
} = require("./utils/securityRedactor");

const MAX_LOGGED_QUERIES = 50;

const logRequests = (req, res, next) => {
  const safeCompCode = sanitizeCompCodePath(req.headers?.compcode || "defaultDB");
  const date = new Date().toISOString().split("T")[0];
  const logDir = path.join("logs", safeCompCode);
  const logFilePath = path.join(logDir, `${date}.log`);

  if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  const requestLog = {
    timestamp: new Date().toISOString(),
    method: req.method,
    url: sanitizeText(req.originalUrl || req.url || ""),
    body: sanitizeObject(req.body || {}),
    compcode: safeCompCode,
    user: req.headers?.name ? "[REDACTED_USER_HEADER]" : "N/A",
    queries: [],
  };

  const logQuery = (query) => {
    if (requestLog.queries.length < MAX_LOGGED_QUERIES) {
      requestLog.queries.push(redactSqlForLog(query));
    }
  };

  req.logQuery = logQuery;

  const writeRequestLog = () => {
    if (res.locals._requestLogWritten) return;
    res.locals._requestLogWritten = true;
    try {
      const entry = {
        request: {
          ...requestLog,
          statusCode: res.statusCode,
        },
      };
      fs.appendFile(logFilePath, JSON.stringify(entry) + "\n", () => {});
    } catch (_) {
      // Logging must never crash request handling
    }
  };

  res.on("finish", writeRequestLog);

  runWithRequestContext({ logQuery }, () => {
    next();
  });
};

module.exports = logRequests;
