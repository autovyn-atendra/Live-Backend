const fs = require("fs");
const path = require("path");
const moment = require("moment");
const schedule = require("node-schedule");
const { QueryTypes } = require("sequelize");
const { dbname } = require("../../utils/dbconfig");
const SchedulerLogger = require("../../utils/schedulerLogger");
const rpaModel = require("./rpa.model");
const vynfinanceService = require("./vynfinance.service");
const attendanceService = require("./attendance.service");
const { getDesktopDriver, describeDesktopDriver, hasLinuxDesktopTools } = require("./desktopDriver");

/**
 * Append log entry into daily TXT file in scheduler_logs/
 */
function writeDailySchedulerLog(logData) {
  try {
    const today = new Date().toISOString().split("T")[0];
    const logDir = path.join(__dirname, "../../scheduler_logs");

    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    const filePath = path.join(logDir, `${today}.txt`);
    const entry = {
      timestamp: new Date().toISOString(),
      ...logData,
    };
    fs.appendFileSync(filePath, JSON.stringify(entry) + "\n");
  } catch (err) {
    console.error("TXT log failed:", err.message);
  }
}

// Deduplication configuration: prevent duplicate desktop queues within 10 minutes
const DESKTOP_DEDUPE_MINUTES = 10;
const DESKTOP_DEDUPE_WHERE = `
    Job_Type = 'VYNFINANCE_DESKTOP' AND Server_Id = :serverId AND Status <> 'CANCELLED'
    AND (Status IN ('READY_FOR_UPLOAD', 'UPLOADING') OR Created_At > DATEADD(MINUTE, -${DESKTOP_DEDUPE_MINUTES}, SYSUTCDATETIME()))`;

/**
 * Existing blocking job for this server (lowest Job_Id below beforeJobId when given), or null.
 */
async function findBlockingDesktopJob(sequelize, serverId, beforeJobId = null) {
  try {
    const rows = await sequelize.query(
      `SELECT TOP 1 Job_Id, Status, Created_At FROM dbo.RPA_Jobs
       WHERE ${DESKTOP_DEDUPE_WHERE} ${beforeJobId ? "AND Job_Id < :beforeJobId" : ""}
       ORDER BY Job_Id ASC`,
      { replacements: { serverId, beforeJobId }, type: QueryTypes.SELECT }
    );
    return rows?.[0] || null;
  } catch (_) {
    return null;
  }
}

/**
 * Helper: Find matching servers from active/all servers by shortcut, IP, or server name
 */
function filterServersByTarget(activeServers, allServers, requestedTarget, action = "all") {
  if (!requestedTarget || !requestedTarget.trim()) return [];
  const rawTargets = requestedTarget.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  const matched = [];

  for (const cleanTarget of rawTargets) {
    if (cleanTarget === "all" || cleanTarget === "all_active_dms_servers" || cleanTarget === "all_active_email_servers" || cleanTarget === "all_active_merge_servers") {
      return activeServers.length > 0 ? activeServers : (allServers || []);
    }

    const cleanWithoutExt = cleanTarget.replace(/\.rdp$/i, "");
    const isIpTarget = /^(\d{1,3}\.){1,3}\d{1,3}/.test(cleanTarget);
    const targetHost = cleanTarget.split(":")[0];

    const isMatch = (s) => {
      const sIp = (s.server_ip || "").trim().toLowerCase();
      const sIpHost = sIp.split(":")[0];
      const sShortcut = (s.shortcut_name || "").trim().toLowerCase();
      const sShortcutClean = sShortcut.replace(/\.rdp$/i, "");
      const sName = (s.server_name || "").trim().toLowerCase();
      const sNameClean = sName.replace(/\.rdp$/i, "");

      return (
        String(s.id) === cleanTarget ||
        (isIpTarget && (sIp === cleanTarget || sIpHost === targetHost || sIp.startsWith(cleanTarget))) ||
        sShortcut === cleanTarget ||
        sShortcut === `${cleanTarget}.rdp` ||
        sShortcutClean === cleanWithoutExt ||
        sShortcut.includes(cleanWithoutExt) ||
        sName === cleanTarget ||
        sNameClean === cleanWithoutExt ||
        sName.includes(cleanWithoutExt)
      );
    };

    let match = null;
    if (action === "dms") {
      match = activeServers.find((s) => !/suwalka/i.test(s.server_name || "") && isMatch(s));
    } else {
      match = activeServers.find((s) => isMatch(s));
    }

    if (!match && allServers) {
      match = allServers.find((s) => isMatch(s));
    }

    if (match && !matched.some((x) => x.id === match.id)) {
      matched.push(match);
    }
  }

  return matched;
}

/**
 * Send RPA Batch Execution Summary / Failure Alert Email
 * Notifies recipient (default atendra@autovyn.com or configured in RPA_ALERT_EMAIL)
 * whenever a server fails, including total passed (sahi chale) and failed counts & details.
 */
async function sendRpaBatchSummaryEmail({ executionSummary, compcode, action }) {
  try {
    const errors = executionSummary.errors || [];
    const details = executionSummary.details || [];
    const hasErrors = errors.length > 0 || details.some((d) => d.status === "FAILED");

    // Send when there are errors OR when explicit alert always is configured
    if (!hasErrors && process.env.RPA_ALERT_ALWAYS !== "true") {
      return;
    }

    const recipient = process.env.RPA_ALERT_EMAIL || "atendra@autovyn.com";
    if (!recipient || !recipient.trim()) return;

    const nodemailer = require("nodemailer");
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: process.env.EMAIL_USER || "AUTOVYN.MAILER@gmail.com",
        pass: process.env.EMAIL_PASS || "lamdgvthpjetawtr",
      },
    });

    const nowIST = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    const successList = details.filter((d) => d.status === "SUCCESS" || d.status === "COMPLETED");
    const failedList = details.filter((d) => d.status === "FAILED");
    const successCount = successList.length;
    const failCount = Math.max(failedList.length, errors.length);

    const subject = hasErrors
      ? `⚠️ [RPA ALERT: FAILURE] ${action.toUpperCase()} Automation Report - ${compcode} (${successCount} Succeeded, ${failCount} Failed)`
      : `✅ [RPA SUCCESS] ${action.toUpperCase()} Automation Report - ${compcode} (All ${successCount} Succeeded)`;

    const statusBadge = hasErrors
      ? `<span style="background-color: #d93025; color: #ffffff; padding: 5px 12px; border-radius: 4px; font-weight: bold; font-size: 13px;">FAILED / WITH ERRORS (${failCount} Failed)</span>`
      : `<span style="background-color: #1e8e3e; color: #ffffff; padding: 5px 12px; border-radius: 4px; font-weight: bold; font-size: 13px;">ALL PASSED (${successCount} Succeeded)</span>`;

    let serverRows = details.map((d, idx) => {
      const isSuccess = d.status === "SUCCESS" || d.status === "COMPLETED";
      const badgeColor = isSuccess ? "#1e8e3e" : "#d93025";
      const durationSec = d.durationMs ? `${(d.durationMs / 1000).toFixed(1)}s` : "-";
      return `
        <tr style="border-bottom: 1px solid #e0e0e0; background-color: ${idx % 2 === 0 ? "#ffffff" : "#fbfbfb"};">
          <td style="padding: 10px; font-weight: bold;">#${d.serverId || idx + 1}</td>
          <td style="padding: 10px; font-weight: bold;">${d.serverName || "Server " + (d.serverId || "")}</td>
          <td style="padding: 10px; font-family: monospace;">${d.shortcut || "-"}</td>
          <td style="padding: 10px;">
            <span style="color: ${badgeColor}; font-weight: bold;">${d.status}</span>
          </td>
          <td style="padding: 10px;">${durationSec}</td>
          <td style="padding: 10px; font-size: 12px; color: ${isSuccess ? "#2e7d32" : "#c62828"};">
            ${isSuccess ? "Automation completed successfully" : (d.message || d.error || "Execution failed")}
          </td>
        </tr>
      `;
    }).join("");

    if (!serverRows) {
      serverRows = `<tr><td colspan="6" style="padding: 15px; text-align: center; color: #888;">No server details recorded.</td></tr>`;
    }

    let errorBox = "";
    if (errors.length > 0) {
      const errorItems = errors.map((e) => {
        const name = e.serverName || (e.serverId ? `Server #${e.serverId}` : "Global");
        return `<li style="margin-bottom: 6px;"><strong>${name}:</strong> ${e.error || JSON.stringify(e)}</li>`;
      }).join("");

      errorBox = `
        <div style="margin-top: 20px; padding: 15px; background-color: #fce8e6; border-left: 4px solid #d93025; border-radius: 4px;">
          <h4 style="margin: 0 0 10px 0; color: #c5221f;">⚠️ Failure Details / Error Messages:</h4>
          <ul style="margin: 0; padding-left: 20px; font-size: 13px; color: #3c4043; line-height: 1.6;">
            ${errorItems}
          </ul>
        </div>
      `;
    }

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 780px; margin: 0 auto; padding: 24px; border: 1px solid #dadce0; border-radius: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #1a73e8; padding-bottom: 12px;">
          <h2 style="color: #202124; margin: 0;">🤖 AutoVyn RPA Execution Alert</h2>
          ${statusBadge}
        </div>

        <div style="background-color: #f8f9fa; padding: 16px; border-radius: 6px; margin: 20px 0;">
          <table style="width: 100%; font-size: 14px; color: #3c4043; line-height: 1.8;">
            <tr>
              <td style="width: 50%;"><strong>Process:</strong> ${action.toUpperCase()} Automation</td>
              <td style="width: 50%;"><strong>Company / Dealer:</strong> ${compcode}</td>
            </tr>
            <tr>
              <td><strong>Executed At (IST):</strong> ${nowIST}</td>
              <td><strong>Total Processed:</strong> ${executionSummary.serversProcessed || details.length}</td>
            </tr>
            <tr>
              <td><strong>✅ Sahi Chale (Succeeded):</strong> <span style="color: #1e8e3e; font-weight: bold; font-size: 15px;">${successCount}</span></td>
              <td><strong>❌ Fail Huye (Failed):</strong> <span style="color: #d93025; font-weight: bold; font-size: 15px;">${failCount}</span></td>
            </tr>
          </table>
        </div>

        <h3 style="color: #202124; margin: 20px 0 10px 0;">Server Execution Summary (Kounsa Kamyab / Kounsa Fail):</h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 13px; text-align: left;">
          <thead>
            <tr style="background-color: #f1f3f4; color: #202124; border-bottom: 2px solid #dadce0;">
              <th style="padding: 10px;">ID</th>
              <th style="padding: 10px;">Server Name</th>
              <th style="padding: 10px;">Shortcut</th>
              <th style="padding: 10px;">Status</th>
              <th style="padding: 10px;">Time</th>
              <th style="padding: 10px;">Details</th>
            </tr>
          </thead>
          <tbody>
            ${serverRows}
          </tbody>
        </table>

        ${errorBox}

        <div style="margin-top: 30px; padding-top: 15px; border-top: 1px solid #e0e0e0; font-size: 12px; color: #70757a; text-align: center;">
          <p style="margin: 0;">This automated alert was dispatched by AutoVyn RPA Schedular Engine.</p>
          <p style="margin: 4px 0 0 0;">Configured Recipient: <strong>${recipient}</strong> | Server: CloudPanel UAT</p>
        </div>
      </div>
    `;

    console.log(`[RPA-EMAIL-ALERT] Sending RPA ${action.toUpperCase()} summary alert email to: ${recipient}...`);
    try {
      await transporter.sendMail({
        from: `"AutoVyn RPA Engine" <${process.env.EMAIL_USER || "AUTOVYN.MAILER@gmail.com"}>`,
        to: recipient,
        subject,
        html,
      });
      console.log(`✅ [RPA-EMAIL-ALERT] Alert email sent successfully to ${recipient}`);
    } catch (primaryErr) {
      console.warn(`[RPA-EMAIL-ALERT] Primary SMTP failed (${primaryErr.message}). Retrying with secondary transport...`);
      const backupTransporter = nodemailer.createTransport({
        service: "gmail",
        auth: {
          user: "automailerautovyn@gmail.com",
          pass: "azucvdumhwegelzg",
        },
      });
      await backupTransporter.sendMail({
        from: `"AutoVyn RPA Engine" <automailerautovyn@gmail.com>`,
        to: recipient,
        subject,
        html,
      });
      console.log(`✅ [RPA-EMAIL-ALERT] Secondary email sent successfully to ${recipient}`);
    }
  } catch (err) {
    console.error(`[RPA-EMAIL-ALERT] Error while creating/sending batch summary email:`, err.message);
  }
}

/**
 * Shared Core Automation Executor:
 * Takes a prepared list of servers and executes FreeRDP/vynfinance automation sequentially
 */
async function executeBatchServersAutomation({
  serversToRun,
  action,
  compcode,
  customDateFrom,
  customDateUpto,
  force,
  direct,
  isExpress,
  req,
  res,
  loggerName,
  customEmailProcesses = null,
}) {
  const executionSummary = {
    action,
    dealer: compcode,
    serversProcessed: 0,
    jobsEnqueued: 0,
    jobsExecuted: 0,
    skippedDuplicates: 0,
    details: [],
    errors: [],
  };

  // Sort by execution_order if present
  serversToRun.sort((a, b) => (a.execution_order || 999) - (b.execution_order || 999) || a.id - b.id);

  // Immediate HTTP response for browser / Cloudflare requests to avoid 524 Timeout (Cloudflare drops requests after 100s)
  if (isExpress && !res.headersSent && req.query?.wait !== "true" && req.query?.sync !== "true") {
    res.status(200).json({
      success: true,
      status: "PROCESSING_IN_BACKGROUND",
      message: `RPA Schedular (${action.toUpperCase()}) started in background for ${serversToRun.length} server(s). Execution running without Cloudflare timeout.`,
      action: action,
      target: req.query?.shortcut || req.query?.shortcuts || "all",
      serversCount: serversToRun.length,
      servers: serversToRun.map((s) => ({
        id: s.id,
        name: s.server_name,
        ip: s.server_ip,
        shortcut: s.shortcut_name,
      })),
      note: "Execution takes ~5-8 minutes across all servers. Monitor progress in PM2 logs: pm2 logs rpa_backend",
      startedAt: new Date().toISOString(),
    });
  }

  let sequelize = null;
  let logger = null;
  try {
    sequelize = await dbname({ query: "", headers: { compcode, name: "schedualer" } }, compcode);
    logger = new SchedulerLogger(null, loggerName || `RPA_VYNFINANCE_${action.toUpperCase()}`, compcode);

    if (force) {
      try {
        await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compcode);
      } catch (_) {}
    }

    const notWindowsDriver = getDesktopDriver() !== "windows";

    for (let i = 0; i < serversToRun.length; i++) {
      const server = serversToRun[i];
      executionSummary.serversProcessed++;
      const srvStartTime = Date.now();

      const rdpUsername = (server.rdp_username || "").trim();
      const rdpPassword = (server.rdp_password || "").trim();
      const appUsername = (server.app_username || "").trim();
      const appPassword = (server.app_password || "").trim();
      const shortcutName = (server.shortcut_name || "").trim();

      const effectiveAction = action;
      const isMergeTarget = effectiveAction === "merge";
      const submitButton = isMergeTarget ? "ok" : effectiveAction;
      const isDmsTarget = effectiveAction === "dms" || /unicorn|dms/i.test(shortcutName) || /unicorn|dms/i.test(server.server_name || "");

      console.log(`[RPA-${action.toUpperCase()}-SCHEDULER] Processing Server #${server.id}: '${server.server_name}' [Shortcut: ${shortcutName}, Action: ${effectiveAction}] (${compcode}) (${i + 1}/${serversToRun.length})`);

      if (!shortcutName || !rdpPassword || (!isDmsTarget && !appPassword)) {
        const errTxt = `Missing shortcut or credentials for Server #${server.id} (${server.server_name}) in RPA_Vynfinance_Servers.`;
        executionSummary.errors.push({ dealer: compcode, serverId: server.id, serverName: server.server_name, error: errTxt });
        executionSummary.details.push({
          dealer: compcode,
          serverId: server.id,
          serverName: server.server_name,
          shortcut: shortcutName,
          status: "FAILED",
          message: errTxt,
          error: errTxt,
          durationMs: Date.now() - srvStartTime,
        });
        await rpaModel.updateVynfinanceServerRunStatus(server.id, "FAILED", errTxt, compcode);
        continue;
      }

      // Date Range calculation based on server's date_range_mode or manual override
      const formatToRpaDate = (val) => {
        if (!val) return val;
        const s = String(val).trim();
        if (/^\d{2}\/\d{2}\/\d{2}$/.test(s)) return s;
        const parsed = moment(s, ["YYYY-MM-DD", "DD/MM/YYYY", "DD-MM-YYYY", "DD/MM/YY"], true);
        return parsed.isValid() ? parsed.format("DD/MM/YY") : s;
      };
      let dateFrom = formatToRpaDate(customDateFrom);
      let dateUpto = formatToRpaDate(customDateUpto);
      if (!dateFrom || !dateUpto) {
        if (server.date_range_mode === "today") {
          dateFrom = moment().format("DD/MM/YY");
          dateUpto = moment().format("DD/MM/YY");
        } else {
          dateFrom = moment().format("01/MM/YY");
          dateUpto = moment().format("DD/MM/YY");
        }
      }

      // Desktop driver determination (Windows or Linux can execute directly if tools installed)
      const desktopDriver = getDesktopDriver();
      const hasLinuxTools = desktopDriver === "linux" ? hasLinuxDesktopTools() : true;
      const forceQueue = process.env.RPA_FORCE_QUEUE === "true" ||
                         (isExpress && (req.query?.queue === "true" || req.body?.queue === true)) ||
                         (desktopDriver === "linux" && !hasLinuxTools);
      const shouldQueue = forceQueue && !direct;

      if (shouldQueue) {
        console.log(`[RPA-${action.toUpperCase()}-SCHEDULER] ${describeDesktopDriver()} (Queue Mode). Enqueuing Job in dbo.RPA_Jobs for Server #${server.id}...`);
        try {
          if (force) {
            try {
              await sequelize.query(
                `UPDATE dbo.RPA_Jobs 
                 SET Status = 'CANCELLED', Error_Details = 'Cancelled by forced re-enqueue'
                 WHERE Server_Id = :serverId AND Status IN ('READY_FOR_UPLOAD', 'UPLOADING', 'FAILED')`,
                { replacements: { serverId: server.id } }
              );
            } catch (_) {}
          }

          const blocking = await findBlockingDesktopJob(sequelize, server.id);
          if (blocking) {
            const skipMsg = `duplicate enqueue skipped: Job #${blocking.Job_Id} for Server #${server.id} is ${blocking.Status}.`;
            console.warn(`[RPA-${action.toUpperCase()}-SCHEDULER] ${skipMsg}`);
            executionSummary.skippedDuplicates++;
            if (logger) logger.addSkip(1);
            executionSummary.details.push({
              dealer: compcode,
              serverId: server.id,
              serverName: server.server_name,
              shortcut: shortcutName,
              status: "SKIPPED_DUPLICATE",
              jobId: blocking.Job_Id,
            });
            continue;
          }

          const queuedJob = await rpaModel.createJob(
            {
              jobType: "VYNFINANCE_DESKTOP",
              serverId: server.id,
              attachmentName: shortcutName,
              filePath: `utils/shortcuts/${shortcutName}`,
              senderEmail: "SCHEDULER",
              emailSubject: `VYNFINANCE Desktop Automation - ${server.server_name}`,
              status: "READY_FOR_UPLOAD",
              resultDetails: JSON.stringify({
                serverId: server.id,
                serverName: server.server_name,
                shortcut: shortcutName,
                dateFrom,
                dateUpto,
                submitButton,
                action: isDmsTarget ? "dms" : "full",
                dmsyncPath: server.dmsync_path || "",
                queuedBy: notWindowsDriver ? "LINUX_SERVER" : "MANUAL_API",
              }),
            },
            compcode
          );

          await rpaModel.logJobEvent(
            queuedJob.Job_Id,
            "JOB_ENQUEUED",
            `Enqueued by Scheduler for Server #${server.id} ('${server.server_name}').`,
            { serverId: server.id, shortcut: shortcutName },
            compcode
          );

          executionSummary.jobsEnqueued++;
          if (logger) logger.addImpact(`RPA_${action.toUpperCase()}_ENQUEUED`, queuedJob.Job_Id, 1);
          executionSummary.details.push({
            dealer: compcode,
            serverId: server.id,
            serverName: server.server_name,
            shortcut: shortcutName,
            status: "QUEUED",
            jobId: queuedJob.Job_Id,
            durationMs: Date.now() - srvStartTime,
          });
          continue;
        } catch (queueErr) {
          console.error(`[RPA-${action.toUpperCase()}-SCHEDULER] Failed to enqueue Job for Server #${server.id}:`, queueErr.message);
          executionSummary.errors.push({ dealer: compcode, serverId: server.id, error: queueErr.message });
          continue;
        }
      }

      // Direct Execution Mode
      try {
        console.log(`[RPA-${action.toUpperCase()}-SCHEDULER] Running Direct RPA Execution for Server #${server.id} ('${server.server_name}')...`);
        let directJob = null;
        try {
          directJob = await rpaModel.createJob(
            {
              jobType: "VYNFINANCE_DESKTOP",
              serverId: server.id,
              attachmentName: shortcutName,
              filePath: `utils/shortcuts/${shortcutName}`,
              senderEmail: "SCHEDULER_API",
              emailSubject: `VYNFINANCE Desktop Automation - ${server.server_name}`,
              status: "PROCESSING",
              resultDetails: JSON.stringify({
                serverId: server.id,
                serverName: server.server_name,
                shortcut: shortcutName,
                dateFrom,
                dateUpto,
                submitButton,
                action: isDmsTarget ? "dms" : "full",
                dmsyncPath: server.dmsync_path || "",
                executedBy: isExpress ? "API_DIRECT" : "SCHEDULER_DIRECT",
              }),
            },
            compcode
          );
        } catch (_) {}

        const result = await vynfinanceService.runVynfinanceAutomation({
          username: appUsername,
          password: appPassword,
          rdpUsername,
          rdpPassword,
          serverIp: server.server_ip,
          serverId: server.id,
          dateFrom,
          dateUpto,
          submitButton,
          action: isDmsTarget ? "dms" : "full",
          shortcut: shortcutName,
          emailProcesses: customEmailProcesses || (Array.isArray(server.email_processes) ? server.email_processes : undefined),
          force: !!force,
          compCode: compcode,
          jobId: directJob?.Job_Id,
        });

        const srvSuccess = result.success;
        if (directJob?.Job_Id) {
          await rpaModel.updateJobStatus(
            directJob.Job_Id,
            {
              status: srvSuccess ? "COMPLETED" : "FAILED",
              errorDetails: srvSuccess ? null : (result.message || "Automation failed"),
            },
            compcode
          ).catch(() => null);
        }

        await rpaModel.updateVynfinanceServerRunStatus(
          server.id,
          srvSuccess ? "SUCCESS" : "FAILED",
          result.message || (srvSuccess ? "Automation completed" : "Automation failed"),
          compcode
        );

        executionSummary.jobsExecuted++;
        if (srvSuccess) {
          if (logger) logger.addImpact(`RPA_${action.toUpperCase()}_SUCCESS`, server.id, 1);
        } else {
          console.error(`❌ [RPA-${action.toUpperCase()}-SCHEDULER] Server #${server.id} ('${server.server_name}') failed: ${result.message || "Automation failed"}`);
          executionSummary.errors.push({
            dealer: compcode,
            serverId: server.id,
            serverName: server.server_name,
            error: result.message || "Automation failed",
          });
        }

        executionSummary.details.push({
          dealer: compcode,
          serverId: server.id,
          serverName: server.server_name,
          shortcut: shortcutName,
          status: srvSuccess ? "SUCCESS" : "FAILED",
          jobId: directJob?.Job_Id || null,
          message: result.message,
          durationMs: Date.now() - srvStartTime,
        });
      } catch (execErr) {
        console.error(`[RPA-${action.toUpperCase()}-SCHEDULER] Execution Error on Server #${server.id}:`, execErr.message);
        await rpaModel.updateVynfinanceServerRunStatus(server.id, "FAILED", execErr.message, compcode);
        executionSummary.errors.push({ dealer: compcode, serverId: server.id, serverName: server.server_name, error: execErr.message });
        executionSummary.details.push({
          dealer: compcode,
          serverId: server.id,
          serverName: server.server_name,
          shortcut: shortcutName,
          status: "FAILED",
          message: execErr.message,
          error: execErr.message,
          durationMs: Date.now() - srvStartTime,
        });
      } finally {
        if (i < serversToRun.length - 1) {
          const nextServer = serversToRun[i + 1];
          console.log(`[RPA-${action.toUpperCase()}-SCHEDULER] Server #${server.id} finished. Waiting 5s before next Server #${nextServer.id}...`);
          try {
            await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compcode);
            await new Promise((resolve) => setTimeout(resolve, 5000));
          } catch (_) {}
        }
      }
    }
  } catch (globalErr) {
    executionSummary.errors.push({ global: globalErr.message });
    console.error(`Global RPA ${action} Schedular error:`, globalErr.message);
  } finally {
    if (sequelize) {
      try { await sequelize.close(); } catch (_) {}
    }
    if (logger) {
      try {
        await logger.save();
        writeDailySchedulerLog(logger.toJSON());
      } catch (_) {}
    }
  }

  console.log(`✅ [RPA-${action.toUpperCase()}-SCHEDULER] Summary:`, {
    action,
    serversProcessed: executionSummary.serversProcessed,
    jobsExecuted: executionSummary.jobsExecuted,
    errorsCount: executionSummary.errors.length,
  });

  // Send batch summary email (alerts if any fail, reports success count & details)
  try {
    await sendRpaBatchSummaryEmail({ executionSummary, compcode, action });
  } catch (mailErr) {
    console.error(`[RPA-${action.toUpperCase()}-SCHEDULER] sendRpaBatchSummaryEmail error:`, mailErr.message);
  }

  // if (action === "dms") {
  //   try {
  //     const { sendRpaWhatsAppAlert } = require("./rpaStudio.service");
  //     if (typeof sendRpaWhatsAppAlert === "function") {
  //       const srvList = executionSummary.servers || [];
  //       const okCount = srvList.filter((s) => s.status === "SUCCESS" || s.success === true).length;
  //       const failCount = srvList.length - okCount;
  //       const details = srvList
  //         .map((s) => {
  //           const name = s.serverName || s.shortcut || "DMS";
  //           const ok = s.status === "SUCCESS" || s.success === true;
  //           return `${name}: ${ok ? "OK" : "FAILED"}`;
  //         })
  //         .join(", ");
  //       await sendRpaWhatsAppAlert({
  //         compCode: compcode,
  //         dealerName: `All DMS (${srvList.length || executionSummary.serversProcessed})`,
  //         processName: "DMS Integration",
  //         statusMessage: srvList.length > 0
  //           ? `${okCount} OK, ${failCount} FAILED | ${details}`
  //           : (executionSummary.errors.length === 0 ? `SUCCESS (${executionSummary.serversProcessed})` : `FAILED - ${executionSummary.errors[0]}`),
  //       });
  //     }
  //   } catch (_) {}
  // }


if (action === "dms") {
  try {
    const { sendRpaWhatsAppAlert } = require("./rpaStudio.service");

    if (typeof sendRpaWhatsAppAlert === "function") {
      const srvList = executionSummary.servers || [];
      const errors = executionSummary.errors || [];

      const okCount = srvList.filter(
        (s) => s.status === "SUCCESS" || s.success === true
      ).length;

      const failCount = srvList.length - okCount;

      const details = srvList
        .map((s) => {
          const name = s.serverName || s.shortcut || "DMS";
          const ok = s.status === "SUCCESS" || s.success === true;
          return `${name}: ${ok ? "OK" : "FAILED"}`;
        })
        .join(", ");

      await sendRpaWhatsAppAlert({
        compCode: compcode,
        dealerName: `All DMS (${srvList.length || executionSummary.serversProcessed || 0})`,
        processName: "DMS Integration",
        statusMessage: srvList.length > 0
          ? `${okCount} OK, ${failCount} FAILED | ${details}`
          : (
              errors.length === 0
                ? `SUCCESS (${executionSummary.serversProcessed || 0})`
                : `FAILED - ${errors[0]}`
            ),
      });
    }
  } catch (error) {
    console.error("[DMS WHATSAPP ALERT ERROR]", error);
  }
}


  if (isExpress && !res.headersSent) {
    return res.status(200).json({
      success: executionSummary.errors.length === 0,
      message: executionSummary.errors.length === 0
        ? `RPA ${action.toUpperCase()} Schedular executed successfully`
        : `RPA ${action.toUpperCase()} Schedular executed with one or more errors`,
      summary: executionSummary,
    });
  }

  return executionSummary;
}

/**
 * ==============================================================================
 * DEDICATED EMAIL SCHEDULER:
 * Runs Email report generation for ALL active email servers (or requested shortcut)
 * Route: GET/POST /api/rpa/scheduler/run-email
 * ==============================================================================
 */
async function runEmailScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  if (isExpress) {
    if (req?.setTimeout) req.setTimeout(600000);
    if (res?.setTimeout) res.setTimeout(600000);
  }

  const defaultComp = process.env.RPA_COMP_CODE ;
  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || defaultComp)
    : (typeof param1 === "string" ? param1 : defaultComp);

  const opts = (!isExpress && param2 && typeof param2 === "object") ? param2 : {};
  const requestedShortcut = isExpress
    ? (req.query?.shortcut || req.query?.shortcuts || req.query?.server || req.query?.serverId || req.body?.shortcut || null)
    : (opts.shortcut || opts.shortcuts || opts.server || opts.serverId || null);
  const customDateFrom = isExpress ? (req.query?.dateFrom || req.body?.dateFrom || null) : (opts.dateFrom || null);
  const customDateUpto = isExpress ? (req.query?.dateUpto || req.body?.dateUpto || null) : (opts.dateUpto || null);
  const rawProcessOverride = isExpress ? (req.query?.process || req.query?.processes || req.body?.process || req.body?.processes || null) : (opts.process || opts.processes || opts.emailProcesses || null);
  const customEmailProcesses = rawProcessOverride ? rpaModel.normalizeEmailProcesses(rawProcessOverride, null) : null;
  const force = isExpress ? (req.query?.force === "true" || req.body?.force === true || req.query?.force === undefined) : (opts.force !== undefined ? !!opts.force : true);
  const direct = isExpress ? (req.query?.direct === "true" || req.body?.direct === true) : !!opts.direct;

  console.log("⚡ [RPA-EMAIL-SCHEDULER] Starting Email Generation...", {
    compcode,
    requestedShortcut: requestedShortcut || "ALL_ACTIVE_EMAIL_SERVERS",
    customDateFrom,
    customDateUpto,
    force,
  });

  if (!force) {
    const isEmailConfig = await rpaModel.getRpaConfig("RPA_EMAIL_ACTIVE", compcode, "true");
    const isEmailActive = String(isEmailConfig).toLowerCase() !== "false" && String(isEmailConfig) !== "0";
    if (!isEmailActive) {
      const skipMsg = "Email Scheduler is currently INACTIVE (Paused) in configuration.";
      console.log(`[RPA-EMAIL-SCHEDULER] ⏸️ ${skipMsg}`);
      if (isExpress && !res.headersSent) {
        return res.status(200).json({ success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false });
      }
      return { success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false };
    }
  }

  // Fetch servers strictly for this company
  const allServers = await rpaModel.getVynfinanceServers(compcode);
  let activeServers = (allServers || []).filter((s) => (force ? true : s.is_active));
  if (activeServers.length === 0 && allServers.length > 0) activeServers = [...allServers];

  let serversToRun = [];
  const isAllEmailTarget = !requestedShortcut || 
    /^(all|email|all_active_email_servers)$/i.test(requestedShortcut.trim());

  if (!isAllEmailTarget) {
    serversToRun = filterServersByTarget(activeServers, allServers, requestedShortcut, "email");
  } else {
    // RUN ALL ACTIVE EMAIL SERVERS (strictly requires is_active AND is_email_active)
    serversToRun = (allServers || []).filter(
      (s) => Boolean(s.is_active) && Boolean(s.is_email_active)
    );
    if (serversToRun.length === 0) {
      // Smart Fallback: Pick active servers that are not exclusively DMS
      serversToRun = (allServers || []).filter(
        (s) =>
          Boolean(s.is_active) &&
          (!s.submit_action || !/dms/i.test(s.submit_action)) &&
          !/unicorn/i.test(s.shortcut_name || "") &&
          !/unicorn|dms/i.test(s.server_name || "")
      );
    }
  }

  if (serversToRun.length === 0) {
    const noServerMsg = "No active servers found with Email Dispatch enabled.";
    console.warn(`[RPA-EMAIL-SCHEDULER] ${noServerMsg}`);
    if (isExpress && !res.headersSent) {
      return res.status(200).json({ success: true, status: "NO_SERVERS", message: noServerMsg, serversCount: 0, servers: [] });
    }
    return { success: true, message: noServerMsg, serversCount: 0, servers: [] };
  }

  return executeBatchServersAutomation({
    serversToRun,
    action: "email",
    compcode,
    customDateFrom,
    customDateUpto,
    force,
    direct,
    isExpress,
    req,
    res,
    loggerName: "RPA_VYNFINANCE_EMAIL",
    customEmailProcesses,
  });
}

/**
 * ==============================================================================
 * DEDICATED DMS SCHEDULER:
 * Runs DMS Fin Data sync for ALL active DMS servers (or requested shortcut)
 * Route: GET/POST /api/rpa/scheduler/run-dms
 * ==============================================================================
 */
async function runDmsScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  if (isExpress) {
    if (req?.setTimeout) req.setTimeout(600000);
    if (res?.setTimeout) res.setTimeout(600000);
  }

  const defaultComp = process.env.RPA_COMP_CODE ;
  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || defaultComp)
    : (typeof param1 === "string" ? param1 : defaultComp);

  const opts = (!isExpress && param2 && typeof param2 === "object") ? param2 : {};
  const requestedShortcut = isExpress
    ? (req.query?.shortcut || req.query?.shortcuts || req.query?.server || req.query?.serverId || req.body?.shortcut || null)
    : (opts.shortcut || opts.shortcuts || opts.server || opts.serverId || null);
  const customDateFrom = isExpress ? (req.query?.dateFrom || req.body?.dateFrom || null) : (opts.dateFrom || null);
  const customDateUpto = isExpress ? (req.query?.dateUpto || req.body?.dateUpto || null) : (opts.dateUpto || null);
  const rawProcessOverride = isExpress ? (req.query?.process || req.query?.processes || req.body?.process || req.body?.processes || null) : (opts.process || opts.processes || opts.emailProcesses || null);
  const customEmailProcesses = rawProcessOverride ? rpaModel.normalizeEmailProcesses(rawProcessOverride, null) : null;
  const force = isExpress ? (req.query?.force === "true" || req.body?.force === true || req.query?.force === undefined) : (opts.force !== undefined ? !!opts.force : true);
  const direct = isExpress ? (req.query?.direct === "true" || req.body?.direct === true) : !!opts.direct;

  console.log("⚡ [RPA-DMS-SCHEDULER] Starting DMS Sync...", {
    compcode,
    requestedShortcut: requestedShortcut || "ALL_ACTIVE_DMS_SERVERS",
    customDateFrom,
    customDateUpto,
    force,
  });

  if (!force) {
    const isDmsConfig = await rpaModel.getRpaConfig("RPA_DMS_ACTIVE", compcode, "true");
    const isDmsActive = String(isDmsConfig).toLowerCase() !== "false" && String(isDmsConfig) !== "0";
    if (!isDmsActive) {
      const skipMsg = "DMS Scheduler is currently INACTIVE (Paused) in configuration.";
      console.log(`[RPA-DMS-SCHEDULER] ⏸️ ${skipMsg}`);
      if (isExpress && !res.headersSent) {
        return res.status(200).json({ success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false });
      }
      return { success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false };
    }
  }

  // Fetch servers strictly for this company
  const allServers = await rpaModel.getVynfinanceServers(compcode);
  const onlyEnabledServers = (allServers || []).filter((s) => Boolean(s.is_active));
  let activeServers = force ? (onlyEnabledServers.length > 0 ? onlyEnabledServers : (allServers || [])) : onlyEnabledServers;

  let serversToRun = [];
  const isAllDmsTarget = !requestedShortcut || 
    /^(all|dms|all_active_dms_servers)$/i.test(requestedShortcut.trim());

  if (!isAllDmsTarget) {
    serversToRun = filterServersByTarget(activeServers, allServers, requestedShortcut, "dms");
  } else {
    // RUN ALL ACTIVE DMS SERVERS (where Server is Active AND DMS is ON)
    serversToRun = onlyEnabledServers.filter((s) => Boolean(s.is_dms_active));
    // Smart Fallback 1: Dedicated DMS servers that are active
    if (serversToRun.length === 0) {
      serversToRun = onlyEnabledServers.filter(
        (s) =>
          ((s.submit_action && /dms/i.test(s.submit_action)) ||
           /unicorn|dms/i.test(s.shortcut_name || "") ||
           /unicorn|dms/i.test(s.server_name || ""))
      );
    }
    // Smart Fallback 2: If force=true and none marked active, check any server marked is_dms_active
    if (serversToRun.length === 0 && force) {
      serversToRun = (allServers || []).filter((s) => Boolean(s.is_dms_active));
    }
  }

  if (serversToRun.length === 0) {
    const noServerMsg = "No active servers found with DMS Sync enabled.";
    console.warn(`[RPA-DMS-SCHEDULER] ${noServerMsg}`);
    if (isExpress && !res.headersSent) {
      return res.status(200).json({ success: true, status: "NO_SERVERS", message: noServerMsg, serversCount: 0, servers: [] });
    }
    return { success: true, message: noServerMsg, serversCount: 0, servers: [] };
  }

  return executeBatchServersAutomation({
    serversToRun,
    action: "dms",
    compcode,
    customDateFrom,
    customDateUpto,
    force,
    direct,
    isExpress,
    req,
    res,
    loggerName: "RPA_VYNFINANCE_DMS",
  });
}

/**
 * ==============================================================================
 * DEDICATED MERGE EXCEL SCHEDULER (SUWALKA 5-SHEET MERGE & EMAIL):
 * Runs Suwalka 5-Sheet Excel Merge & Consolidated Email Dispatch (submit=ok)
 * Route: GET/POST /api/rpa/scheduler/run-merge
 * ==============================================================================
 */
async function runMergeExcelScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  if (isExpress) {
    if (req?.setTimeout) req.setTimeout(1800000);
    if (res?.setTimeout) res.setTimeout(1800000);
  }

  const defaultComp = process.env.RPA_COMP_CODE ;
  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || defaultComp)
    : (typeof param1 === "string" ? param1 : defaultComp);

  const opts = (!isExpress && param2 && typeof param2 === "object") ? param2 : {};
  const requestedShortcut = isExpress
    ? (req.query?.shortcut || req.query?.shortcuts || req.query?.server || req.query?.serverId || req.body?.shortcut || null)
    : (opts.shortcut || opts.shortcuts || opts.server || opts.serverId || null);
  const customDateFrom = isExpress ? (req.query?.dateFrom || req.body?.dateFrom || null) : (opts.dateFrom || null);
  const customDateUpto = isExpress ? (req.query?.dateUpto || req.body?.dateUpto || null) : (opts.dateUpto || null);
  const rawProcessOverride = isExpress ? (req.query?.process || req.query?.processes || req.body?.process || req.body?.processes || null) : (opts.process || opts.processes || opts.emailProcesses || null);
  const customEmailProcesses = rawProcessOverride ? rpaModel.normalizeEmailProcesses(rawProcessOverride, null) : null;
  const force = isExpress ? (req.query?.force === "true" || req.body?.force === true || req.query?.force === undefined) : (opts.force !== undefined ? !!opts.force : true);
  const direct = isExpress ? (req.query?.direct === "true" || req.body?.direct === true) : !!opts.direct;

  console.log("⚡ [RPA-MERGE-SCHEDULER] Starting Suwalka 5-Sheet Merge Excel...", {
    compcode,
    requestedShortcut: requestedShortcut || "ALL_ACTIVE_MERGE_SERVERS",
    customDateFrom,
    customDateUpto,
    force,
  });

  if (!force) {
    const isMergeConfig = await rpaModel.getRpaConfig("RPA_MERGE_ACTIVE", compcode, "true");
    const isMergeActive = String(isMergeConfig).toLowerCase() !== "false" && String(isMergeConfig) !== "0";
    if (!isMergeActive) {
      const skipMsg = "Merge Excel Scheduler is currently INACTIVE (Paused) in configuration.";
      console.log(`[RPA-MERGE-SCHEDULER] ⏸️ ${skipMsg}`);
      if (isExpress && !res.headersSent) {
        return res.status(200).json({ success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false });
      }
      return { success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false };
    }
  }

  const allServers = await rpaModel.getVynfinanceServers(compcode);
  let activeServers = (allServers || []).filter((s) => (force ? true : s.is_active));
  if (activeServers.length === 0 && allServers.length > 0) activeServers = [...allServers];

  let serversToRun = [];
  const isAllMergeTarget = !requestedShortcut ||
    /^(all|merge|merge_excel|all_active_merge_servers)$/i.test(requestedShortcut.trim());

  if (!isAllMergeTarget) {
    serversToRun = filterServersByTarget(activeServers, allServers, requestedShortcut, "merge");
  } else {
    serversToRun = (allServers || []).filter(
      (s) => Boolean(s.is_active) && Boolean(s.is_merge_active)
    );
    if (serversToRun.length === 0 && !(allServers || []).some((s) => Boolean(s.is_merge_active))) {
      serversToRun = (allServers || []).filter(
        (s) => Boolean(s.is_active) && /suwalka|outstanding|startup1/i.test(`${s.shortcut_name || ""} ${s.server_name || ""}`)
      );
    }
    if (serversToRun.length === 0 && force) {
      serversToRun = (allServers || []).filter((s) => Boolean(s.is_merge_active));
    }
  }

  if (serversToRun.length === 0) {
    const noServerMsg = "No active Suwalka / Merge Excel server found in Database Vault.";
    console.warn(`[RPA-MERGE-SCHEDULER] ${noServerMsg}`);
    if (isExpress && !res.headersSent) {
      return res.status(200).json({ success: true, status: "NO_SERVERS", message: noServerMsg, serversCount: 0, servers: [] });
    }
    return { success: true, message: noServerMsg, serversCount: 0, servers: [] };
  }

  return executeBatchServersAutomation({
    serversToRun,
    action: "merge",
    compcode,
    customDateFrom,
    customDateUpto,
    force,
    direct,
    isExpress,
    req,
    res,
    loggerName: "RPA_VYNFINANCE_MERGE",
  });
}

// Aliases for 100% backward compatibility
const runRpaEmailScheduler = runEmailScheduler;
const runUnicornScheduler = runDmsScheduler;
const runMergeScheduler = runMergeExcelScheduler;

/**
 * Run ONLY Rana Motors RPA Email Scheduler
 * Route: GET/POST /api/rpa/scheduler/run-rana
 */
async function runRanaEmailScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  if (isExpress) {
    param1.query = param1.query || {};
    param1.query.shortcut = param1.query.shortcut || "Rana motors Startup";
    return runEmailScheduler(param1, param2);
  }
  const compcode = typeof param1 === "string" ? param1 : (process.env.RPA_COMP_CODE);
  const opts = (param2 && typeof param2 === "object" && param2) ? { ...param2 } : {};
  opts.shortcut = opts.shortcut || "Rana motors Startup";
  return runEmailScheduler(compcode, opts);
}

/**
 * Run ONLY Rana Motors DMS Scheduler
 * Route: GET/POST /api/rpa/scheduler/run-rana-dms
 */
async function runRanaDmsScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  if (isExpress) {
    param1.query = param1.query || {};
    param1.query.shortcut = param1.query.shortcut || "Rana";
    return runDmsScheduler(param1, param2);
  }
  const compcode = typeof param1 === "string" ? param1 : (process.env.RPA_COMP_CODE );
  const opts = (param2 && typeof param2 === "object" && param2) ? { ...param2 } : {};
  opts.shortcut = opts.shortcut || "Rana";
  return runDmsScheduler(compcode, opts);
}

/**
 * Run ONLY Suwalka Motors 5-Sheet Merge Excel & Email Scheduler
 * Route: GET/POST /api/rpa/scheduler/run-suwalka
 */
async function runSuwalkaEmailScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  if (isExpress) {
    param1.query = param1.query || {};
    param1.query.shortcut = param1.query.shortcut || "Suwalka Motors Start-up";
    return runMergeExcelScheduler(param1, param2);
  }
  const compcode = typeof param1 === "string" ? param1 : (process.env.RPA_COMP_CODE );
  const opts = (param2 && typeof param2 === "object" && param2) ? { ...param2 } : {};
  opts.shortcut = opts.shortcut || "Suwalka Motors Start-up";
  return runMergeExcelScheduler(compcode, opts);
}

/**
 * Attendance Download Scheduler
 * Route: GET/POST /api/rpa/scheduler/run-attendance
 */
async function runRpaAttendanceDownloadScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  if (isExpress) {
    if (req?.setTimeout) req.setTimeout(600000); // 10 minutes timeout for long-running RPA execution
    if (res?.setTimeout) res.setTimeout(600000);
  }

  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode )
    : (typeof param1 === "string" ? param1 : "devteam");

  let dateFrom;
  let dateTo;

  if (isExpress) {
    dateFrom = req.query?.dateFrom || req.body?.dateFrom || moment().format("YYYY-MM-01");
    dateTo = req.query?.dateTo || req.body?.dateTo || moment().format("YYYY-MM-DD");
  } else {
    const opts = (param2 && typeof param2 === "object") ? param2 : {};
    dateFrom = opts.dateFrom || moment().format("YYYY-MM-01");
    dateTo = opts.dateTo || moment().format("YYYY-MM-DD");
  }

  const startTime = new Date();
  console.log(`📥 [RPA-SCHEDULER] Starting Attendance Report Download (${dateFrom} to ${dateTo})...`);

  const isForced = isExpress ? (req.query?.force === "true" || req.body?.force === true) : !!(param2 && param2.force);
  if (!isForced) {
    const isAttConfig = await rpaModel.getRpaConfig("RPA_ATTENDANCE_ACTIVE", compcode, "true");
    const isAttActive = String(isAttConfig).toLowerCase() !== "false" && String(isAttConfig) !== "0";
    if (!isAttActive) {
      const skipMsg = "Attendance Scheduler is currently INACTIVE (Paused) in configuration.";
      console.log(`[RPA-SCHEDULER] ⏸️ ${skipMsg}`);
      if (isExpress && !res.headersSent) {
        return res.status(200).json({ success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false });
      }
      return { success: true, status: "SKIPPED_INACTIVE", message: skipMsg, active: false };
    }
  }

  let logger;
  try {
    logger = new SchedulerLogger(null, "Rpa_Attendance_Scheduler", compcode);
  } catch (_) {}

  try {
    const result = await attendanceService.getAttendanceReport({
      dateFrom,
      dateTo,
      headless: true,
      buttonText: "Download Attendance (Single Line)",
    });

    const executionSummary = {
      task: "ATTENDANCE_REPORT_DOWNLOAD",
      dateFrom,
      dateTo,
      fileName: result.fileName,
      filePath: result.filePath,
      fileSizeBytes: result.fileSizeBytes,
      success: true,
      durationMs: Date.now() - startTime.getTime(),
    };

    if (logger) {
      logger.addImpact("REPORT_DOWNLOADED", result.fileName, 1);
      try {
        await logger.save();
      } catch (_) {}
    }

    writeDailySchedulerLog(executionSummary);

    if (isExpress) {
      return res.status(200).json({
        success: true,
        message: "Attendance Report downloaded successfully to server.",
        summary: executionSummary,
        data: result,
      });
    }

    return executionSummary;
  } catch (err) {
    console.error("❌ [RPA-SCHEDULER] Attendance Download Error:", err.message);

    const errorSummary = {
      task: "ATTENDANCE_REPORT_DOWNLOAD",
      dateFrom,
      dateTo,
      success: false,
      error: err.message,
      durationMs: Date.now() - startTime.getTime(),
    };

    if (logger) {
      logger.setError(err);
      try {
        await logger.save();
      } catch (_) {}
    }

    writeDailySchedulerLog(errorSummary);

    if (isExpress) {
      return res.status(500).json({
        success: false,
        message: "Failed to run Attendance Download Scheduler",
        error: err.message,
      });
    }

    throw err;
  }
}

/**
 * Run ALL Active RPA Servers Scheduler (Auto Mode)
 * Every active server configured in dbo.RPA_Vynfinance_Servers runs sequentially
 * according to its own configured action (Email for email servers, DMS for DMS servers).
 * Route: GET/POST /api/rpa/scheduler/run-auto
 */
async function runAllActiveServersScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const compcode = isExpress
    ? (param1.query?.compcode || param1.headers?.compcode || process.env.RPA_COMP_CODE )
    : (typeof param1 === "string" ? param1 : (process.env.RPA_COMP_CODE ));
  const force = isExpress ? (param1.query?.force === "true" || param1.body?.force === true) : true;

  console.log("⚡ [RPA-AUTO-SCHEDULER] Running both DMS and Email schedulers sequentially...");
  const dmsRes = await runDmsScheduler(compcode, { force, direct: true });
  const emailRes = await runEmailScheduler(compcode, { force, direct: true });

  const summary = { dms: dmsRes, email: emailRes };
  if (isExpress && !param2.headersSent) {
    return param2.status(200).json({
      success: true,
      message: "Auto Master Scheduler completed (DMS + Email).",
      summary,
    });
  }
  return summary;
}

/**
 * MASTER TASK: Run Both Schedulers Sequentially (All Servers according to action + Attendance)
 * Route: GET/POST /api/rpa/scheduler/run-all
 */
async function runAllRpaSchedulers(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  if (isExpress) {
    if (req?.setTimeout) req.setTimeout(600000); // 10 minutes timeout for long-running RPA execution
    if (res?.setTimeout) res.setTimeout(600000);
  }

  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || process.env.RPA_COMP_CODE)
    : (typeof param1 === "string" ? param1 : process.env.RPA_COMP_CODE);

  const attendanceOptions = isExpress
    ? {
        dateFrom: req.query?.dateFrom || req.body?.dateFrom || null,
        dateTo: req.query?.dateTo || req.body?.dateTo || null,
      }
    : (typeof param2 === "object" && param2 ? param2 : {});

  const combinedSummary = {
    executedAt: new Date().toISOString(),
    tasks: {},
    allSuccess: true,
  };

  try {
    // 1. Run all active servers according to their configured action (Email for email servers, DMS for DMS servers)
    try {
      const serversRes = await runAllActiveServersScheduler(compcode, { direct: true });
      combinedSummary.tasks.servers = serversRes;
      if (!serversRes || (serversRes.errors && serversRes.errors.length > 0)) {
        combinedSummary.allSuccess = false;
      }
    } catch (sErr) {
      combinedSummary.tasks.servers = { success: false, error: sErr.message };
      combinedSummary.allSuccess = false;
    }

    // 2. Run attendance report download
    try {
      const attRes = await runRpaAttendanceDownloadScheduler(compcode, attendanceOptions);
      combinedSummary.tasks.attendance = attRes;
      if (!attRes || !attRes.success) {
        combinedSummary.allSuccess = false;
      }
    } catch (aErr) {
      combinedSummary.tasks.attendance = { success: false, error: aErr.message };
      combinedSummary.allSuccess = false;
    }

    if (isExpress) {
      return res.status(combinedSummary.allSuccess ? 200 : 207).json({
        success: combinedSummary.allSuccess,
        message: combinedSummary.allSuccess ? "All RPA scheduled tasks completed successfully." : "Some RPA scheduled tasks encountered errors.",
        summary: combinedSummary,
      });
    }

    return combinedSummary;
  } catch (err) {
    if (isExpress) {
      return res.status(500).json({
        success: false,
        message: "Global RPA Schedulers runner failed",
        error: err.message,
      });
    }
    throw err;
  }
}

// ==============================================================================
// AUTOMATED BACKGROUND CRON SCHEDULER SYSTEM (node-schedule)
// ==============================================================================
const registeredCronJobs = [];
let isSchedulerRunning = false;
const cronState = {
  initialized: true,
  enabled: false,
  lastRunAt: null,
  lastRunType: null,
  lastRunSummary: null,
};

async function getRpaCronStatus(req, res) {
  const isExpress = !!(req && res && typeof res.json === "function");
  const compCode = (isExpress ? (req.query?.compcode || req.headers?.compcode) : null) || process.env.RPA_COMP_CODE || "devteam";

  let dmsActive = true;
  let emailActive = true;
  let mergeActive = true;
  let attendanceActive = true;
  try {
    const dConf = await rpaModel.getRpaConfig("RPA_DMS_ACTIVE", compCode, "true");
    dmsActive = String(dConf).toLowerCase() !== "false" && String(dConf) !== "0";
    const eConf = await rpaModel.getRpaConfig("RPA_EMAIL_ACTIVE", compCode, "true");
    emailActive = String(eConf).toLowerCase() !== "false" && String(eConf) !== "0";
    const mConf = await rpaModel.getRpaConfig("RPA_MERGE_ACTIVE", compCode, "true");
    mergeActive = String(mConf).toLowerCase() !== "false" && String(mConf) !== "0";
    const aConf = await rpaModel.getRpaConfig("RPA_ATTENDANCE_ACTIVE", compCode, "true");
    attendanceActive = String(aConf).toLowerCase() !== "false" && String(aConf) !== "0";
  } catch (_) {}

  const statusData = {
    success: true,
    cronEnabled: cronState.enabled,
    initialized: cronState.initialized,
    pm2Instance: process.env.NODE_APP_INSTANCE ?? "standalone",
    isCurrentlyRunning: isSchedulerRunning,
    activeJobsCount: registeredCronJobs.length,
    schedulersStatus: {
      dms: dmsActive,
      email: emailActive,
      merge: mergeActive,
      attendance: attendanceActive,
    },
    jobs: registeredCronJobs.map((j) => ({
      name: j.name,
      cron: j.cron,
      nextInvocation: j.job?.nextInvocation ? j.job.nextInvocation().toISOString() : null,
    })),
    lastRunAt: cronState.lastRunAt,
    lastRunType: cronState.lastRunType,
    lastRunSummary: cronState.lastRunSummary,
    currentTime: new Date().toISOString(),
  };
  if (isExpress) {
    return res.json(statusData);
  }
  return statusData;
}

async function triggerRpaCronJob(req, res) {
  const isExpress = !!(req && res && typeof res.json === "function");
  const type = (isExpress ? (req.query?.type || req.body?.type) : (typeof req === "string" ? req : "auto")) || "auto";

  if (isSchedulerRunning) {
    const msg = "RPA Scheduler is currently executing another job. Please wait for it to complete.";
    if (isExpress) return res.status(409).json({ success: false, status: "BUSY", message: msg });
    return { success: false, status: "BUSY", message: msg };
  }

  if (isExpress && !res.headersSent) {
    res.json({
      success: true,
      status: "PROCESSING_IN_BACKGROUND",
      message: `RPA automated runner triggered manually for type '${type}'. Running in background.`,
      startedAt: new Date().toISOString(),
    });
  }

  const compcode = process.env.RPA_COMP_CODE || "devteam";
  isSchedulerRunning = true;
  cronState.lastRunAt = new Date().toISOString();
  cronState.lastRunType = `MANUAL_TRIGGER_${type.toUpperCase()}`;

  try {
    let summary;
    if (type === "dms") {
      summary = await runDmsScheduler(compcode, { direct: true });
    } else if (type === "email") {
      summary = await runRpaEmailScheduler(compcode, { direct: true, action: "email" });
    } else if (type === "merge" || type === "merge_excel") {
      summary = await runMergeExcelScheduler(compcode, { direct: true });
    } else {
      summary = await runAllActiveServersScheduler(compcode, { direct: true });
    }
    cronState.lastRunSummary = summary;
    return summary;
  } catch (err) {
    console.error(`❌ [RPA-CRON] Manual trigger failed:`, err.message);
    cronState.lastRunSummary = { error: err.message };
    throw err;
  } finally {
    isSchedulerRunning = false;
  }
}

function initRpaCronSchedulers() {
  console.log("ℹ️ [RPA-CRON] Background automated cron scheduler is DISABLED (manual API / UI trigger only).");
  cronState.enabled = false;
  cronState.initialized = true;

  // Cancel any existing jobs and keep queue empty
  for (const j of registeredCronJobs) {
    try { j.job?.cancel(); } catch (_) {}
  }
  registeredCronJobs.length = 0;
  return;
}

module.exports = {
  runEmailScheduler,
  runRpaEmailScheduler,
  runDmsScheduler,
  runMergeExcelScheduler,
  runMergeScheduler,
  runRanaEmailScheduler,
  runRanaDmsScheduler,
  runSuwalkaEmailScheduler,
  runUnicornScheduler,
  runAllActiveServersScheduler,
  runRpaAttendanceDownloadScheduler,
  runAllRpaSchedulers,
  initRpaCronSchedulers,
  getRpaCronStatus,
  triggerRpaCronJob,
};
