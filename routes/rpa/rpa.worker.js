/**
 * Autovyn ERP Local-Folder RPA Background Polling Worker
 *
 * Can be executed as a standalone background process in a separate terminal:
 *   node routes/rpa/rpa.worker.js
 * or via npm:
 *   npm run rpa:worker
 */

require("dotenv").config();
const os = require("os");
const rpaService = require("./rpa.service");
const rpaModel = require("./rpa.model");
const excelService = require("./excel.service");
const rpaDebug = require("./rpa.debug");
const { logDesktopDriver } = require("./desktopDriver");
const { checkRpaPaths } = require("./rpaPaths");

const POLL_INTERVAL_MS = (parseInt(process.env.RPA_POLL_INTERVAL_SECONDS, 10) || 300) * 1000;
const COMP_CODE = process.env.RPA_COMP_CODE || rpaModel.DEFAULT_COMP_CODE;
const WORKER_ID = `${os.hostname()}-${process.pid}-${Date.now().toString(36)}`;
// RPA_DEBUG=1 + RPA_DEBUG_SINGLE_JOB=1: claim at most one job, run one cycle, then exit (diagnostic runs only)
const DEBUG_SINGLE_JOB = rpaDebug.isEnabled() && process.env.RPA_DEBUG_SINGLE_JOB === "1";

let isRunning = false;
let isShuttingDown = false;
let pollTimer = null;

function getTimestamp() {
    return new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
}

/**
 * Single polling and execution cycle
 */
async function runWorkerCycle() {
    if (isRunning) {
        console.log(`[RPA-WORKER ${getTimestamp()}] ⚠️ Previous cycle is still running. Skipping overlapping execution.`);
        return;
    }

    if (isShuttingDown) {
        console.log(`[RPA-WORKER ${getTimestamp()}] Worker is shutting down. Skipping cycle.`);
        return;
    }

    isRunning = true;
    console.log(`\n================================================================`);
    console.log(`[RPA-WORKER ${getTimestamp()}] 🔄 Starting Local-Folder RPA Cycle (Worker: ${WORKER_ID})...`);
    console.log(`================================================================`);

    try {
        // Step 1: Ensure required directories exist on disk
        const dirs = excelService.ensureRpaDirectories();
        console.log(`[RPA-WORKER] Active Input Directory: ${dirs.inputDir}`);

        // Step 2: Ensure database tables and schema migrations exist
        await rpaModel.ensureTablesExist(COMP_CODE);

        // Step 3: Recover any stale jobs orphaned by crashed or dead workers
        try {
            const recovered = await rpaModel.recoverStaleJobs(10, COMP_CODE);
            if (recovered && recovered.length > 0) {
                console.log(`[RPA-WORKER] ⚠️ Recovered ${recovered.length} stale job(s) from previous crashed worker sessions.`);
            }
        } catch (recErr) {
            console.warn(`[RPA-WORKER] Stale job recovery notice: ${recErr.message}`);
        }

        // Step 4: Scan input directory for eligible .xlsx files and move them to processing
        try {
            const scanResult = await rpaService.scanLocalFolderAndCreateJobs({ compCode: COMP_CODE, workerId: WORKER_ID });
            console.log(
                `[RPA-WORKER] Folder scan summary: Candidate files: ${scanResult.scannedFiles}, Valid jobs created: ${scanResult.createdJobs}, Duplicates: ${scanResult.skippedDuplicates}, Failed validation: ${scanResult.failedValidations}`
            );
        } catch (scanErr) {
            console.error(`[RPA-WORKER] Folder scan error: ${scanErr.message}`);
        }

        // Step 5: Atomically claim and process jobs one-by-one (Multi-worker safe)
        let processedInCycle = 0;
        const maxJobsPerCycle = DEBUG_SINGLE_JOB ? 1 : 50;

        while (processedInCycle < maxJobsPerCycle && !isShuttingDown) {
            const job = await rpaModel.claimNextJob(WORKER_ID, 600, COMP_CODE);
            if (!job) {
                // No more pending jobs ready for claim
                break;
            }

            processedInCycle++;
            console.log(`[RPA-WORKER] Claimed Job #${job.Job_Id} (File: ${job.Attachment_Name}, Attempt: ${job.Attempt_Count}/${job.Max_Attempts})...`);

            if (rpaDebug.isEnabled()) {
                rpaDebug.startRun(job.Job_Id);
                rpaDebug.log("WORKER", `Job claimed by ${WORKER_ID}: Job_Id=${job.Job_Id}, Job_Type=${job.Job_Type || "EXCEL_IMPORT"}, Server_Id=${job.Server_Id ?? "-"}, Attachment=${job.Attachment_Name}, Status=${job.Status}, Attempt=${job.Attempt_Count}/${job.Max_Attempts}, Heartbeat_At=${job.Heartbeat_At}, Comp=${COMP_CODE}`);
                rpaDebug.logNodeEnvironment({ WORKER_ID, POLL_INTERVAL_MS, COMP_CODE });
                await rpaDebug.logDesktopLock(rpaModel, COMP_CODE, "AUTOVYN_DESKTOP_RPA", "Before job start");
            }

            // Start periodic heartbeat (every 25 seconds) while this job is being processed
            const heartbeatInterval = setInterval(async () => {
                try {
                    await rpaModel.updateJobHeartbeat(job.Job_Id, WORKER_ID, COMP_CODE);
                    rpaDebug.log("WORKER", `Heartbeat written for Job #${job.Job_Id} (worker ${WORKER_ID})`);
                } catch (hbErr) {
                    rpaDebug.log("WORKER", `Heartbeat FAILED for Job #${job.Job_Id}: ${hbErr.message}`, "error");
                }
            }, 25000);

            try {
                const outcome = await rpaService.processJob(job.Job_Id, COMP_CODE, WORKER_ID);
                if (outcome.success) {
                    console.log(`[RPA-WORKER] ✅ Job #${job.Job_Id} (${job.Job_Type || "EXCEL_IMPORT"}) COMPLETED successfully: ${outcome.message} (${outcome.durationMs}ms)`);
                    if (outcome.processedPath) console.log(`[RPA-WORKER] File moved to processed: ${outcome.processedPath}`);
                } else {
                    console.error(`[RPA-WORKER] ❌ Job #${job.Job_Id} (${job.Job_Type || "EXCEL_IMPORT"}) FAILED: ${outcome.error || outcome.message} (${outcome.durationMs}ms)`);
                    if (outcome.failedPath) console.log(`[RPA-WORKER] File moved to failed: ${outcome.failedPath}`);
                }
            } catch (jobErr) {
                console.error(`[RPA-WORKER] ❌ Unexpected error executing Job #${job.Job_Id}:`, jobErr.message);
                rpaDebug.log("WORKER", `Unexpected error executing Job #${job.Job_Id}: ${jobErr.stack || jobErr.message}`, "error");
            } finally {
                clearInterval(heartbeatInterval);
                if (rpaDebug.isEnabled()) {
                    try {
                        const saved = await rpaModel.getJobById(job.Job_Id, COMP_CODE);
                        rpaDebug.log("WORKER", `Final DB row Job #${job.Job_Id}: Status=${saved?.Status}, Worker_Id=${saved?.Worker_Id}, Attempt=${saved?.Attempt_Count}, Duration_Ms=${saved?.Duration_Ms}, Completed_At=${saved?.Completed_At}, Error_Details=${saved?.Error_Details || "-"}`);
                    } catch (readErr) {
                        rpaDebug.log("WORKER", `Could not read back Job #${job.Job_Id}: ${readErr.message}`, "error");
                    }
                    await rpaDebug.logDesktopLock(rpaModel, COMP_CODE, "AUTOVYN_DESKTOP_RPA", "After job end");
                    rpaDebug.endRun();
                }
            }
        }

        if (processedInCycle > 0) {
            console.log(`[RPA-WORKER] Processed ${processedInCycle} job(s) in this cycle.`);
        }

        // Step 6: Optional Attendance Report Download Task
        if (process.env.RPA_INCLUDE_ATTENDANCE === "true") {
            console.log(`[RPA-WORKER] 📥 Checking Attendance Report download task...`);
            try {
                const attendanceService = require("./attendance.service");
                const attResult = await attendanceService.getAttendanceReport({
                    headless: process.env.PLAYWRIGHT_HEADLESS !== "false",
                    compCode: COMP_CODE,
                });
                console.log(`[RPA-WORKER] ✅ Attendance Report downloaded: ${attResult.fileName} (${(attResult.fileSizeBytes / 1024).toFixed(1)} KB)`);
            } catch (attErr) {
                console.error(`[RPA-WORKER] ❌ Attendance download error:`, attErr.message);
            }
        }
    } catch (cycleErr) {
        console.error(`[RPA-WORKER ${getTimestamp()}] ❌ Uncaught error during worker cycle:`, cycleErr);
    } finally {
        isRunning = false;
        console.log(`[RPA-WORKER ${getTimestamp()}] ⏹️ Cycle finished. Next poll scheduled in ${POLL_INTERVAL_MS / 1000} seconds.\n`);
    }
}

/**
 * Start recurring schedule
 */
function startWorker() {
    console.log(`[RPA-WORKER ${getTimestamp()}] 🚀 Autovyn ERP Local-Folder RPA Worker initialized.`);
    console.log(`[RPA-WORKER] Configured polling interval: ${POLL_INTERVAL_MS / 1000} seconds.`);
    console.log(`[RPA-WORKER] Company Code: ${COMP_CODE}`);
    // "Desktop driver: <x> (flag=<value>, platform=<os>)" + error for a wrong/invalid RPA_DESKTOP_DRIVER (treated as off)
    logDesktopDriver("[RPA-WORKER]");
    // Warns once per RPA_*_DIR that is in the other OS's format (falls back to <backend_live>/RPA/<name>)
    checkRpaPaths();

    if (DEBUG_SINGLE_JOB) {
        console.log(`[RPA-WORKER] RPA_DEBUG single-job mode: one cycle, max 1 job, then exit.`);
        runWorkerCycle().finally(() => setTimeout(() => process.exit(0), 1500));
        return;
    }

    // Run first cycle immediately
    runWorkerCycle();

    // Schedule subsequent cycles
    pollTimer = setInterval(runWorkerCycle, POLL_INTERVAL_MS);
}

/**
 * Graceful termination
 */
function handleShutdown(signal) {
    console.log(`\n[RPA-WORKER] Received ${signal}. Shutting down worker gracefully...`);
    isShuttingDown = true;
    if (pollTimer) {
        clearInterval(pollTimer);
    }
    setTimeout(() => {
        console.log("[RPA-WORKER] Exiting worker process.");
        process.exit(0);
    }, 1500);
}

process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("SIGTERM", () => handleShutdown("SIGTERM"));

// If executed directly from command line
if (require.main === module) {
    startWorker();
}

module.exports = {
    startWorker,
    runWorkerCycle,
};
