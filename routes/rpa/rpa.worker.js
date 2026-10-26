/**
 * Autovyn ERP Local-Folder RPA Background Polling Worker
 *
 * Can be executed as a standalone background process in a separate terminal:
 *   node routes/rpa/rpa.worker.js
 * or via npm:
 *   npm run rpa:worker
 */

require("dotenv").config();
const rpaService = require("./rpa.service");
const rpaModel = require("./rpa.model");
const excelService = require("./excel.service");

const POLL_INTERVAL_MS = (parseInt(process.env.RPA_POLL_INTERVAL_SECONDS, 10) || 300) * 1000;
const COMP_CODE = process.env.RPA_COMP_CODE || rpaModel.DEFAULT_COMP_CODE;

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
    console.log(`[RPA-WORKER ${getTimestamp()}] 🔄 Starting Local-Folder RPA Cycle...`);
    console.log(`================================================================`);

    try {
        // Step 1: Ensure required directories exist on disk
        const dirs = excelService.ensureRpaDirectories();
        console.log(`[RPA-WORKER] Active Input Directory: ${dirs.inputDir}`);

        // Step 2: Ensure database tables exist
        await rpaModel.ensureTablesExist(COMP_CODE);

        // Step 3: Scan input directory for eligible .xlsx files and move them to processing
        try {
            const scanResult = await rpaService.scanLocalFolderAndCreateJobs({ compCode: COMP_CODE });
            console.log(
                `[RPA-WORKER] Folder scan summary: Candidate files: ${scanResult.scannedFiles}, Valid jobs created: ${scanResult.createdJobs}, Duplicates: ${scanResult.skippedDuplicates}, Failed validation: ${scanResult.failedValidations}`
            );
        } catch (scanErr) {
            console.error(`[RPA-WORKER] Folder scan error: ${scanErr.message}`);
        }

        // Step 4: Find all jobs ready for ERP upload
        const pendingJobs = await rpaModel.getJobs(
            { status: "READY_FOR_UPLOAD", limit: 50 },
            COMP_CODE
        );

        console.log(`[RPA-WORKER] Found ${pendingJobs.rows.length} pending job(s) ready for ERP upload.`);

        // Step 5: Process each pending job sequentially
        for (const job of pendingJobs.rows) {
            if (isShuttingDown) {
                console.log(`[RPA-WORKER] Shutdown requested. Halting remaining job processing.`);
                break;
            }

            console.log(`[RPA-WORKER] Processing Job #${job.Job_Id} (File: ${job.Attachment_Name})...`);

            try {
                const outcome = await rpaService.processJob(job.Job_Id, COMP_CODE);
                if (outcome.success) {
                    console.log(`[RPA-WORKER] ✅ Job #${job.Job_Id} COMPLETED successfully: ${outcome.message}`);
                    console.log(`[RPA-WORKER] File moved to processed: ${outcome.processedPath}`);
                } else {
                    console.error(`[RPA-WORKER] ❌ Job #${job.Job_Id} FAILED: ${outcome.error}`);
                    console.log(`[RPA-WORKER] File moved to failed: ${outcome.failedPath}`);
                }
            } catch (jobErr) {
                console.error(`[RPA-WORKER] ❌ Unexpected error executing Job #${job.Job_Id}:`, jobErr.message);
            }
        }

        // Step 6: Optional Attendance Report Download Task
        if (process.env.RPA_INCLUDE_ATTENDANCE === "true") {
            console.log(`[RPA-WORKER] 📥 Checking Attendance Report download task...`);
            try {
                const attendanceService = require("./attendance.service");
                const attResult = await attendanceService.getAttendanceReport({
                    headless: process.env.PLAYWRIGHT_HEADLESS !== "false",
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
