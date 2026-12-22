"use strict";

const fs = require("fs");
const path = require("path");
const nodemailer = require("nodemailer");
const {
  sanitizeText,
  redactSqlForLog,
  sanitizeObject,
  sanitizeCompCodePath,
  escapeHtml,
} = require("./utils/securityRedactor");

const getISTTime = () =>
  new Date().toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour12: false,
  });

const getISTDate = () =>
  new Date().toLocaleDateString("en-CA", {
    timeZone: "Asia/Kolkata",
  });

async function sendEmail1(to, cc, subject, htmlBody) {
  try {
    const smtpUser = String(
      process.env.ALERT_SMTP_USER || process.env.SMTP_USER || process.env.EMAIL_USER || ""
    ).trim();
    const smtpPass = String(
      process.env.ALERT_SMTP_PASS || process.env.SMTP_PASS || process.env.EMAIL_PASS || ""
    ).trim();

    if (!smtpUser || !smtpPass) {
      console.warn("[errorLogger] Alert email skipped: SMTP credentials are not configured in environment.");
      return false;
    }

    const smtpHost = String(process.env.ALERT_SMTP_HOST || process.env.SMTP_HOST || "").trim();
    const transportConfig = smtpHost
      ? {
          host: smtpHost,
          port: Number(process.env.ALERT_SMTP_PORT || process.env.SMTP_PORT || 587),
          secure: String(process.env.ALERT_SMTP_SECURE || "false").toLowerCase() === "true",
          auth: { user: smtpUser, pass: smtpPass },
        }
      : {
          service: process.env.ALERT_SMTP_SERVICE || "gmail",
          auth: { user: smtpUser, pass: smtpPass },
        };

    const transporter = nodemailer.createTransport(transportConfig);
    await transporter.verify();

    await transporter.sendMail({
      from: process.env.ALERT_EMAIL_FROM || process.env.EMAIL_USER || smtpUser,
      to,
      cc,
      subject: sanitizeText(subject),
      html: htmlBody,
    });
    return true;
  } catch (error) {
    console.error("[errorLogger] Alert email delivery failed:", sanitizeText(error?.message || "Unknown SMTP error"));
    return false;
  }
}

// ---------------- BOUNDED ERROR TRACKER ----------------
const errorStore = new Map();
const ERROR_LIMIT = 5;
const TIME_WINDOW = 10 * 60 * 1000;
const MAX_ERROR_KEYS = 2000;

function trackError(errorKey) {
  const now = Date.now();

  if (!errorStore.has(errorKey) && errorStore.size >= MAX_ERROR_KEYS) {
    const oldestKey = errorStore.keys().next().value;
    if (oldestKey !== undefined) errorStore.delete(oldestKey);
  }

  const timestamps = (errorStore.get(errorKey) || []).filter((t) => now - t <= TIME_WINDOW);
  timestamps.push(now);

  if (timestamps.length >= ERROR_LIMIT) {
    errorStore.delete(errorKey);
    return true;
  }

  errorStore.set(errorKey, timestamps);
  return false;
}

const errorLogger = async (err, req = {}) => {
  try {
    const safeCompCode = sanitizeCompCodePath(req?.headers?.compcode || "defaultDB");
    const date = getISTDate();
    const logDir = path.join("logs", safeCompCode);
    const logFilePath = path.join(logDir, `${date}_error.log`);

    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    const rawErrorMessage = err?.parent?.message || err?.message || "Unknown error";
    const safeErrorMessage = sanitizeText(rawErrorMessage);
    const safeUrl = sanitizeText(req?.originalUrl || req?.url || "");
    const safeSql = err?.sql ? redactSqlForLog(err.sql, 600) : "";
    const safeBodyObj = sanitizeObject(req?.body || {});
    const safeStack = err?.stack ? sanitizeText(err.stack).split("\n").slice(0, 8).join("\n") : "";

    const errorKey = `${safeUrl}__${safeErrorMessage}`;
    const shouldSendEmail = trackError(errorKey);

    const nodeEnv = String(process.env.NODE_ENV || "").toUpperCase();
    const alertRecipients = String(process.env.ERROR_ALERT_RECIPIENTS || "").trim();
    if (shouldSendEmail && nodeEnv === "PRODUCTION" && alertRecipients) {
      let safeBodyStr = JSON.stringify(safeBodyObj);
      if (safeBodyStr.length > 600) {
        safeBodyStr = safeBodyStr.slice(0, 600) + "... [TRUNCATED]";
      }
      await sendEmail1(
        alertRecipients,
        "",
        "Repeated Error Alert",
        `<h3>Repeated Error Detected</h3>
         <p><b>URL:</b> ${escapeHtml(safeUrl)}</p>
         <p><b>Error:</b> ${escapeHtml(safeErrorMessage)}</p>
         <p><b>Method:</b> ${escapeHtml(req?.method || "N/A")}</p>
         <p><b>Time:</b> ${escapeHtml(getISTTime())}</p>
         <p><b>Company:</b> ${escapeHtml(safeCompCode)}</p>
         <p><b>Sanitized Body:</b> ${escapeHtml(safeBodyStr)}</p>
         <hr/>
         <p><b>Sanitized SQL:</b></p>
         <pre>${escapeHtml(safeSql || "No SQL Available")}</pre>`
      );
    }

    const errorLog = {
      timestamp: getISTTime(),
      url: safeUrl,
      method: req?.method || "N/A",
      body: safeBodyObj,
      compcode: safeCompCode,
      user: req?.headers?.name ? "[REDACTED_USER_HEADER]" : "N/A",
      sql: safeSql || null,
      error: {
        message: safeErrorMessage,
        name: err?.name || "Error",
        parent: err?.parent?.message ? sanitizeText(err.parent.message) : undefined,
        sqlMessage: err?.parent?.sqlMessage ? sanitizeText(err.parent.sqlMessage) : undefined,
        errors: Array.isArray(err?.errors)
          ? err.errors.map((e) => ({
              message: sanitizeText(e?.message || ""),
              code: e?.code,
              number: e?.number,
            }))
          : undefined,
        stack: safeStack || undefined,
        status: err?.statusCode || err?.status || 500,
      },
    };

    fs.appendFile(logFilePath, JSON.stringify(errorLog) + "\n", () => {});
  } catch (e) {
    console.error("[errorLogger] Failed:", sanitizeText(e?.message || "Unknown logging error"));
  }
};

module.exports = errorLogger;
