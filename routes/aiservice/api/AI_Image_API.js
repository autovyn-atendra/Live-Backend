"use strict";

const express = require("express");
const multer = require("multer");
const router = express.Router();
const AIImage = require("../AI_Image_Route");
const { aiGeneralRateLimiter, aiExpensiveRateLimiter } = require("../../../middleware/rateLimiter");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: (AIImage.AI_IMAGE_CONFIG.MAX_MB || 10) * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    const allowed = AIImage.AI_IMAGE_CONFIG.ALLOWED_MIME_TYPES;
    if (allowed && allowed.has(String(file.mimetype || "").toLowerCase())) {
      cb(null, true);
    } else {
      cb(new Error("Unsupported image format. Please upload a JPEG, PNG, or WebP image."));
    }
  },
});

const requireVerifiedImageUser = (req, res, next) => {
  const ctx = AIImage.extractUserContext(req);
  if (!ctx?.authenticated) {
    return res.status(401).json({ success: false, message: "Authentication required" });
  }
  if (ctx?.tenantMismatch) {
    return res.status(403).json({ success: false, message: "Cross-tenant access denied" });
  }
  req.aiUserContext = ctx;
  return next();
};

// AI Vision Health Status (Authenticated)
router.get("/health", requireVerifiedImageUser, aiGeneralRateLimiter, AIImage.imageVisionHealthHandler);

// Primary Vehicle Odometer Extraction (Authenticated + Expensive op rate limited)
router.post("/odometer", requireVerifiedImageUser, aiExpensiveRateLimiter, upload.single("image"), AIImage.extractOdometerHandler);

// Generic Vision Endpoint (Alias)
router.post("/analyze", requireVerifiedImageUser, aiExpensiveRateLimiter, upload.single("image"), AIImage.extractOdometerHandler);

module.exports = router;
