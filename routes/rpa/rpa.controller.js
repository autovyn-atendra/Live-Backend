const path = require("path");
const fs = require("fs");
const rpaService = require("./rpa.service");
const attendanceService = require("./attendance.service");

/**
 * Extract active company code from request headers, query, or body
 */
function resolveCompCode(req) {
    return req.headers.compcode || req.query.compcode || req.body?.compcode || process.env.RPA_COMP_CODE || "devteam";
}

/**
 * GET /api/rpa/health
 * Check RPA subsystem status (DB, Graph, Playwright, pending counts)
 */
async function getHealth(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const health = await rpaService.getHealthStatus(compCode);
        return res.status(200).json({
            success: true,
            data: health,
        });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Health check error:", err);
        return res.status(500).json({
            success: false,
            message: "Failed to retrieve RPA health status",
            error: err.message,
        });
    }
}

/**
 * GET /api/rpa/jobs
 * List jobs with pagination, status filter, and keyword search
 */
async function getJobs(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const { status, search, limit = 20, offset = 0 } = req.query;

        const results = await rpaService.listJobs(
            {
                status,
                search,
                limit: Math.min(parseInt(limit, 10) || 20, 100),
                offset: parseInt(offset, 10) || 0,
            },
            compCode
        );

        return res.status(200).json({
            success: true,
            data: results.rows,
            pagination: {
                total: results.total,
                limit: results.limit,
                offset: results.offset,
            },
        });
    } catch (err) {
        console.error("[RPA-CONTROLLER] List jobs error:", err);
        return res.status(500).json({
            success: false,
            message: "Failed to retrieve RPA jobs",
            error: err.message,
        });
    }
}

/**
 * GET /api/rpa/jobs/:id
 * Retrieve single job and its audit log events
 */
async function getJobById(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const jobId = req.params.id;

        if (!jobId || isNaN(parseInt(jobId, 10))) {
            return res.status(400).json({
                success: false,
                message: "Valid numeric Job ID is required",
            });
        }

        const job = await rpaService.getJobDetails(parseInt(jobId, 10), compCode);
        if (!job) {
            return res.status(404).json({
                success: false,
                message: `Job #${jobId} not found`,
            });
        }

        return res.status(200).json({
            success: true,
            data: job,
        });
    } catch (err) {
        console.error(`[RPA-CONTROLLER] Get job error for ID ${req.params.id}:`, err);
        return res.status(500).json({
            success: false,
            message: "Failed to retrieve job details",
            error: err.message,
        });
    }
}

/**
 * POST /api/rpa/jobs/scan
 * Request on-demand local folder scan to claim files, validate, and execute ERP upload
 */
async function scanFolder(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const autoProcess = req.query.process !== "false" && req.body?.process !== false;
        console.log(`[RPA-CONTROLLER] Triggering local folder scan for company: ${compCode} (autoProcess: ${autoProcess})`);

        const result = await rpaService.scanLocalFolderAndCreateJobs({ compCode });

        const processedJobs = [];
        if (autoProcess && result.jobs && result.jobs.length > 0) {
            for (const job of result.jobs) {
                if (job.Status === "READY_FOR_UPLOAD") {
                    try {
                        const proc = await rpaService.processJob(job.Job_Id, compCode);
                        processedJobs.push(proc);
                    } catch (pErr) {
                        processedJobs.push({ jobId: job.Job_Id, success: false, error: pErr.message });
                    }
                }
            }
        }

        return res.status(200).json({
            success: true,
            message: `Folder scanned successfully. Created ${result.createdJobs} job(s), Processed ${processedJobs.length} job(s).`,
            data: {
                summary: result,
                processedJobs,
            },
        });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Scan folder error:", err);
        return res.status(500).json({
            success: false,
            message: "Failed to scan input folder",
            error: err.message,
        });
    }
}
const scanMailbox = scanFolder; // Backward compatible alias

/**
 * POST /api/rpa/jobs/:id/retry
 * Retry an eligible failed job without duplicate uploads
 */
async function retryJob(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const jobId = req.params.id;

        if (!jobId || isNaN(parseInt(jobId, 10))) {
            return res.status(400).json({
                success: false,
                message: "Valid numeric Job ID is required",
            });
        }

        console.log(`[RPA-CONTROLLER] Triggering retry for Job #${jobId}`);
        const result = await rpaService.retryJob(parseInt(jobId, 10), compCode);

        return res.status(200).json({
            success: result.success,
            message: result.success ? "Job retried successfully" : "Job retry failed",
            data: result,
        });
    } catch (err) {
        console.error(`[RPA-CONTROLLER] Retry job error for ID ${req.params.id}:`, err);
        return res.status(400).json({
            success: false,
            message: "Failed to retry job",
            error: err.message,
        });
    }
}

/**
 * GET or POST /api/rpa/attendance/download
 * Automated download of Attendance Report (Single Line)
 */
async function downloadAttendance(req, res) {
    try {
        const options = {
            dateFrom: req.query.dateFrom || req.body?.dateFrom,
            dateTo: req.query.dateTo || req.body?.dateTo,
            year: req.query.year || req.body?.year,
            month: req.query.month || req.body?.month,
            buttonText: req.query.buttonText || req.body?.buttonText,
            headless: req.query.headless !== undefined ? req.query.headless === "true" : (req.body?.headless !== undefined ? req.body.headless : undefined),
        };

        const result = await attendanceService.getAttendanceReport(options);

        // If client requested stream/download directly in browser
        if (req.query.stream === "true" || req.query.download === "true") {
            res.setHeader("Access-Control-Allow-Origin", "*");
            res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
            return res.download(result.filePath, result.fileName);
        }

        return res.status(200).json({
            success: true,
            message: "Attendance Report (Single Line) downloaded successfully",
            data: result,
        });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Attendance download error:", err);
        return res.status(500).json({
            success: false,
            message: "Failed to download Attendance Report",
            error: err.message,
        });
    }
}

/**
 * GET /api/rpa/attendance/stream
 * Stream live execution progress and screenshots via Server-Sent Events (SSE)
 */
async function streamAttendance(req, res) {
    try {
        const options = {
            dateFrom: req.query.dateFrom || null,
            dateTo: req.query.dateTo || null,
            year: req.query.year || null,
            month: req.query.month || null,
            buttonText: req.query.buttonText || "Download Attendance (Single Line)",
            headless: true, // Run headless on server while streaming live screenshots to client browser
        };

        await attendanceService.streamAttendanceReport(res, options);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Stream Attendance error:", err);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: err.message });
        }
    }
}

/**
 * GET /api/rpa/attendance/file
 * Serve the downloaded report file directly to the client browser
 */
async function downloadAttendanceFile(req, res) {
    try {
        const fileName = req.query.fileName;
        if (!fileName) {
            return res.status(400).send("File name query parameter is required.");
        }

        const safeFileName = path.basename(fileName);
        const downloadDir = process.env.RPA_ATTENDANCE_DOWNLOAD_DIR || path.join("D:\\ERP\\RPA\\downloads", "attendance");
        const filePath = path.join(downloadDir, safeFileName);

        if (!fs.existsSync(filePath)) {
            return res.status(404).send("Requested file was not found on the server.");
        }

        const clientDownloadName = safeFileName.startsWith("RPA_") ? safeFileName : `RPA_${safeFileName}`;
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
        res.setHeader("Content-Disposition", `attachment; filename="${clientDownloadName}"`);
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");

        const stream = fs.createReadStream(filePath);
        stream.pipe(res);
    } catch (err) {
        console.error("[RPA-CONTROLLER] File download serve error:", err);
        res.status(500).send("Failed to serve downloaded file.");
    }
}

module.exports = {
    getHealth,
    getJobs,
    getJobById,
    scanFolder,
    scanMailbox,
    retryJob,
    downloadAttendance,
    streamAttendance,
    downloadAttendanceFile,
};
