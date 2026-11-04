const express = require("express");
const router = express.Router();
const rpaController = require("../../routes/rpa/rpa.controller");
const {
    runRpaEmailScheduler,
    runSuwalkaEmailScheduler,
    runRanaEmailScheduler,
    runRpaAttendanceDownloadScheduler,
    runAllRpaSchedulers,
} = require("../../schedular/rpaSchedular");

/**
 * Authentication middleware for RPA endpoints
 * Allows either:
 *  1. A dedicated service API key via 'x-api-key' header (if RPA_SERVICE_API_KEY is configured in .env)
 *  2. Or standard ERP authentication with compcode
 */
function rpaAuthMiddleware(req, res, next) {
    // Direct file download, SSE streams & test scheduler endpoints exempt from custom header requirement
    if (
        req.path === "/attendance/file" ||
        req.path === "/whatsapp/qr" ||
        req.path === "/whatsapp/live-stream" ||
        req.path === "/outlook/live-stream" ||
        req.path === "/email/oauth/callback" ||
        req.path === "/email/live-stream" ||
        req.path === "/vynfinance/live-stream" ||
        req.path.startsWith("/screenshots/") ||
        req.path.startsWith("/scheduler")
    ) {
        return next();
    }

    const serviceApiKey = process.env.RPA_SERVICE_API_KEY;
    const providedKey = req.headers["x-api-key"] || req.headers["api-key"];

    if (serviceApiKey && providedKey && serviceApiKey.trim() === providedKey.trim()) {
        return next();
    }

    // Fall back to standard ERP company code check if service key is not provided
    const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode || process.env.RPA_COMP_CODE || "devteam";
    if (!compCode) {
        return res.status(401).json({
            success: false,
            message: "Authentication failed. Provide a valid 'x-api-key' or 'compcode' header.",
        });
    }

    next();
}

router.use(rpaAuthMiddleware);

// Endpoints
router.get("/health", rpaController.getHealth);
router.get("/jobs", rpaController.getJobs);
router.get("/jobs/:id", rpaController.getJobById);
router.post("/jobs/scan", rpaController.scanFolder);
router.post("/jobs/:id/retry", rpaController.retryJob);
router.get("/screenshots/:fileName", rpaController.getScreenshot);

// Attendance Report Automation
router.get("/attendance/download", rpaController.downloadAttendance);
router.post("/attendance/download", rpaController.downloadAttendance);
router.get("/attendance/stream", rpaController.streamAttendance);
router.get("/attendance/file", rpaController.downloadAttendanceFile);

// WhatsApp & DMS Automation Hub
router.get("/whatsapp/status", rpaController.getWhatsAppStatus);
router.get("/whatsapp/qr", rpaController.streamWhatsAppQr);
router.post("/whatsapp/read-otp", rpaController.readWhatsAppOtp);
router.get("/whatsapp/read-otp", rpaController.readWhatsAppOtp);
router.post("/whatsapp/disconnect", rpaController.disconnectWhatsApp);
router.get("/whatsapp/live-stream", rpaController.streamWhatsAppAutomation);

// Outlook / Office 365 Email OTP Automation Hub (Single Profile)
router.get("/outlook/status", rpaController.getOutlookStatus);
router.post("/outlook/read-otp", rpaController.readOutlookOtp);
router.get("/outlook/read-otp", rpaController.readOutlookOtp);
router.post("/outlook/disconnect", rpaController.disconnectOutlook);
router.get("/outlook/live-stream", rpaController.streamOutlookAutomation);

// Dealer-Wise Email OAuth & OTP Integration Hub (Gmail & Microsoft Graph)
router.get("/email/oauth/url", rpaController.getEmailOAuthUrl);
router.get("/email/oauth/callback", rpaController.handleEmailOAuthCallback);
router.get("/email/connections", rpaController.getDealerMailboxes);
router.post("/email/test", rpaController.testDealerMailbox);
router.get("/email/read-otp", rpaController.readDealerEmailOtp);
router.post("/email/read-otp", rpaController.readDealerEmailOtp);
router.post("/email/disconnect", rpaController.disconnectDealerMailbox);
router.get("/email/live-stream", rpaController.streamDealerEmailAutomation);

// VYNFINANCE Remote Desktop RPA Hub
router.post("/vynfinance/login", rpaController.triggerVynfinanceLogin);
router.get("/vynfinance/live-stream", rpaController.streamVynfinanceAutomation);

// VYNFINANCE Desktop Servers & Credential Vault Hub
router.get("/vynfinance/servers", rpaController.listVynfinanceServers);
router.post("/vynfinance/servers", rpaController.saveVynfinanceServer);
router.put("/vynfinance/servers/:id", rpaController.updateVynfinanceServer);
router.delete("/vynfinance/servers/:id", rpaController.deleteVynfinanceServer);
router.post("/vynfinance/servers/:id/toggle", rpaController.toggleVynfinanceServer);

// RPA Configuration Vault Hub (Database-backed RPA Settings)
router.get("/config", rpaController.getRpaConfigList);
router.post("/config", rpaController.updateRpaConfig);

// RPA Schedular Routes (Testable via Browser/Postman or Cron)
router.get("/scheduler/run-email", runRpaEmailScheduler);
router.post("/scheduler/run-email", runRpaEmailScheduler);
router.get("/scheduler/run-suwalka", runSuwalkaEmailScheduler);
router.post("/scheduler/run-suwalka", runSuwalkaEmailScheduler);
router.get("/scheduler/run-rana", runRanaEmailScheduler);
router.post("/scheduler/run-rana", runRanaEmailScheduler);
router.get("/scheduler/run-attendance", runRpaAttendanceDownloadScheduler);
router.post("/scheduler/run-attendance", runRpaAttendanceDownloadScheduler);
router.get("/scheduler/run-all", runAllRpaSchedulers);
router.post("/scheduler/run-all", runAllRpaSchedulers);

module.exports = router;


