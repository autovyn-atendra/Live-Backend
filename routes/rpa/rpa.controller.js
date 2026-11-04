const path = require("path");
const fs = require("fs");
const rpaService = require("./rpa.service");
const attendanceService = require("./attendance.service");

/**
 * Extract active company code from request headers, query, or body
 */
function resolveCompCode(req) {
    return req.headers.compcode || req.query.compcode || req.body?.compcode || process.env.RPA_COMP_CODE ;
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
 * GET /api/rpa/vynfinance/servers
 */
async function listVynfinanceServers(req, res) {
    try {
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode || "devteam";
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
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode || "devteam";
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
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode || "devteam";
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
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode || "devteam";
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
        const compCode = req.headers.compcode || req.query.compcode || req.body?.compcode || "devteam";
        const id = parseInt(req.params.id, 10);
        await rpaModel.toggleVynfinanceServerActive(id, compCode);
        res.json({ success: true, message: "Server status toggled successfully." });
    } catch (err) {
        console.error("[RPA-CONTROLLER] Toggle Vynfinance Server error:", err);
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
    listVynfinanceServers,
    saveVynfinanceServer,
    updateVynfinanceServer,
    deleteVynfinanceServer,
    toggleVynfinanceServer,
    getRpaConfigList,
    updateRpaConfig,
};


