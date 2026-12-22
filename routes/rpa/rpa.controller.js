const path = require("path");
const fs = require("fs");
const rpaService = require("./rpa.service");
const attendanceService = require("./attendance.service");

/**
 * Extract active company code from request headers, query, or body
 */
function resolveCompCode(req) {
    return req.headers.compcode || req.query.compcode || req.body?.compcode || process.env.RPA_COMP_CODE;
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
        const downloadDir = require("./rpaPaths").resolveRpaDir("RPA_ATTENDANCE_DOWNLOAD_DIR", "downloads/attendance", path.join("D:\\ERP\\RPA\\downloads", "attendance"));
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
const whatsappService = require("./whatsapp.service");

/**
 * GET /api/rpa/whatsapp/status
 * Get the current WhatsApp connection status for a user
 */
async function getWhatsAppStatus(req, res) {
    try {
        const userId = req.query.userId || req.headers.name || req.headers.empcode || "admin";
        const status = await whatsappService.getStatus(userId);
        res.json({ success: true, ...status });
    } catch (err) {
        console.error("[RPA-CONTROLLER] WhatsApp status error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/whatsapp/qr
 * SSE Stream to deliver real-time WhatsApp QR code and connection state
 */
async function streamWhatsAppQr(req, res) {
    try {
        const userId = req.query.userId || req.headers.name || req.headers.empcode || "admin";

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.flushHeaders?.();

        const sendEvent = (data) => {
            if (!res.writableEnded) {
                res.write(`data: ${JSON.stringify(data)}\n\n`);
            }
        };

        sendEvent({ status: "initializing", message: "Preparing WhatsApp session..." });

        const isHeadless = req.query.headless === "true";
        await whatsappService.connectUserWhatsApp(userId, sendEvent, { headless: isHeadless });

        req.on("close", () => {
            console.log(`[RPA-CONTROLLER] Client disconnected from WhatsApp QR stream for user: ${userId}`);
        });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Stream WhatsApp QR error:", err);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: err.message });
        }
    }
}

/**
 * POST /api/rpa/whatsapp/read-otp
 * Intercept the latest incoming OTP from user's connected WhatsApp
 */
async function readWhatsAppOtp(req, res) {
    try {
        const userId = req.body?.userId || req.query.userId || req.headers.name || req.headers.empcode || "admin";
        const timeoutMs = parseInt(req.body?.timeoutMs || req.query.timeoutMs, 10) || 30000;

        const result = await whatsappService.readUserOtp(userId, timeoutMs);
        res.json(result);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Read WhatsApp OTP error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/whatsapp/disconnect
 * Disconnect and clear user's WhatsApp session
 */
async function disconnectWhatsApp(req, res) {
    try {
        const userId = req.body?.userId || req.query.userId || req.headers.name || req.headers.empcode || "admin";
        const result = await whatsappService.disconnectUserWhatsApp(userId);
        res.json(result);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Disconnect WhatsApp error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/whatsapp/live-stream
 * Stream live video screencast of WhatsApp + Portal Automation in real-time
 */
async function streamWhatsAppAutomation(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const erpPassword = req.query.password || (await rpaModel.getRpaConfig("ERP_PASSWORD", compCode));
        if (!erpPassword) {
            return res.status(400).json({ success: false, message: "ERP Password is required and not configured in Database (dbo.RPA_Config)." });
        }
        const erpUsername = req.query.username || (await rpaModel.getRpaConfig("ERP_USERNAME", compCode, "admin"));
        const targetUrl = req.query.targetUrl || (await rpaModel.getRpaConfig("ERP_BILLING_MONITOR_URL", compCode, "http://localhost:3000/autovyn/Billing_Monitor"));

        const options = {
            userId: req.query.userId || req.headers.name || req.headers.empcode || "admin",
            targetUrl,
            compCode,
            username: erpUsername,
            password: erpPassword,
        };
        await whatsappService.streamPortalAutomation(res, options);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Stream WhatsApp automation error:", err);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: err.message });
        }
    }
}

const outlookService = require("./outlook.service");

/**
 * GET /api/rpa/outlook/status
 * Get the current Outlook / Office 365 session and Graph API status
 */
async function getOutlookStatus(req, res) {
    try {
        const userId = req.query.userId || req.headers.name || req.headers.empcode || "admin";
        const status = await outlookService.getOutlookStatus(userId);
        res.json(status);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Outlook status error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/outlook/read-otp
 * Query Outlook for the latest OTP (via Graph API or web session)
 */
async function readOutlookOtp(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const email = req.body?.email || req.query.email || (await rpaModel.getRpaConfig("MS_ORGANIZER_EMAIL", compCode));
        if (!email) {
            return res.status(400).json({ success: false, message: "Target mailbox email is required and not configured in Database (dbo.RPA_Config)." });
        }
        const result = await outlookService.fetchOtpViaGraphApi(email);
        if (result && result.otp) {
            return res.json({ success: true, ...result });
        }
        res.status(404).json({ success: false, message: "No recent OTP found in Outlook." });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Read Outlook OTP error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/outlook/disconnect
 * Clear persistent Outlook session for a user
 */
async function disconnectOutlook(req, res) {
    try {
        const userId = req.body?.userId || req.query.userId || req.headers.name || req.headers.empcode || "admin";
        const result = await outlookService.disconnectUserOutlook(userId);
        res.json(result);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Disconnect Outlook error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/outlook/live-stream
 * 1-Click Trigger: Stream live screencast of Target Portal + Outlook OTP login
 */
async function streamOutlookAutomation(req, res) {
    try {
        const options = {
            userId: req.query.userId || req.headers.name || req.headers.empcode || "admin",
            targetUrl: req.query.targetUrl || "https://www.teachoo.com/login-email/1/",
            email: req.query.email || process.env.MS_ORGANIZER_EMAIL || "info@autovyn.com",
            outlookUrl: req.query.outlookUrl || "https://outlook.office.com/mail/",
        };
        await outlookService.streamPortalAutomation(res, options);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Stream Outlook automation error:", err);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: err.message });
        }
    }
}

const emailOAuthService = require("./email-oauth.service");
const emailProviderFactory = require("./email-provider.factory");
const rpaModel = require("./rpa.model");

/**
 * GET /api/rpa/email/oauth/url
 * Generate OAuth authorization URL for dealer self-service (Google or Microsoft)
 */
async function getEmailOAuthUrl(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const userId = req.query.userId || req.headers.name || req.headers.empcode || "admin";
        const provider = req.query.provider || "GMAIL";
        const redirectBaseUrl = `${req.protocol}://${req.get("host")}`;

        const authUrl = emailOAuthService.getAuthorizationUrl(provider, {
            compCode,
            userId,
            redirectBaseUrl,
        });

        res.json({ success: true, provider, authUrl });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Get OAuth URL error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/email/oauth/callback
 * Handle OAuth redirect callback from Google or Microsoft
 */
async function handleEmailOAuthCallback(req, res) {
    try {
        const { code, state, error, error_description } = req.query;

        if (error) {
            return res.send(`
                <html>
                    <body style="font-family:sans-serif; text-align:center; padding:40px; background:#0F172A; color:#fff;">
                        <h2 style="color:#EF4444;">Authorization Denied</h2>
                        <p>${error_description || error}</p>
                        <script>
                            if (window.opener) {
                                window.opener.postMessage({ type: 'RPA_EMAIL_AUTH_ERROR', error: '${error}' }, '*');
                                setTimeout(() => window.close(), 3000);
                            }
                        </script>
                    </body>
                </html>
            `);
        }

        const redirectBaseUrl = `${req.protocol}://${req.get("host")}`;
        const result = await emailOAuthService.handleOAuthCallback({
            code,
            state,
            redirectBaseUrl,
        });

        const titleHtml = result.warning
            ? `<h2 style="color:#F59E0B; margin-top:0;">⚠️ Provider Notice</h2>`
            : `<h2 style="color:#10B981; margin-top:0;">✅ Mailbox Connected!</h2>`;

        const descHtml = result.warning
            ? `<p style="color:#FCD34D; font-size:13px; line-height:1.5;">${result.warning}</p>`
            : `<p style="color:#94A3B8; font-size:14px;"><strong>${result.provider}</strong> account <strong>${result.mailboxEmail}</strong> has been successfully linked to dealer <strong>${result.compCode}</strong>.</p>`;

        res.send(`
            <html>
                <body style="font-family:sans-serif; text-align:center; padding:50px; background:#0F172A; color:#fff;">
                    <div style="background:#1E293B; border:1px solid #334155; border-radius:16px; padding:30px; max-width:480px; margin:auto;">
                        ${titleHtml}
                        ${descHtml}
                        <p style="font-size:12px; color:#64748B;">This window will close automatically...</p>
                    </div>
                    <script>
                        if (window.opener) {
                            window.opener.postMessage({
                                type: 'RPA_EMAIL_AUTH_SUCCESS',
                                provider: '${result.provider}',
                                mailboxEmail: '${result.mailboxEmail}',
                                compCode: '${result.compCode}',
                                status: '${result.status}',
                                warning: ${result.warning ? JSON.stringify(result.warning) : 'null'}
                            }, '*');
                            setTimeout(() => window.close(), ${result.warning ? 4000 : 1500});
                        } else {
                            setTimeout(() => { window.location.href = '/autovyn/rpa/outlook'; }, 2000);
                        }
                    </script>
                </body>
            </html>
        `);
    } catch (err) {
        console.error("[RPA-CONTROLLER] OAuth Callback error:", err);
        res.status(500).send(`
            <html>
                <body style="font-family:sans-serif; text-align:center; padding:40px; background:#0F172A; color:#fff;">
                    <h2 style="color:#EF4444;">OAuth Authentication Failed</h2>
                    <p style="color:#94A3B8;">${err.message}</p>
                </body>
            </html>
        `);
    }
}

/**
 * GET /api/rpa/email/connections
 * List all connected mailboxes for the requesting dealer
 */
async function getDealerMailboxes(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const mailboxes = await rpaModel.getDealerMailboxes(compCode);
        res.json({ success: true, compCode, data: mailboxes });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Get dealer mailboxes error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/email/test
 * Test connectivity and token freshness for a connected mailbox
 */
async function testDealerMailbox(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const connectionId = req.body?.connectionId || req.query.connectionId;

        if (!connectionId) {
            return res.status(400).json({ success: false, message: "connectionId is required." });
        }

        const mailbox = await rpaModel.getDealerMailboxById(connectionId, compCode);
        if (!mailbox) {
            return res.status(404).json({ success: false, message: "Connected mailbox not found." });
        }

        const testResult = await emailProviderFactory.testMailbox(mailbox);
        res.json({ success: true, data: testResult });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Test mailbox error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST or GET /api/rpa/email/read-otp
 * Read the latest OTP from a connected dealer mailbox (Gmail or Outlook) without running Playwright
 */
async function readDealerEmailOtp(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const connectionId = req.body?.connectionId || req.query.connectionId;
        const email = req.body?.email || req.query.email;
        const senderFilter = req.body?.sender || req.query.sender || "";
        const subjectFilter = req.body?.subject || req.query.subject || "";
        const sinceMinutes = parseInt(req.body?.sinceMinutes || req.query.sinceMinutes || "10", 10);
        const sinceTimestamp = Date.now() - sinceMinutes * 60 * 1000;

        let mailbox = null;
        if (connectionId) {
            mailbox = await rpaModel.getDealerMailboxById(connectionId, compCode);
        } else if (email) {
            mailbox = await rpaModel.findDealerMailboxByEmail(email, compCode);
        } else {
            const mailboxes = await rpaModel.getDealerMailboxes(compCode);
            mailbox = mailboxes && mailboxes.length > 0 ? mailboxes[0] : null;
        }

        if (!mailbox) {
            return res.status(404).json({
                success: false,
                message: "No connected dealer mailbox found.",
            });
        }

        const otpResult = await emailProviderFactory.searchMailboxOtp(mailbox, {
            sinceTimestamp,
            senderFilter,
            subjectFilter,
            timeoutMs: 10000,
        });

        if (otpResult && otpResult.otp) {
            return res.json({
                success: true,
                otp: otpResult.otp,
                subject: otpResult.subject,
                from: otpResult.from,
                provider: otpResult.provider,
                receivedAt: otpResult.receivedAt,
                mailboxEmail: mailbox.Mailbox_Email,
            });
        }

        return res.status(404).json({
            success: false,
            message: `No OTP email found in ${mailbox.Mailbox_Email} within the last ${sinceMinutes} minutes.`,
            error: otpResult?.error,
        });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Read Dealer Email OTP error:", err);
        return res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/email/disconnect
 * Disconnect and remove a dealer mailbox connection
 */
async function disconnectDealerMailbox(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const connectionId = req.body?.connectionId || req.query.connectionId;

        if (!connectionId) {
            return res.status(400).json({ success: false, message: "connectionId is required." });
        }

        await rpaModel.deleteDealerMailbox(connectionId, compCode);
        res.json({ success: true, message: "Mailbox connection removed successfully." });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Disconnect mailbox error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/email/live-stream
 * 1-Click Stream: Automates portal login via dealer's authorized Gmail or Outlook mailbox
 */
async function streamDealerEmailAutomation(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const userId = req.query.userId || req.headers.name || req.headers.empcode || "admin";
        const connectionId = req.query.connectionId;
        const targetUrl = req.query.targetUrl || "https://www.teachoo.com/login-email/1/";

        // 1. Resolve mailbox record
        let mailbox = null;
        if (connectionId) {
            mailbox = await rpaModel.getDealerMailboxById(connectionId, compCode);
        } else {
            const list = await rpaModel.getDealerMailboxes(compCode, userId);
            mailbox = list.length > 0 ? await rpaModel.getDealerMailboxById(list[0].Connection_Id, compCode) : null;
        }

        if (!mailbox) {
            return res.status(400).json({
                success: false,
                message: "No connected mailbox found for this dealer. Please connect Gmail or Outlook first.",
            });
        }

        // Setup SSE Headers
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.flushHeaders?.();

        let step = 1;
        const sendStep = (title, detail, extra = {}) => {
            if (res.writableEnded) return;
            res.write(`data: ${JSON.stringify({ step: step++, title, detail, timestamp: new Date().toISOString(), ...extra })}\n\n`);
        };

        const { chromium } = require("playwright");
        sendStep("Initializing RPA Engine", `Connecting to ${mailbox.Provider} mailbox: ${mailbox.Mailbox_Email}...`);

        let browser = null;
        try {
            browser = await chromium.launch({
                headless: false,
                args: ["--no-sandbox", "--disable-setuid-sandbox", "--start-maximized"],
            });
            const page = await browser.newPage();
            await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});

            const sendFrame = async () => {
                if (res.writableEnded || page.isClosed()) return;
                try {
                    const buf = await page.screenshot({ type: "jpeg", quality: 60, timeout: 3000 });
                    res.write(`data: ${JSON.stringify({ screenshot: buf.toString("base64") })}\n\n`);
                } catch (_) {}
            };

            // Step 2: Open Portal
            sendStep("Opening Target Portal", `Navigating to ${targetUrl}`, { currentUrl: targetUrl });
            await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
            await page.waitForTimeout(1500);
            await sendFrame();

            // Step 3: Enter Email
            sendStep("Entering Dealer Email", `Submitting email address: ${mailbox.Mailbox_Email}`);
            const emailInput = await page.waitForSelector("input#id_email, input[type='email'], input[name*='email' i]", { timeout: 15000 });
            await emailInput.fill(mailbox.Mailbox_Email);
            await page.waitForTimeout(500);
            await sendFrame();

            // Step 4: Click Send OTP
            sendStep("Requesting OTP", "Clicking 'Send my login code' button...");
            const requestTime = Date.now();
            const submitBtn = await page.$("button#submit-id-email, button:has-text('login code'), button[type='submit']");
            if (submitBtn) {
                await submitBtn.click();
            } else {
                await emailInput.press("Enter");
            }
            await page.waitForTimeout(2000);
            await sendFrame();

            // Step 5: Query Mailbox via Official API
            sendStep(
                `Listening to ${mailbox.Provider} API`,
                `Querying ${mailbox.Mailbox_Email} via official ${mailbox.Provider} API for incoming OTP...`
            );

            const otpResult = await emailProviderFactory.searchMailboxOtp(mailbox, {
                sinceTimestamp: requestTime,
                timeoutMs: 60000,
            });

            if (!otpResult || !otpResult.otp) {
                const failReason = otpResult?.error || `No OTP email received in ${mailbox.Mailbox_Email} within 60 seconds.`;
                throw new Error(failReason);
            }

            const detectedOtp = otpResult.otp;
            sendStep("OTP Intercepted Successfully!", `Code: [ ${detectedOtp} ] (from: ${otpResult.from})`, {
                otp: detectedOtp,
                subject: otpResult.subject,
                from: otpResult.from,
                receivedAt: otpResult.receivedAt,
                bodySnippet: otpResult.bodySnippet,
            });

            // Step 5b: Open Live Email Inbox Tab to show the user the received email live
            sendStep("Opening Email Inbox Tab", `Displaying incoming ${mailbox.Provider} message from ${otpResult.from}...`);
            try {
                const emailPage = await browser.newPage();
                await emailPage.setViewportSize({ width: 1280, height: 800 }).catch(() => {});

                const isGoogle = mailbox.Provider === "GMAIL";
                const providerBrand = isGoogle ? "Google Gmail" : "Microsoft Outlook";
                const brandColor = isGoogle ? "#EA4335" : "#0078D4";
                const brandIcon = isGoogle ? "✉️ Gmail" : "📧 Outlook";

                const emailHtml = `
                <!DOCTYPE html>
                <html>
                <head>
                  <meta charset="utf-8">
                  <title>${providerBrand} - Live Inbox</title>
                  <style>
                    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
                    body { background: #0b1120; color: #f8fafc; padding: 24px; min-height: 100vh; display: flex; flex-direction: column; justify-content: center; }
                    .window { max-width: 960px; margin: 0 auto; width: 100%; background: #1e293b; border-radius: 20px; border: 1px solid #334155; overflow: hidden; box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.7); }
                    .header { background: #0f172a; padding: 18px 28px; border-bottom: 1px solid #334155; display: flex; align-items: center; justify-content: space-between; }
                    .brand { display: flex; align-items: center; gap: 12px; font-weight: 800; font-size: 18px; color: ${brandColor}; }
                    .badge { background: rgba(59, 130, 246, 0.15); border: 1px solid #3b82f6; color: #60a5fa; font-size: 11px; font-weight: 700; padding: 3px 10px; border-radius: 9999px; }
                    .account { font-size: 13px; color: #94a3b8; }
                    .email-content { padding: 32px; }
                    .subject { font-size: 24px; font-weight: 800; color: #ffffff; margin-bottom: 16px; }
                    .meta { display: flex; justify-content: space-between; padding-bottom: 20px; border-bottom: 1px solid #334155; margin-bottom: 24px; font-size: 13px; color: #94a3b8; }
                    .meta strong { color: #f1f5f9; }
                    .otp-box { background: linear-gradient(135deg, rgba(16, 185, 129, 0.12), rgba(5, 150, 105, 0.22)); border: 2px dashed #10b981; border-radius: 18px; padding: 26px; text-align: center; margin: 24px 0; }
                    .otp-label { font-size: 12px; text-transform: uppercase; font-weight: 800; letter-spacing: 3px; color: #34d399; margin-bottom: 8px; }
                    .otp-code { font-size: 46px; font-weight: 900; letter-spacing: 10px; font-family: monospace; color: #ffffff; text-shadow: 0 0 25px rgba(16, 185, 129, 0.6); }
                    .body-snippet { font-size: 14px; line-height: 1.6; color: #cbd5e1; background: #0f172a; padding: 20px; border-radius: 14px; border: 1px solid #334155; white-space: pre-wrap; }
                    .footer-notice { margin-top: 24px; text-align: center; font-size: 12px; color: #64748b; }
                  </style>
                </head>
                <body>
                  <div class="window">
                    <div class="header">
                      <div class="brand">
                        <span>${brandIcon}</span>
                        <span>${providerBrand} - Official Mailbox</span>
                        <span class="badge">LIVE INTERCEPTED</span>
                      </div>
                      <div class="account">${mailbox.Mailbox_Email}</div>
                    </div>
                    <div class="email-content">
                      <h1 class="subject">${otpResult.subject || "Login Verification Code"}</h1>
                      <div class="meta">
                        <div>From: <strong>${otpResult.from || "Verification Service"}</strong></div>
                        <div>Received: <strong>${new Date(otpResult.receivedAt || Date.now()).toLocaleTimeString()}</strong></div>
                      </div>
                      <div class="otp-box">
                        <div class="otp-label">Verification OTP Detected</div>
                        <div class="otp-code">${detectedOtp}</div>
                      </div>
                      <div class="body-snippet">${otpResult.bodySnippet || `Your verification code is ${detectedOtp}. Please enter this code to complete your login.`}</div>
                      <div class="footer-notice">Auto-intercepted via Autovyn RPA Official Mailbox Engine</div>
                    </div>
                  </div>
                </body>
                </html>
                `;

                await emailPage.setContent(emailHtml);
                await emailPage.waitForTimeout(400);

                if (!res.writableEnded) {
                    const emailBuf = await emailPage.screenshot({ type: "jpeg", quality: 75, timeout: 3000 });
                    res.write(`data: ${JSON.stringify({ screenshot: emailBuf.toString("base64") })}\n\n`);
                }

                // Show email on screen for 2.5 seconds
                await page.waitForTimeout(2500);
                await emailPage.close().catch(() => {});

                // Switch back to target portal tab and send frame
                await page.bringToFront();
                await sendFrame();
            } catch (tabErr) {
                console.warn("[RPA-CONTROLLER] Email tab preview warning:", tabErr.message);
            }

            // Step 6: Enter OTP in Portal
            sendStep("Filling OTP into Portal", `Auto-typing verification code ${detectedOtp}...`);
            const otpInput = await page.waitForSelector(
                "input[name*='otp' i], input[id*='otp' i], input[placeholder*='otp' i], input[placeholder*='code' i], input[type='number'], input[maxlength='6']",
                { timeout: 15000 }
            );
            await otpInput.fill("");
            await otpInput.type(detectedOtp, { delay: 100 });
            await page.waitForTimeout(500);
            await sendFrame();

            // Step 7: Verify / Submit
            sendStep("Verifying Login", "Submitting OTP verification...");
            const verifyBtn = await page.$("button:has-text('Verify'), button:has-text('Submit'), button:has-text('Login'), button[type='submit']");
            if (verifyBtn) {
                await verifyBtn.click();
            } else {
                await otpInput.press("Enter");
            }

            await page.waitForTimeout(5000);
            await sendFrame();

            const finalUrl = page.url();
            res.write(
                `data: ${JSON.stringify({
                    completed: true,
                    success: true,
                    title: "Dealer Login Complete!",
                    otp: detectedOtp,
                    finalUrl,
                    message: `Successfully authenticated via ${mailbox.Provider} OTP: ${detectedOtp}`,
                })}\n\n`
            );
            res.end();
        } catch (err) {
            console.error("[RPA-CONTROLLER] Automation error:", err);
            if (!res.writableEnded) {
                res.write(
                    `data: ${JSON.stringify({
                        completed: true,
                        success: false,
                        title: "Automation Failed",
                        message: err.message,
                    })}\n\n`
                );
                res.end();
            }
        } finally {
            setTimeout(() => {
                if (browser) browser.close().catch(() => {});
            }, 10000);
        }
    } catch (topErr) {
        console.error("[RPA-CONTROLLER] Stream initialization error:", topErr);
        if (!res.headersSent) {
            res.status(500).json({ success: false, error: topErr.message });
        }
    }
}

const vynfinanceService = require("./vynfinance.service");

/**
 * POST /api/rpa/vynfinance/login
 * Trigger VYNFINANCE desktop login automation
 * Dynamically resolves credentials from Database Vault (dbo.RPA_Vynfinance_Servers)
 */
async function triggerVynfinanceLogin(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const serverId = req.body?.serverId || req.query?.serverId || null;
        let shortcut = req.body?.shortcut || req.query?.shortcut || null;
        let username = req.body?.username || null;
        let password = req.body?.password || null;
        let rdpUsername = req.body?.rdpUsername || null;
        let rdpPassword = req.body?.rdpPassword || null;
        const dateFrom = req.body?.dateFrom || "";
        const dateUpto = req.body?.dateUpto || "";
        const submitButton = req.body?.submitButton || "email";
        const action = req.body?.action || "full";

        // Resolve credentials and shortcut dynamically from Database Vault
        if (!password || !rdpPassword || !shortcut) {
            const dbServer = await rpaModel.getVynfinanceServerByShortcutOrId(serverId || shortcut, compCode)
                || (await rpaModel.getVynfinanceServers(compCode))?.[0];

            if (dbServer) {
                shortcut = shortcut || dbServer.shortcut_name || dbServer.server_name;
                username = username || dbServer.app_username;
                password = password || dbServer.app_password;
                rdpUsername = rdpUsername || dbServer.rdp_username;
                rdpPassword = rdpPassword || dbServer.rdp_password;
            }
        }

        if (!shortcut) {
            return res.status(400).json({ success: false, message: "Target server/shortcut not found in Database Vault (dbo.RPA_Vynfinance_Servers)." });
        }
        if (!password || !rdpPassword) {
            return res.status(400).json({ success: false, message: `Passwords are missing for server '${shortcut}'. Please configure passwords in Database Vault (dbo.RPA_Vynfinance_Servers).` });
        }

        const result = await vynfinanceService.runVynfinanceAutomation({
            username,
            password,
            rdpUsername,
            rdpPassword,
            dateFrom,
            dateUpto,
            submitButton,
            action,
            shortcut,
            compCode,
        });

        res.json(result);
    } catch (err) {
        console.error("[RPA-CONTROLLER] VYNFINANCE trigger error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/vynfinance/live-stream
 * Live SSE stream for VYNFINANCE desktop login automation
 * Dynamically resolves credentials from Database Vault (dbo.RPA_Vynfinance_Servers)
 */
async function streamVynfinanceAutomation(req, res) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.flushHeaders?.();

    let step = 1;
    const sendStep = (title, detail, extra = {}) => {
        if (res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ step: step++, title, detail, timestamp: new Date().toISOString(), ...extra })}\n\n`);
    };

    try {
        const compCode = resolveCompCode(req);
        const serverId = req.query?.serverId || null;
        let shortcut = req.query?.shortcut || null;
        let username = req.query?.username || null;
        let password = req.query?.password || null;
        let rdpUsername = req.query?.rdpUsername || null;
        let rdpPassword = req.query?.rdpPassword || null;
        const dateFrom = req.query?.dateFrom || "";
        const dateUpto = req.query?.dateUpto || "";
        const submitButton = req.query?.submitButton || "email";
        const action = req.query?.action || "full";

        // Resolve credentials and shortcut dynamically from Database Vault
        if (!password || !rdpPassword || !shortcut) {
            const dbServer = await rpaModel.getVynfinanceServerByShortcutOrId(serverId || shortcut, compCode)
                || (await rpaModel.getVynfinanceServers(compCode))?.[0];

            if (dbServer) {
                shortcut = shortcut || dbServer.shortcut_name || dbServer.server_name;
                username = username || dbServer.app_username;
                password = password || dbServer.app_password;
                rdpUsername = rdpUsername || dbServer.rdp_username;
                rdpPassword = rdpPassword || dbServer.rdp_password;
            }
        }

        if (!shortcut) {
            sendStep("Error", "Target server/shortcut not found in Database Vault (dbo.RPA_Vynfinance_Servers).");
            res.write(`data: ${JSON.stringify({ completed: true, success: false, error: "Target server/shortcut not found in Database Vault." })}\n\n`);
            return res.end();
        }
        if (!password || !rdpPassword) {
            sendStep("Error", `Passwords missing for server '${shortcut}'. Please configure passwords in Database Vault.`);
            res.write(`data: ${JSON.stringify({ completed: true, success: false, error: `Passwords missing for server '${shortcut}'. Please configure passwords in Database Vault.` })}\n\n`);
            return res.end();
        }

        sendStep("Initializing AUTOVYN RPA", `Target: ${shortcut}, Mode: ${action}, Submit: ${submitButton}, User: ${username || 'N/A'}...`);

        const result = await vynfinanceService.runVynfinanceAutomation({
            username,
            password,
            rdpUsername,
            rdpPassword,
            dateFrom,
            dateUpto,
            submitButton,
            action,
            shortcut,
            compCode,
            onLog: (msg, info) => {
                if (info && info.step) {
                    sendStep(msg, `Step ${info.step} in progress...`);
                } else if (msg.includes("[STEP") || msg.includes("[QUEUE") || msg.includes("[RUN")) {
                    sendStep("Automation Progress", msg);
                }
            },
        });

        res.write(`data: ${JSON.stringify({ completed: true, ...result })}\n\n`);
        res.end();
    } catch (err) {
        console.error("[RPA-CONTROLLER] VYNFINANCE stream error:", err);
        if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ completed: true, success: false, error: err.message })}\n\n`);
            res.end();
        }
    }
}

/**
 * GET /api/rpa/dms/live-stream
 * Live SSE stream for DMS Automation (runs requested server OR ALL active DMS servers sequentially)
 */
function formatRpaShortDate(val) {
    if (!val) return "";
    const s = String(val).trim();
    if (/^\d{2}\/\d{2}\/\d{2}$/.test(s)) return s;
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) return `${iso[3]}/${iso[2]}/${iso[1].slice(-2)}`;
    const dmy4 = s.match(/^(\d{2})[\/-](\d{2})[\/-](\d{4})$/);
    if (dmy4) return `${dmy4[1]}/${dmy4[2]}/${dmy4[3].slice(-2)}`;
    return s;
}

function defaultServerDates(dateRangeMode) {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, "0");
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const yy = String(now.getFullYear()).slice(-2);
    if (String(dateRangeMode || "").toLowerCase() === "today") {
        return { dateFrom: `${dd}/${mm}/${yy}`, dateUpto: `${dd}/${mm}/${yy}` };
    }
    return { dateFrom: `01/${mm}/${yy}`, dateUpto: `${dd}/${mm}/${yy}` };
}

/**
 * Shared SSE streamer for sequential VynFinance automation batches ("dms", "email", or "merge").
 */
async function streamVynfinanceBatch(req, res, mode = "dms") {
    const isEmail = mode === "email";
    const isMerge = mode === "merge";
    const isDesktopReport = isEmail || isMerge;
    const tag = isMerge ? "MERGE-EXCEL-STREAM" : isEmail ? "EMAIL-STREAM" : "DMS-STREAM";
    const modeTitle = isMerge ? "Suwalka Merge Excel" : isEmail ? "Email Dispatch" : "DMS Sync";
    const step1Label = isMerge ? "RDP & Accounts Login" : isEmail ? "RDP & ERP Launch" : "RDP & Session Init";

    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();
    if (res.socket) {
        res.socket.setNoDelay(true);
        res.socket.setTimeout(0);
    }

    let clientClosed = false;
    req.on("close", () => {
        clientClosed = true;
    });

    const writeSse = (payload) => {
        if (clientClosed || res.writableEnded) return;
        try {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
        } catch (_) {}
    };

    const keepaliveTimer = setInterval(() => {
        if (clientClosed || res.writableEnded) return;
        try {
            res.write(": keepalive\n\n");
        } catch (_) {}
    }, 15000);
    if (keepaliveTimer.unref) keepaliveTimer.unref();

    // Send immediate handshake comment so proxies/browsers open stream at once
    try {
        res.write(": connected\n\n");
    } catch (_) {}

    let step = 1;
    let lastTitle = step1Label;
    const sendStep = (s, title, detail, reset = false) => {
        writeSse({
            type: "step",
            step: s,
            title,
            detail,
            reset,
            timestamp: new Date().toISOString(),
        });
    };
    const sendLog = (message, s = step, title = lastTitle) => {
        writeSse({
            type: "log",
            message,
            step: s,
            title,
            timestamp: new Date().toISOString(),
        });
    };

    try {
        const fs = require("fs");
        const os = require("os");
        const path = require("path");
        const resultDir = process.env.RPA_LINUX_RESULT_DIR || path.join(os.homedir(), "RPA", "rpa_last");
        try {
            for (const f of ["latest.png", "latest.jpg"]) {
                const stale = path.join(resultDir, f);
                if (fs.existsSync(stale)) fs.unlinkSync(stale);
            }
        } catch (_) {}

        const compCode = resolveCompCode(req);
        const rawShortcut = String(req.query?.shortcut || req.query?.server || "").trim();
        const rawProcessOverride = req.query?.process || req.query?.processes || null;
        const customEmailProcesses = rawProcessOverride ? rpaModel.normalizeEmailProcesses(rawProcessOverride, null) : null;
        const customDateFrom = formatRpaShortDate(req.query?.dateFrom);
        const customDateUpto = formatRpaShortDate(req.query?.dateUpto);
        const isAllActiveRequest = isMerge
            ? !rawShortcut || /^(all|merge|suwalka|all_active_merge_servers)$/i.test(rawShortcut)
            : isEmail
            ? !rawShortcut || /^(all|email|all_active_email_servers)$/i.test(rawShortcut)
            : !rawShortcut || /^(all|dms|all_active_dms_servers)$/i.test(rawShortcut);

        const allServers = await rpaModel.getVynfinanceServers(compCode);
        let serversToRun = [];

        if (!isAllActiveRequest) {
            const matched = await rpaModel.getVynfinanceServerByShortcutOrId(rawShortcut, compCode);
            if (matched) {
                serversToRun = [matched];
            } else {
                const clean = rawShortcut.toLowerCase().replace(/\.rdp$/i, "");
                const found = (allServers || []).find((s) => {
                    const sc = String(s.shortcut_name || "").toLowerCase();
                    const nm = String(s.server_name || "").toLowerCase();
                    return sc.replace(/\.rdp$/i, "") === clean || sc.includes(clean) || nm.includes(clean);
                });
                if (found) serversToRun = [found];
            }
            if (serversToRun.length === 0) {
                serversToRun = [{
                    id: null,
                    shortcut_name: rawShortcut,
                    server_name: rawShortcut,
                    rdp_username: isDesktopReport ? "Administrator" : "administrator",
                    rdp_password: "",
                    app_username: isDesktopReport ? "admin" : "",
                    app_password: "",
                    server_ip: null,
                }];
            }
        } else if (isMerge) {
            serversToRun = (allServers || []).filter(
                (s) => Boolean(s.is_active) && Boolean(s.is_merge_active)
            );
            if (serversToRun.length === 0 && !(allServers || []).some((s) => Boolean(s.is_merge_active))) {
                serversToRun = (allServers || []).filter(
                    (s) => Boolean(s.is_active) && /suwalka|outstanding|startup1/i.test(`${s.shortcut_name || ""} ${s.server_name || ""}`)
                );
            }
            if (serversToRun.length === 0 && !(allServers || []).some((s) => Boolean(s.is_merge_active))) {
                serversToRun = (allServers || []).filter(
                    (s) => /suwalka|outstanding/i.test(`${s.shortcut_name || ""} ${s.server_name || ""}`)
                );
            }
            serversToRun.sort((a, b) => (a.execution_order || 999) - (b.execution_order || 999) || (a.id || 0) - (b.id || 0));
        } else if (isEmail) {
            serversToRun = (allServers || []).filter(
                (s) => Boolean(s.is_active) && Boolean(s.is_email_active)
            );
            if (serversToRun.length === 0) {
                serversToRun = (allServers || []).filter(
                    (s) =>
                        Boolean(s.is_active) &&
                        (!s.submit_action || !/dms/i.test(s.submit_action)) &&
                        !/unicorn/i.test(s.shortcut_name || "") &&
                        !/unicorn|dms/i.test(s.server_name || "")
                );
            }
            serversToRun.sort((a, b) => (a.execution_order || 999) - (b.execution_order || 999) || (a.id || 0) - (b.id || 0));
        } else {
            // Run ALL active servers with DMS enabled, sorted by execution_order
            serversToRun = (allServers || []).filter(
                (s) => Boolean(s.is_active) && Boolean(s.is_dms_active)
            );
            if (serversToRun.length === 0) {
                serversToRun = (allServers || []).filter(
                    (s) => Boolean(s.is_active) && /unicorn|dms/i.test(`${s.shortcut_name || ""} ${s.server_name || ""}`)
                );
            }
            serversToRun.sort((a, b) => (a.execution_order || 999) - (b.execution_order || 999) || (a.id || 0) - (b.id || 0));
        }

        if (serversToRun.length === 0) {
            clearInterval(keepaliveTimer);
            const noMsg = isMerge
                ? "No Suwalka / Excel Merge server found in Database Vault."
                : isEmail
                ? "No active servers found with Email Dispatch enabled (ensure Server is ACTIVE and Email is ON)."
                : "No active servers found with DMS Sync enabled (ensure Server is ACTIVE and DMS Sync is ON).";
            sendLog(`⚠️ [${tag}] ${noMsg}`, 1, `No Active ${modeTitle} Servers`);
            writeSse({
                type: "error",
                completed: true,
                success: false,
                message: noMsg,
                timestamp: new Date().toISOString(),
            });
            if (!res.writableEnded) res.end();
            return;
        }

        sendLog(
            `🚀 [${tag}] Queued ${serversToRun.length} active ${modeTitle} server(s): ${serversToRun.map((s) => s.shortcut_name || s.server_name).join(", ")}`,
            1,
            step1Label
        );

        const perServerResults = [];
        let allOk = true;

        for (let idx = 0; idx < serversToRun.length; idx++) {
            if (clientClosed) break;

            const dbServer = serversToRun[idx];
            const shortcutName = dbServer?.shortcut_name || (isMerge ? "Suwalka Motors Start-up" : isEmail ? "Rana motors Startup" : "unicorn");
            const serverName = dbServer?.server_name || shortcutName;
            const rdpUsername = dbServer?.rdp_username || (isDesktopReport ? "Administrator" : "administrator");
            const rdpPassword = dbServer?.rdp_password || "";
            const fallbackDates = defaultServerDates(dbServer?.date_range_mode);
            const serverDateFrom = customDateFrom || fallbackDates.dateFrom;
            const serverDateUpto = customDateUpto || fallbackDates.dateUpto;
            const resolvedSubmit = isMerge
                ? "ok"
                : isEmail
                ? (/^ok$/i.test(dbServer?.submit_action || "") ? "ok" : "email")
                : "dms";

            step = 1;
            lastTitle = step1Label;

            writeSse({
                type: "server",
                mode,
                serverIndex: idx + 1,
                totalServers: serversToRun.length,
                serverId: dbServer?.id || null,
                serverName,
                shortcut: shortcutName,
                serverIp: dbServer?.server_ip || "",
                servers: serversToRun.map((s) => ({
                    id: s.id,
                    server_name: s.server_name,
                    shortcut_name: s.shortcut_name,
                    server_ip: s.server_ip || "",
                })),
                timestamp: new Date().toISOString(),
            });

            sendStep(1, step1Label, `[${idx + 1}/${serversToRun.length}] Connecting to '${shortcutName}' (${dbServer?.server_ip || serverName})...`, true);
            sendLog(`══════════════════════════════════════════════════════════════`, 1, step1Label);
            sendLog(
                `▶ [SERVER ${idx + 1}/${serversToRun.length}] Connecting & Starting ${modeTitle} for '${serverName}' (${shortcutName}${dbServer?.server_ip ? ` • IP: ${dbServer.server_ip}` : ""}${isDesktopReport ? ` • Dates: ${serverDateFrom}..${serverDateUpto}` : ""})`,
                1,
                step1Label
            );

            const result = await vynfinanceService.runVynfinanceAutomation({
                username: dbServer?.app_username || "",
                password: dbServer?.app_password || "",
                rdpUsername,
                rdpPassword,
                serverIp: dbServer?.server_ip || null,
                serverId: dbServer?.id || null,
                dateFrom: isDesktopReport ? serverDateFrom : "",
                dateUpto: isDesktopReport ? serverDateUpto : "",
                action: isDesktopReport ? "full" : "dms",
                submitButton: resolvedSubmit,
                shortcut: shortcutName,
                emailProcesses: customEmailProcesses || (Array.isArray(dbServer?.email_processes) ? dbServer.email_processes : undefined),
                force: true,
                compCode,
                onFrame: (imageDataUrl, meta) => {
                    // Drop frame only if socket buffer is backed up (>512KB) so live video never lags behind reality
                    if (res.socket && res.socket.writableLength > 524288) return;
                    writeSse({
                        type: "frame",
                        image: imageDataUrl,
                        cursor: meta?.cursor || null,
                        shortcut: shortcutName,
                        serverIndex: idx + 1,
                        timestamp: Date.now(),
                    });
                },
                onCursor: (cursor) => {
                    writeSse({
                        type: "cursor",
                        cursor,
                        shortcut: shortcutName,
                        serverIndex: idx + 1,
                        timestamp: Date.now(),
                    });
                },
                onLog: (msg) => {
                    let detectedStep = step;
                    let stepTitle = lastTitle;

                    if (isMerge || /suwalka/i.test(shortcutName)) {
                        if (/\[STEP 1\]|\[STEP 2\]|\[STEP 3\]|\[SUWALKA-STAGE 1\]|connectAndWaitGateway|accounts_module_f1|step3Login|\[STEP 4\]|Set Multi Branch/i.test(msg)) {
                            detectedStep = 1;
                            stepTitle = "RDP & Accounts Login";
                        } else if (/\[SUWALKA-STAGE 2\]|Step 1\/5:|Suwalka_Veh_Outstanding|step5OutstandingDr/i.test(msg)) {
                            detectedStep = 2;
                            stepTitle = "Sheet 1/5: Outstanding";
                        } else if (/\[SUWALKA-STAGE 3\]|Step [2345]\/5:|\[INCREMENTAL-MERGE\]|Delivery_Register|ICM_Register|Insurance_Ledger|User_Log_Report/i.test(msg)) {
                            detectedStep = 3;
                            stepTitle = "Sheets 2-5 Export & Merge";
                        } else if (/\[SUWALKA-STAGE 4\]|ALL 5 REPORTS VERIFIED|sendMergedReportEmail|\[EMAIL SENT\]/i.test(msg)) {
                            detectedStep = 4;
                            stepTitle = "5/5 Verify & SMTP Email";
                        }
                    } else if (isEmail) {
                        if (/\[STEP 1\]|rana_connect_and_launch|Starting Full Desktop|connectAndWaitGateway|Gateway of Software|AUTOVYN_/i.test(msg)) {
                            detectedStep = 1;
                            stepTitle = "RDP & ERP Launch";
                        } else if (/\[STEP 2\]|rana_accounts_login|step2AccountsModule|step3Login|Accounts Module|Entering ERP credentials/i.test(msg)) {
                            detectedStep = 2;
                            stepTitle = "Accounts Login";
                        } else if (/\[STEP 3\]|rana_startup_delvdate_email|Mail 1\/2|Startup PrintView|Delv\.Date|step4NavigateIcm/i.test(msg)) {
                            detectedStep = 3;
                            stepTitle = "Startup Mail (Delv.Date)";
                        } else if (/\[STEP 4\]|\[STEP 5\]|\[STEP 6\]|rana_cost_sheet_icm_bnd_email|Mail 2\/2|ICM Register|BND|step5PrintView|step6Dispatch/i.test(msg)) {
                            detectedStep = 4;
                            stepTitle = "ICM Register (BND) Mail";
                        }
                    } else {
                        if (/unicorn_connect_and_clean|\[STEP 1\]|Starting Full Desktop|Remote Desktop connected|xfreerdp/i.test(msg)) {
                            detectedStep = 1;
                            stepTitle = "RDP & Session Init";
                        } else if (/unicorn_launch_dms|unicorn_wait_server|\[STEP 2\]|\[STEP 3\]|launching 'DMS'|DMS server|Spring Boot/i.test(msg)) {
                            detectedStep = 2;
                            stepTitle = "CMD & App Startup";
                        } else if (/unicorn_chrome_scheduler|\[STEP 4\]|Opening Google Chrome|getMasterData|Start Fin\. Data Scheduler/i.test(msg)) {
                            detectedStep = 3;
                            stepTitle = "Chrome Master Sync";
                        } else if (/dms_launch_dmsync|\[STEP 6\]|\[STEP 5\]|DMSYNC/i.test(msg)) {
                            detectedStep = 4;
                            stepTitle = "DMSync DB Process";
                        }
                    }

                    const nextStep = Math.max(step, detectedStep);
                    if (nextStep !== step || stepTitle !== lastTitle) {
                        step = nextStep;
                        lastTitle = stepTitle;
                        sendStep(step, stepTitle, `[${idx + 1}/${serversToRun.length}] ${msg}`);
                    }

                    sendLog(msg, step, lastTitle);
                },
            });

            const ok = Boolean(result && result.success);
            if (!ok) allOk = false;

            if (dbServer?.id) {
                try {
                    await rpaModel.updateVynfinanceServerRunStatus(
                        dbServer.id,
                        ok ? "SUCCESS" : "FAILED",
                        ok ? null : (result?.message || `${modeTitle} automation failed`),
                        compCode
                    );
                } catch (_) {}
            }

            perServerResults.push({
                serverId: dbServer?.id || null,
                serverName,
                shortcut: shortcutName,
                success: ok,
                status: result?.status || (ok ? "SUCCESS" : "FAILED"),
                message: result?.message || "",
            });

            sendLog(
                `${ok ? "✅" : "❌"} [SERVER ${idx + 1}/${serversToRun.length}] ${serverName}: ${ok ? "COMPLETED SUCCESSFULLY" : (result?.message || "FAILED")}`,
                4,
                ok ? "Completed" : "Failed"
            );
            sendLog(
                isDesktopReport
                    ? `🔌 [SERVER ${idx + 1}/${serversToRun.length}] Disconnected RDP from '${shortcutName}'${dbServer?.server_ip ? ` (${dbServer.server_ip})` : ""}.`
                    : `🔌 [SERVER ${idx + 1}/${serversToRun.length}] Disconnected RDP from '${shortcutName}'${dbServer?.server_ip ? ` (${dbServer.server_ip})` : ""}; remote DMS processes kept active on server.`,
                4,
                ok ? "Completed" : "Failed"
            );
            if (idx + 1 < serversToRun.length && !clientClosed) {
                await new Promise((r) => setTimeout(r, 1500));
            }
        }

        clearInterval(keepaliveTimer);
        const passedCount = perServerResults.filter((r) => r.success).length;
        const summaryMsg =
            serversToRun.length === 1
                ? (perServerResults[0]?.message || (allOk ? `${modeTitle} executed successfully.` : `${modeTitle} failed.`))
                : `Completed ${passedCount}/${serversToRun.length} active ${modeTitle} server(s): ${perServerResults.map((r) => `${r.shortcut}=${r.success ? "OK" : "FAILED"}`).join(", ")}`;

        if (mode === "dms") {
            try {
                const { sendRpaWhatsAppAlert } = require("./rpaStudio.service");
                if (typeof sendRpaWhatsAppAlert === "function") {
                    const failCount = perServerResults.length - passedCount;
                    const details = perServerResults.map((r) => `${r.shortcut || "DMS"}: ${r.success ? "OK" : "FAILED"}`).join(", ");
                    await sendRpaWhatsAppAlert({
                        compCode,
                        dealerName: `All DMS (${perServerResults.length || 1})`,
                        processName: "DMS Integration",
                        statusMessage: `${passedCount} OK, ${failCount} FAILED | ${details}`,
                    });
                }
            } catch (_) {}
        }

        if (allOk) {
            writeSse({
                type: "complete",
                completed: true,
                success: true,
                message: summaryMsg,
                servers: perServerResults,
                timestamp: new Date().toISOString(),
            });
        } else {
            writeSse({
                type: "error",
                completed: true,
                success: false,
                message: summaryMsg,
                servers: perServerResults,
                timestamp: new Date().toISOString(),
            });
        }
        if (!res.writableEnded) res.end();
    } catch (err) {
        clearInterval(keepaliveTimer);
        console.error(`[RPA-CONTROLLER] ${modeTitle} stream error:`, err);
        writeSse({
            type: "error",
            completed: true,
            success: false,
            message: err.message,
            error: err.message,
            timestamp: new Date().toISOString(),
        });
        if (!res.writableEnded) res.end();
    }
}

/**
 * Live SSE stream for VYNFINANCE DMS Automation (Unicorn & All Active DMS Servers sequential queue).
 * GET /api/rpa/dms/live-stream?shortcut=ALL_ACTIVE_DMS_SERVERS
 */
async function streamDmsAutomation(req, res) {
    return streamVynfinanceBatch(req, res, "dms");
}

/**
 * Live SSE stream for VYNFINANCE Email Automation (Rana Motors 2-Mail Process & Active Email Servers).
 * GET /api/rpa/vynfinance-email/live-stream?shortcut=ALL_ACTIVE_EMAIL_SERVERS&dateFrom=...&dateUpto=...
 */
async function streamVynfinanceEmailAutomation(req, res) {
    return streamVynfinanceBatch(req, res, "email");
}

/**
 * Live SSE stream for Suwalka 5-Sheet Excel Merge & Consolidated Email Dispatch.
 * GET /api/rpa/vynfinance-merge/live-stream?shortcut=Suwalka Motors Start-up&dateFrom=...&dateUpto=...
 */
async function streamVynfinanceMergeAutomation(req, res) {
    return streamVynfinanceBatch(req, res, "merge");
}

/**
 * GET /api/rpa/dms/latest-screen
 * Serves the latest live screenshot captured from the active Linux RPA session
 */
async function getDmsLatestScreen(req, res) {
    try {
        const fs = require("fs");
        const os = require("os");
        const path = require("path");
        const lastDir = process.env.RPA_LINUX_RESULT_DIR || path.join(os.homedir(), "RPA", "rpa_last");
        const candidates = [
            { file: path.join(lastDir, "latest.jpg"), mime: "image/jpeg" },
            { file: path.join(lastDir, "latest.png"), mime: "image/png" },
        ];

        for (const c of candidates) {
            if (fs.existsSync(c.file)) {
                const buf = await fs.promises.readFile(c.file);
                if (buf && buf.length > 100) {
                    res.setHeader("Content-Type", c.mime);
                    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
                    res.setHeader("Pragma", "no-cache");
                    res.setHeader("Expires", "0");
                    return res.send(buf);
                }
            }
        }

        return res.status(204).end();
    } catch (err) {
        if (err && err.code === "ENOENT") {
            return res.status(204).end();
        }
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/vynfinance/servers
 */
async function listVynfinanceServers(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode;
        const servers = await rpaModel.getVynfinanceServers(compCode);
        res.json({ success: true, count: servers.length, servers });
    } catch (err) {
        console.error("[RPA-CONTROLLER] List Vynfinance Servers error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/vynfinance/servers
 */
async function saveVynfinanceServer(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode;
        const data = req.body;
        if (!data.server_name || !data.shortcut_name) {
            return res.status(400).json({ success: false, error: "server_name and shortcut_name are required." });
        }

        // Validate unique IP if provided
        if (data.server_ip && data.server_ip.trim()) {
            const existing = await rpaModel.getVynfinanceServerByIp(data.server_ip.trim(), compCode);
            if (existing) {
                return res.status(400).json({ 
                    success: false, 
                    error: `Server with IP '${data.server_ip.trim()}' already exists (${existing.server_name}). Same IP cannot be created!` 
                });
            }
        }

        const newId = await rpaModel.createVynfinanceServer(data, compCode);
        res.json({ success: true, message: "Server configuration saved successfully.", id: newId });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Save Vynfinance Server error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * PUT /api/rpa/vynfinance/servers/:id
 */
async function updateVynfinanceServer(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode ;
        const id = parseInt(req.params.id, 10);
        const data = req.body;

        // Validate unique IP on update if provided
        if (data.server_ip && data.server_ip.trim()) {
            const existing = await rpaModel.getVynfinanceServerByIp(data.server_ip.trim(), compCode);
            if (existing && existing.id !== id) {
                return res.status(400).json({ 
                    success: false, 
                    error: `Another server with IP '${data.server_ip.trim()}' already exists (${existing.server_name}). Same IP cannot be used!` 
                });
            }
        }

        await rpaModel.updateVynfinanceServer(id, data, compCode);
        res.json({ success: true, message: "Server configuration updated successfully." });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Update Vynfinance Server error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * DELETE /api/rpa/vynfinance/servers/:id
 */
async function deleteVynfinanceServer(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode ;
        const id = parseInt(req.params.id, 10);
        await rpaModel.deleteVynfinanceServer(id, compCode);
        res.json({ success: true, message: "Server configuration deleted successfully." });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Delete Vynfinance Server error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/vynfinance/servers/:id/toggle
 */
async function toggleVynfinanceServer(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode ;
        const id = parseInt(req.params.id, 10);
        await rpaModel.toggleVynfinanceServerActive(id, compCode);
        res.json({ success: true, message: "Server status toggled successfully." });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Toggle Vynfinance Server error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/vynfinance/servers/:id/toggle-process
 * Body: { process: "dms" | "email" | "merge" }
 */
async function toggleVynfinanceServerProcess(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode;
        const id = parseInt(req.params.id, 10);
        const processType = (req.body?.process || req.query?.process || "dms").toLowerCase();
        await rpaModel.toggleVynfinanceServerProcess(id, processType, compCode);
        res.json({ success: true, message: `Server ${processType.toUpperCase()} status toggled successfully.` });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Toggle Vynfinance Server Process error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/vynfinance/email-processes
 * Returns master catalog of configurable Email processes
 */
async function getVynfinanceEmailProcesses(req, res) {
    res.json({
        success: true,
        processes: rpaModel.EMAIL_PROCESS_CATALOG || [],
    });
}

/**
 * POST /api/rpa/vynfinance/servers/:id/toggle-email-process
 * Body: { processId: "ICM_DELV_DATE" | "ICM_BND" | ... }
 */
async function toggleVynfinanceEmailProcess(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode;
        const id = parseInt(req.params.id, 10);
        const processId = req.body?.processId || req.query?.processId || req.body?.process;
        const email_processes = await rpaModel.toggleVynfinanceEmailProcess(id, processId, compCode);
        res.json({
            success: true,
            email_processes,
            message: `Email process '${processId}' toggled successfully.`,
        });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Toggle Vynfinance Email Process error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/config
 * Get all RPA configurations from database
 */
async function getRpaConfigList(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const configs = await rpaModel.getAllRpaConfig(compCode);
        res.json({ success: true, configs });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Get RPA Config error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * POST /api/rpa/config
 * Set or update RPA configuration in database
 */
async function updateRpaConfig(req, res) {
    try {
        const compCode = resolveCompCode(req);
        const { key, value, description } = req.body || {};
        if (!key || value === undefined) {
            return res.status(400).json({ success: false, message: "Both 'key' and 'value' are required." });
        }
        await rpaModel.setRpaConfig(key, value, description, compCode);
        res.json({ success: true, message: `Configuration '${key}' updated in database.` });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Update RPA Config error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

/**
 * GET /api/rpa/screenshots/:fileName
 * View or download captured failure screenshot
 */
async function getScreenshot(req, res) {
    try {
        const fileName = path.basename(req.params.fileName);
        const screenshotDir = path.resolve(__dirname, "../../downloads/rpa/screenshots");
        const filePath = path.join(screenshotDir, fileName);

        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ success: false, message: "Screenshot not found." });
        }

        res.sendFile(filePath);
    } catch (err) {
        console.error("[RPA-CONTROLLER] Get screenshot error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
}

module.exports = {
    getHealth,
    getJobs,
    getJobById,
    scanFolder,
    scanMailbox,
    retryJob,
    getScreenshot,
    downloadAttendance,
    streamAttendance,
    downloadAttendanceFile,
    getWhatsAppStatus,
    streamWhatsAppQr,
    readWhatsAppOtp,
    disconnectWhatsApp,
    streamWhatsAppAutomation,
    getOutlookStatus,
    readOutlookOtp,
    disconnectOutlook,
    streamOutlookAutomation,
    getEmailOAuthUrl,
    handleEmailOAuthCallback,
    getDealerMailboxes,
    testDealerMailbox,
    readDealerEmailOtp,
    disconnectDealerMailbox,
    streamDealerEmailAutomation,
    triggerVynfinanceLogin,
    streamVynfinanceAutomation,
    streamVynfinanceEmailAutomation,
    streamVynfinanceMergeAutomation,
    streamDmsAutomation,
    getDmsLatestScreen,
    listVynfinanceServers,
    saveVynfinanceServer,
    updateVynfinanceServer,
    deleteVynfinanceServer,
    toggleVynfinanceServer,
    toggleVynfinanceServerProcess,
    getVynfinanceEmailProcesses,
    toggleVynfinanceEmailProcess,
    getRpaConfigList,
    updateRpaConfig,
};


