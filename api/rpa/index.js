const express = require("express");
const router = express.Router();
const rpaController = require("../../routes/rpa/rpa.controller");

/**
 * Authentication middleware for RPA endpoints
 * Allows either:
 *  1. A dedicated service API key via 'x-api-key' header (if RPA_SERVICE_API_KEY is configured in .env)
 *  2. Or standard ERP authentication with compcode
 */
function rpaAuthMiddleware(req, res, next) {
    // Direct file download route is triggered by browser <a> links, exempt it from custom header requirement
    if (req.path === "/attendance/file") {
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

// Attendance Report Automation
router.get("/attendance/download", rpaController.downloadAttendance);
router.post("/attendance/download", rpaController.downloadAttendance);
router.get("/attendance/stream", rpaController.streamAttendance);
router.get("/attendance/file", rpaController.downloadAttendanceFile);

module.exports = router;
