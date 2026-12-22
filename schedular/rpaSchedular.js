const fs = require("fs");
const path = require("path");
const os = require("os");
const moment = require("moment");
const vynfinanceService = require("../routes/rpa/vynfinance.service");
const attendanceService = require("../routes/rpa/attendance.service");
const rpaModel = require("../routes/rpa/rpa.model");
const SchedulerLogger = require("../utils/schedulerLogger");

/**
 * Append log entry into daily TXT file in scheduler_logs/
 */
function writeDailySchedulerLog(logData) {
  try {
    const today = new Date().toISOString().split("T")[0];
    const logDir = path.join(__dirname, "../scheduler_logs");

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
    console.error("[RPA-SCHEDULER] Daily TXT log failed:", err.message);
  }
}

/**
 * TASK 1: Automatically Trigger VYNFINANCE Remote Desktop & Dispatch Email
 * Supports:
 *  1) Express Route: (req, res) -> GET/POST /api/rpa/scheduler/run-email
 *  2) Direct / Cron Invocation: (singleCompCode, options)
 */
async function runRpaEmailScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || "devteam")
    : (typeof param1 === "string" ? param1 : "devteam");

  // Requested target (optional shortcut or serverId or server name: suwalka / rana)
  let requestedShortcut = null;
  let customDateFrom = null;
  let customDateUpto = null;
  let force = false;

  if (isExpress) {
    requestedShortcut = req.query?.shortcut || req.query?.server || req.query?.serverId || req.body?.shortcut || req.body?.server || req.body?.serverId || null;
    customDateFrom = req.query?.dateFrom || req.body?.dateFrom || null;
    customDateUpto = req.query?.dateUpto || req.body?.dateUpto || null;
    force = req.query?.force === "true" || req.body?.force === true;
  } else {
    const opts = (param2 && typeof param2 === "object") ? param2 : {};
    requestedShortcut = opts.shortcut || opts.server || opts.serverId || null;
    customDateFrom = opts.dateFrom || null;
    customDateUpto = opts.dateUpto || null;
    force = !!opts.force;
  }

  // If force is requested, clear any dangling lock before starting
  if (force) {
    try {
      await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compcode);
    } catch (_) {}
  }

  // Fetch servers STRICTLY from Database Vault (dbo.RPA_Vynfinance_Servers)
  const allServers = await rpaModel.getVynfinanceServers(compcode);
  const activeServers = (allServers || []).filter((s) => s.is_active);

  if (activeServers.length === 0) {
    const msg = "No active servers found in RPA_Vynfinance_Servers table. Please add and enable a server configuration first.";
    console.warn(`[RPA-SCHEDULER] ${msg}`);
    if (isExpress) {
      return res.status(400).json({ success: false, message: msg });
    }
    return { success: false, message: msg };
  }

  // Determine list of servers to execute
  let serversToRun = [];
  if (requestedShortcut && requestedShortcut.trim() && requestedShortcut.toLowerCase() !== "all") {
    const cleanTarget = requestedShortcut.trim().toLowerCase();
    const cleanWithoutExt = cleanTarget.replace(/\.rdp$/i, "");

    const match = activeServers.find(
      (s) =>
        String(s.id) === cleanTarget ||
        (s.shortcut_name && s.shortcut_name.toLowerCase() === cleanTarget) ||
        (s.shortcut_name && s.shortcut_name.toLowerCase() === `${cleanTarget}.rdp`) ||
        (s.shortcut_name && s.shortcut_name.toLowerCase().includes(cleanWithoutExt)) ||
        (s.server_name && s.server_name.toLowerCase() === cleanTarget) ||
        (s.server_name && s.server_name.toLowerCase().includes(cleanWithoutExt))
    );
    if (!match) {
      const notFoundMsg = `Target server '${requestedShortcut}' not found or is inactive in RPA_Vynfinance_Servers table.`;
      console.warn(`[RPA-SCHEDULER] ${notFoundMsg}`);
      if (isExpress) {
        return res.status(404).json({ success: false, message: notFoundMsg });
      }
      return { success: false, message: notFoundMsg };
    }
    serversToRun = [match];
  } else {
    // Run for ALL active servers configured in table
    serversToRun = activeServers;
  }

  const overallStartTime = new Date();
  console.log(`\n================================================================`);
  console.log(`⚡ [RPA-SCHEDULER] Executing VYNFINANCE Schedulers from Database Table (dbo.RPA_Vynfinance_Servers)`);
  console.log(`- Total Servers to Run: ${serversToRun.length}`);
  console.log(`- Company Code:         ${compcode}`);
  console.log(`================================================================\n`);

  let logger;
  try {
    logger = new SchedulerLogger("Rpa_Email_Scheduler", compcode);
  } catch (_) { }

  const serverResults = [];
  let allSuccess = true;

  for (let i = 0; i < serversToRun.length; i++) {
    const server = serversToRun[i];
    const srvStartTime = Date.now();

    // STRICT: Passwords and usernames are extracted directly from table record
    const rdpUsername = (server.rdp_username || "").trim();
    const rdpPassword = (server.rdp_password || "").trim();
    const appUsername = (server.app_username || "").trim();
    const appPassword = (server.app_password || "").trim();
    const shortcutName = (server.shortcut_name || "").trim();
    const submitButton = server.submit_action || "email";

    console.log(`[RPA-SCHEDULER] Running Server #${server.id}: '${server.server_name}' [Shortcut: ${shortcutName}]`);

    if (!shortcutName) {
      const errTxt = `Shortcut filename is missing for Server #${server.id} in table RPA_Vynfinance_Servers`;
      serverResults.push({ serverId: server.id, serverName: server.server_name, success: false, error: errTxt });
      allSuccess = false;
      await rpaModel.updateVynfinanceServerRunStatus(server.id, "FAILED", errTxt, compcode);
      continue;
    }

    if (!rdpPassword || !appPassword) {
      const errTxt = `Passwords missing for Server #${server.id} (${server.server_name}) in table RPA_Vynfinance_Servers. Please configure passwords in Vault.`;
      serverResults.push({ serverId: server.id, serverName: server.server_name, success: false, error: errTxt });
      allSuccess = false;
      await rpaModel.updateVynfinanceServerRunStatus(server.id, "FAILED", errTxt, compcode);
      continue;
    }

    // Date Range calculation based on server's date_range_mode or manual override
    let dateFrom = customDateFrom;
    let dateUpto = customDateUpto;

    if (!dateFrom || !dateUpto) {
      if (server.date_range_mode === "today") {
        dateFrom = moment().format("DD/MM/YY");
        dateUpto = moment().format("DD/MM/YY");
      } else {
        // Default month-till-date: 01/MM/YY to DD/MM/YY
        dateFrom = moment().format("01/MM/YY");
        dateUpto = moment().format("DD/MM/YY");
      }
    }

    // =========================================================================
    // CASE 2: Linux Server (or Forced Queue) -> Queue in dbo.RPA_Jobs for Windows RPA Worker
    // =========================================================================
    const isLinux = os.platform() !== "win32";
    const forceQueue = process.env.RPA_FORCE_QUEUE === "true" || (isExpress && (req.query?.queue === "true" || req.body?.queue === true));
    const shouldQueue = isLinux || forceQueue;

    if (shouldQueue) {
      console.log(`[RPA-SCHEDULER] Platform is '${os.platform()}' (Mode: Queue-based). Enqueuing Job in dbo.RPA_Jobs for Server #${server.id} ('${server.server_name}')...`);
      try {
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
              action: "full",
              queuedBy: isLinux ? "LINUX_SERVER" : "MANUAL_API",
            }),
          },
          compcode
        );

        await rpaModel.logJobEvent(
          queuedJob.Job_Id,
          "JOB_ENQUEUED",
          `Enqueued by ${isLinux ? "Linux ERP Server" : "Scheduler"} for Server #${server.id} ('${server.server_name}'). Ready for Windows RPA Worker.`,
          { serverId: server.id, shortcut: shortcutName },
          compcode
        );

        serverResults.push({
          serverId: server.id,
          serverName: server.server_name,
          shortcut: shortcutName,
          dateFrom,
          dateUpto,
          success: true,
          status: "QUEUED",
          jobId: queuedJob.Job_Id,
          message: `Job #${queuedJob.Job_Id} queued successfully in database for Windows RPA Worker.`,
          durationMs: Date.now() - srvStartTime,
        });
        continue;
      } catch (queueErr) {
        allSuccess = false;
        console.error(`[RPA-SCHEDULER] Failed to enqueue Job for Server #${server.id}:`, queueErr.message);
        serverResults.push({
          serverId: server.id,
          serverName: server.server_name,
          shortcut: shortcutName,
          success: false,
          error: queueErr.message,
          durationMs: Date.now() - srvStartTime,
        });
        continue;
      }
    }

    try {
      const result = await vynfinanceService.runVynfinanceAutomation({
        username: appUsername,
        password: appPassword,
        rdpUsername,
        rdpPassword,
        dateFrom,
        dateUpto,
        submitButton,
        action: "full",
        shortcut: shortcutName,
        force: (i === 0 && force),
      });

      const srvSuccess = result.success;
      if (!srvSuccess) allSuccess = false;

      // Update last_run_at and last_run_status in database table
      await rpaModel.updateVynfinanceServerRunStatus(
        server.id,
        srvSuccess ? "SUCCESS" : "FAILED",
        result.message || (srvSuccess ? "Automation completed" : "Automation failed"),
        compcode
      );

      serverResults.push({
        serverId: server.id,
        serverName: server.server_name,
        shortcut: shortcutName,
        dateFrom,
        dateUpto,
        success: srvSuccess,
        message: result.message,
        durationMs: Date.now() - srvStartTime,
      });

      if (logger && srvSuccess) {
        logger.addImpact("EMAIL_DISPATCHED", shortcutName, 1);
      }
    } catch (err) {
      allSuccess = false;
      console.error(`[RPA-SCHEDULER] Error executing Server #${server.id}:`, err.message);
      await rpaModel.updateVynfinanceServerRunStatus(server.id, "FAILED", err.message, compcode);

      serverResults.push({
        serverId: server.id,
        serverName: server.server_name,
        shortcut: shortcutName,
        success: false,
        error: err.message,
        durationMs: Date.now() - srvStartTime,
      });
    } finally {
      // If there are more servers to execute in this batch, wait 5 seconds and ensure desktop lock is released
      if (i < serversToRun.length - 1) {
        try {
          await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compcode);
          await new Promise((resolve) => setTimeout(resolve, 5000));
        } catch (_) {}
      }
    }
  }

  const executionSummary = {
    task: "VYNFINANCE_EMAIL_DISPATCH",
    executedAt: overallStartTime.toISOString(),
    totalServers: serversToRun.length,
    success: allSuccess,
    servers: serverResults,
    durationMs: Date.now() - overallStartTime.getTime(),
  };

  if (logger) {
    if (!allSuccess) {
      logger.setError(new Error("One or more servers failed during email dispatch automation."));
    }
    try {
      await logger.save();
    } catch (_) { }
  }

  writeDailySchedulerLog(executionSummary);

  if (isExpress) {
    const isQueued = serverResults.length > 0 && serverResults.every((r) => r.status === "QUEUED");
    let responseMsg = `VYNFINANCE Email Automation completed with one or more errors.`;
    if (allSuccess) {
      if (isQueued) {
        responseMsg = `VYNFINANCE Automation Job(s) queued successfully in database. Awaiting processing by Windows RPA Worker node.`;
      } else {
        responseMsg = `VYNFINANCE Email Automation executed successfully for ${serversToRun.length} server(s) using database table credentials.`;
      }
    }
    return res.status(allSuccess ? 200 : 207).json({
      success: allSuccess,
      message: responseMsg,
      summary: executionSummary,
      data: serverResults,
    });
  }

  return executionSummary;
}

/**
 * TASK 2: Automatically Download Attendance Report (Single Line) to Server
 * Supports:
 *  1) Express Route: (req, res) -> GET/POST /api/rpa/scheduler/run-attendance
 *  2) Direct / Cron Invocation: (singleCompCode, options)
 */
async function runRpaAttendanceDownloadScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || "devteam")
    : (typeof param1 === "string" ? param1 : "devteam");

  // Date Handling (Default: 1st of current month to today, e.g. 2026-11-01 to 2026-11-02)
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
  console.log(`\n================================================================`);
  console.log(`📥 [RPA-SCHEDULER] Starting Attendance Report Download...`);
  console.log(`- Date Range: ${dateFrom} to ${dateTo}`);
  console.log(`- Mode: isExpress=${isExpress}`);
  console.log(`================================================================\n`);

  let logger;
  try {
    logger = new SchedulerLogger("Rpa_Attendance_Scheduler", compcode);
  } catch (_) { }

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
      } catch (_) { }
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
    console.error("❌ [RPA-SCHEDULER] Attendance Download Scheduler Error:", err.message);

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
      } catch (_) { }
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
 * MASTER TASK: Run Both Schedulers Sequentially
 * Supports:
 *  1) Express Route: (req, res) -> GET/POST /api/rpa/scheduler/run-all
 *  2) Direct / Cron Invocation: ()
 */
async function runAllRpaSchedulers(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  const compcode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || "devteam")
    : (typeof param1 === "string" ? param1 : "devteam");

  const emailOptions = isExpress
    ? {
        shortcut: req.query?.shortcut || req.body?.shortcut || null,
        dateFrom: req.query?.dateFrom || req.body?.dateFrom || null,
        dateUpto: req.query?.dateUpto || req.body?.dateUpto || null,
      }
    : (typeof param2 === "object" && param2 ? param2 : {});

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
    // 1. Run Email Task in programmatic mode (never pass raw Express res to sub-tasks)
    try {
      const emailRes = await runRpaEmailScheduler(compcode, emailOptions);
      combinedSummary.tasks.email = emailRes;
      if (!emailRes || !emailRes.success) {
        combinedSummary.allSuccess = false;
      }
    } catch (eErr) {
      combinedSummary.tasks.email = { success: false, error: eErr.message };
      combinedSummary.allSuccess = false;
    }

    // 2. Run Attendance Download Task in programmatic mode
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

/**
 * Run ONLY Suwalka Motors RPA Email Scheduler
 * Route: GET/POST /api/rpa/scheduler/run-suwalka
 */
async function runSuwalkaEmailScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  if (isExpress) {
    param1.query = param1.query || {};
    param1.query.shortcut = "Suwalka Motors Start-up";
    return runRpaEmailScheduler(param1, param2);
  }
  const compcode = typeof param1 === "string" ? param1 : "devteam";
  const opts = (param2 && typeof param2 === "object" && param2) ? { ...param2 } : {};
  opts.shortcut = "Suwalka Motors Start-up";
  return runRpaEmailScheduler(compcode, opts);
}

/**
 * Run ONLY Rana Motors RPA Email Scheduler
 * Route: GET/POST /api/rpa/scheduler/run-rana
 */
async function runRanaEmailScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  if (isExpress) {
    param1.query = param1.query || {};
    param1.query.shortcut = "Rana motors Startup";
    return runRpaEmailScheduler(param1, param2);
  }
  const compcode = typeof param1 === "string" ? param1 : "devteam";
  const opts = (param2 && typeof param2 === "object" && param2) ? { ...param2 } : {};
  opts.shortcut = "Rana motors Startup";
  return runRpaEmailScheduler(compcode, opts);
}

module.exports = {
  runRpaEmailScheduler,
  runSuwalkaEmailScheduler,
  runRanaEmailScheduler,
  runRpaAttendanceDownloadScheduler,
  runAllRpaSchedulers,
};
