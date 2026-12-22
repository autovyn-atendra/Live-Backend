const path = require("path");
const fs = require("fs");
const { resolveRpaDir } = require("./rpaPaths");
const { downloadAttendanceReport } = require("./playwright.service");

/**
 * Service to execute ERP Attendance Report download automation
 */
async function getAttendanceReport(options = {}) {
    const defaultDownloadDir = resolveRpaDir("RPA_ATTENDANCE_DOWNLOAD_DIR", "downloads/attendance", path.join("D:\\ERP\\RPA\\downloads", "attendance"));
    
    if (!fs.existsSync(defaultDownloadDir)) {
        fs.mkdirSync(defaultDownloadDir, { recursive: true });
    }

    const reportOptions = {
        reportUrl: options.reportUrl || process.env.ERP_ATTENDANCE_REPORT_URL || "https://devs.autovyn.com/autovyn/payroll/reports/Attendance_Report",
        outputDir: options.outputDir || defaultDownloadDir,
        dateFrom: options.dateFrom || null,
        dateTo: options.dateTo || null,
        year: options.year || null,
        month: options.month || null,
        buttonText: options.buttonText || "Download Attendance (Single Line)",
        headless: options.headless !== undefined ? options.headless : (process.env.PLAYWRIGHT_HEADLESS !== "false"),
        timeoutMs: options.timeoutMs || parseInt(process.env.PLAYWRIGHT_TIMEOUT_MS, 10) || 60000,
        onProgress: options.onProgress || null,
        onFrame: options.onFrame || null,
    };

    console.log(`[ATTENDANCE-SERVICE] Starting Attendance Report download from: ${reportOptions.reportUrl}`);
    const result = await downloadAttendanceReport(reportOptions);
    return result;
}

/**
 * Stream real-time progress events and continuous live video frames via SSE (Server-Sent Events)
 */
async function streamAttendanceReport(res, options = {}) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    if (res.flushHeaders) res.flushHeaders();

    const sendEvent = (event, data) => {
        res.write(`event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
    };

    let lastFrameTime = 0;

    try {
        sendEvent("status", { step: 0, title: "Connecting", detail: "Starting RPA automation session..." });

        const result = await getAttendanceReport({
            ...options,
            onFrame: (frameBase64) => {
                const now = Date.now();
                // Send live video frames at ~12 FPS
                if (now - lastFrameTime >= 80) {
                    lastFrameTime = now;
                    sendEvent("frame", frameBase64);
                }
            },
            onProgress: async (progress) => {
                sendEvent("progress", progress);
            },
        });

        sendEvent("complete", {
            success: true,
            title: "Download Complete!",
            fileName: result.fileName,
            fileSizeBytes: result.fileSizeBytes,
            downloadUrl: `/rpa/attendance/file?fileName=${encodeURIComponent(result.fileName)}&compcode=${encodeURIComponent(options.compCode || "devteam")}`,
            message: "Report successfully downloaded and ready for your system.",
        });
    } catch (err) {
        sendEvent("error", {
            success: false,
            title: "RPA Automation Error",
            message: err.message,
        });
    } finally {
        res.end();
    }
}

module.exports = {
    getAttendanceReport,
    streamAttendanceReport,
};
