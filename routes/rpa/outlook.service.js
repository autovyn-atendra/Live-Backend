/**
 * ==============================================================================
 * AUTOVYN ERP - OUTLOOK / OFFICE 365 RPA SERVICE
 * ==============================================================================
 * 
 * Provides automated Outlook / Office 365 email OTP interception and portal
 * login automation using Playwright and Microsoft Graph API.
 * 
 * Features:
 *   1. Dual-mode OTP retrieval:
 *      - Mode A: Outlook Web (Playwright persistent session in D:/ERP/outlook_sessions)
 *      - Mode B: Microsoft Graph API (Direct cloud query if permissions are active)
 *   2. Real-time CDP Screencast streaming via Server-Sent Events (SSE)
 *   3. Universal OTP pattern extractor (4 to 6 digit codes)
 *   4. Clean, modular, and fault-tolerant architecture
 * ==============================================================================
 */

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const graphService = require("./graph.service");

// Directory where persistent Outlook browser profiles are kept
const OUTLOOK_SESSIONS_ROOT = path.resolve("D:/ERP/outlook_sessions");

if (!fs.existsSync(OUTLOOK_SESSIONS_ROOT)) {
    fs.mkdirSync(OUTLOOK_SESSIONS_ROOT, { recursive: true });
}

// In-memory active session map to avoid multiple instances of the same user profile
const activeSessions = new Map();

/**
 * Clean up stale Windows Chrome lock files and zombie processes
 * Prevents "ProcessSingleton" launch failures
 */
function cleanupStaleSessionLocks(userDataDir) {
    if (!userDataDir || !fs.existsSync(userDataDir)) return;

    const lockFiles = ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"];
    for (const lock of lockFiles) {
        const fullPath = path.join(userDataDir, lock);
        try {
            if (fs.existsSync(fullPath)) {
                fs.unlinkSync(fullPath);
                console.log(`[OUTLOOK-SERVICE] Cleared stale lock: ${fullPath}`);
            }
        } catch (_) {}
    }

    try {
        const { execSync } = require("child_process");
        const cleanPath = userDataDir.replace(/\\/g, "\\\\");
        const cmd = `powershell -NoProfile -Command "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.Name -match 'chrome|chromium|msedge') -and ($_.CommandLine -match '${cleanPath.replace(/'/g, "''")}') } | Stop-Process -Force -ErrorAction SilentlyContinue"`;
        execSync(cmd, { stdio: "ignore", timeout: 4000 });
    } catch (_) {}
}

/**
 * Universal OTP Extractor
 * Extracts 4-6 digit numeric OTP codes from subject or email body text
 */
function extractOtpFromText(text) {
    if (!text || typeof text !== "string") return null;
    const clean = text.replace(/[\r\n]+/g, " ");

    // Pattern 1: Keyword followed by OTP
    // e.g. "Your verification code is 482910", "OTP: 123456"
    const patternA = /(?:otp|code|pin|verification|passcode|login code)[^\d]{1,30}(\b\d{4,6}\b)/i;
    const matchA = clean.match(patternA);
    if (matchA && matchA[1]) return matchA[1];

    // Pattern 2: OTP followed by keyword
    // e.g. "482910 is your login code", "1234 is your OTP"
    const patternB = /(\b\d{4,6}\b)[^\d]{1,30}(?:otp|code|pin|verification|passcode|is your|valid for)/i;
    const matchB = clean.match(patternB);
    if (matchB && matchB[1]) return matchB[1];

    // Pattern 3: Fallback - find any standalone 4-6 digit number (excluding years)
    const noTime = clean.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "").replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "");
    const allMatches = Array.from(noTime.matchAll(/\b\d{4,6}\b/g)).map((m) => m[0]);
    const valid = allMatches.filter((n) => !["2023", "2024", "2025", "2026", "2027", "2028"].includes(n));
    if (valid.length > 0) {
        return valid[0];
    }

    return null;
}

/**
 * Get the dedicated session directory for a specific user
 */
function getSessionDir(userId) {
    const cleanId = String(userId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
    const dir = path.join(OUTLOOK_SESSIONS_ROOT, `user_${cleanId}`);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

/**
 * Check if user has an existing saved Outlook session directory
 */
function hasSavedSession(userId) {
    const dir = getSessionDir(userId);
    const defaultDir = path.join(dir, "Default");
    return fs.existsSync(defaultDir) && fs.readdirSync(defaultDir).length > 2;
}

/**
 * Launch Chromium with persistent user context
 */
async function launchPersistentContext(userDataDir, options = {}) {
    cleanupStaleSessionLocks(userDataDir);

    const baseArgs = [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--disable-features=IsolateOrigins,site-per-process",
        "--start-maximized",
        ...(options.args || []),
    ];

    const launchOpts = {
        headless: options.headless ?? false,
        viewport: null,
        args: baseArgs,
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
        slowMo: options.slowMo || 0,
        ignoreDefaultArgs: ["--enable-automation"],
    };

    try {
        return await chromium.launchPersistentContext(userDataDir, {
            ...launchOpts,
            channel: "chromium",
        });
    } catch (err) {
        console.warn(`[OUTLOOK-SERVICE] Chromium launch fallback: ${err.message}`);
        // Fallback to installed system Chrome or Edge
        for (const channel of ["chrome", "msedge"]) {
            try {
                return await chromium.launchPersistentContext(userDataDir, {
                    ...launchOpts,
                    channel,
                });
            } catch (_) {}
        }
        throw err;
    }
}

/**
 * Try to fetch latest OTP via Microsoft Graph API
 * Fast sub-second check if MS Graph is authorized
 */
async function fetchOtpViaGraphApi(mailbox, sinceTimestamp = 0) {
    try {
        const token = await graphService.getAccessToken();
        if (!token) return null;

        const effectiveMailbox = mailbox || process.env.MS_MAILBOX || process.env.MS_ORGANIZER_EMAIL || "info@autovyn.com";
        const sinceIso = new Date(sinceTimestamp || Date.now() - 120000).toISOString();

        const endpoint = `users/${encodeURIComponent(effectiveMailbox)}/messages`;
        const params = {
            $select: "id,subject,bodyPreview,receivedDateTime,from",
            $top: 5,
            $orderby: "receivedDateTime desc",
            $filter: `receivedDateTime ge ${sinceIso}`,
        };

        const response = await graphService.callGraphApi(endpoint, { params });
        const messages = response.value || [];

        for (const msg of messages) {
            const subject = msg.subject || "";
            const preview = msg.bodyPreview || "";
            const combined = `${subject} ${preview}`;
            const otp = extractOtpFromText(combined);
            if (otp) {
                console.log(`[OUTLOOK-GRAPH] Intercepted OTP (${otp}) from subject: "${subject}"`);
                return {
                    otp,
                    subject,
                    from: msg.from?.emailAddress?.address || "Outlook",
                    receivedDateTime: msg.receivedDateTime,
                    source: "Microsoft Graph API",
                };
            }
        }
    } catch (err) {
        // Graph API not permitted or configured; fallback to web
        console.log(`[OUTLOOK-GRAPH] Graph API check skipped: ${err.message}`);
    }
    return null;
}

/**
 * Monitor Outlook Web inbox in Playwright for an incoming OTP email
 */
async function readOtpFromOutlookWebPage(outlookPage, timeoutMs = 60000, sinceTimestamp = 0) {
    const startTime = Date.now();
    console.log(`[OUTLOOK-WEB] Watching Outlook Web inbox for incoming OTP (timeout: ${timeoutMs / 1000}s)...`);

    while (Date.now() - startTime < timeoutMs) {
        if (outlookPage.isClosed()) {
            throw new Error("Outlook page was closed prematurely");
        }

        try {
            // Check top visible email rows in Outlook Web
            // Outlook Web selectors: [role="option"], [data-convid], div[aria-label*="unread" i]
            const emailItems = await outlookPage.$$("[role='option'], div[aria-label*='received' i], div[data-convid]");

            for (let i = 0; i < Math.min(emailItems.length, 5); i++) {
                const item = emailItems[i];
                const text = await item.innerText().catch(() => "");
                if (!text) continue;

                // Check if this row mentions OTP / code / verification / teachoo / autovyn
                const otp = extractOtpFromText(text);
                if (otp) {
                    console.log(`[OUTLOOK-WEB] Found OTP in inbox list preview: ${otp}`);
                    return {
                        otp,
                        source: "Outlook Web (Preview)",
                        preview: text.substring(0, 100),
                    };
                }

                // If text seems like an OTP email, click on it to open the reading pane
                if (/(?:otp|code|verification|teachoo|autovyn|login|passcode)/i.test(text)) {
                    await item.click().catch(() => {});
                    await outlookPage.waitForTimeout(1000);

                    // Check reading pane for full body text
                    const readingPane = await outlookPage.$("[role='document'], [aria-label='Message body'], .ReadingPaneContainer");
                    if (readingPane) {
                        const bodyText = await readingPane.innerText().catch(() => "");
                        const bodyOtp = extractOtpFromText(bodyText);
                        if (bodyOtp) {
                            console.log(`[OUTLOOK-WEB] Found OTP in reading pane: ${bodyOtp}`);
                            return {
                                otp: bodyOtp,
                                source: "Outlook Web (Reading Pane)",
                                preview: bodyText.substring(0, 100),
                            };
                        }
                    }
                }
            }
        } catch (err) {
            console.warn(`[OUTLOOK-WEB] Error inspecting Outlook page: ${err.message}`);
        }

        await outlookPage.waitForTimeout(2000);
    }

    return null;
}

/**
 * Check Outlook connection status
 */
async function getOutlookStatus(userId = "admin") {
    const saved = hasSavedSession(userId);
    const graphCheck = await graphService.testConnection().catch(() => ({ connected: false }));

    return {
        success: true,
        userId,
        hasSavedWebSession: saved,
        graphApiConnected: graphCheck.connected || false,
        graphMailbox: graphCheck.mailbox || process.env.MS_ORGANIZER_EMAIL || "info@autovyn.com",
        status: saved || graphCheck.connected ? "connected" : "needs_login",
    };
}

/**
 * Main 1-Click RPA Streamer:
 * Opens Target Portal, enters email, clicks "Send OTP", fetches OTP from Outlook,
 * fills OTP into portal, and completes login!
 */
async function streamPortalAutomation(res, options = {}) {
    const userId = options.userId || "admin";
    const targetUrl = options.targetUrl || "https://www.teachoo.com/login-email/1/";
    const email = options.email || process.env.MS_ORGANIZER_EMAIL || "info@autovyn.com";
    const outlookUrl = options.outlookUrl || "https://outlook.office.com/mail/";

    // Setup SSE Headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.flushHeaders?.();

    let stepCounter = 1;
    const sendStep = (title, detail, extra = {}) => {
        if (res.writableEnded) return;
        const payload = {
            step: stepCounter++,
            title,
            detail,
            currentUrl: extra.currentUrl || targetUrl,
            timestamp: new Date().toISOString(),
            ...extra,
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const sendScreenshot = async (page) => {
        if (res.writableEnded || !page || page.isClosed()) return;
        try {
            const buf = await page.screenshot({ type: "jpeg", quality: 60, timeout: 3000 });
            res.write(`data: ${JSON.stringify({ screenshot: buf.toString("base64") })}\n\n`);
        } catch (_) {}
    };

    sendStep("Initializing Outlook RPA Engine", "Launching Playwright persistent browser environment...");

    const userDataDir = getSessionDir(userId);
    let context = null;

    try {
        context = await launchPersistentContext(userDataDir, {
            headless: false,
            args: ["--window-size=1280,800"],
        });

        // Tab 1: Outlook Web
        const outlookPage = context.pages().length > 0 ? context.pages()[0] : await context.newPage();
        await outlookPage.setViewportSize({ width: 1280, height: 800 }).catch(() => {});

        sendStep("Connecting to Outlook / Office 365", `Opening Outlook Web: ${outlookUrl}`, { currentUrl: outlookUrl });
        await outlookPage.goto(outlookUrl, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
        await outlookPage.waitForTimeout(2000);
        await sendScreenshot(outlookPage);

        // Check if user is logged into Outlook Web
        const isOutlookLoggedIn = await outlookPage.evaluate(() => {
            return Boolean(document.querySelector("[role='listbox'], [role='option'], #searchBoxId-Mail, .ms-Icon--Mail"));
        });

        if (!isOutlookLoggedIn) {
            sendStep(
                "Outlook Login Required",
                "Please sign in to your Outlook / Office 365 account on the browser window or wait...",
                { currentUrl: outlookPage.url() }
            );
            // Give user up to 30 seconds to sign in if not logged in
            for (let i = 0; i < 15; i++) {
                if (outlookPage.isClosed()) break;
                await outlookPage.waitForTimeout(2000);
                const loggedNow = await outlookPage.evaluate(() => {
                    return Boolean(document.querySelector("[role='listbox'], [role='option'], #searchBoxId-Mail, .ms-Icon--Mail"));
                }).catch(() => false);
                if (loggedNow) {
                    console.log("[OUTLOOK-SERVICE] User successfully signed into Outlook Web!");
                    break;
                }
            }
        }

        // Tab 2: Target Portal (e.g. Teachoo or Autovyn ERP)
        const portalPage = await context.newPage();
        await portalPage.setViewportSize({ width: 1280, height: 800 }).catch(() => {});

        sendStep("Opening Target Portal", `Navigating to: ${targetUrl}`, { currentUrl: targetUrl });
        await portalPage.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
        await portalPage.waitForTimeout(1500);
        await sendScreenshot(portalPage);

        // Step 2: Fill Email
        sendStep("Entering Email Address", `Filling email: ${email}`, { currentUrl: targetUrl });

        const emailInputSelector = "input#id_email, input[type='email'], input[name*='email' i], input[placeholder*='email' i]";
        const emailInput = await portalPage.waitForSelector(emailInputSelector, { timeout: 15000 });
        await emailInput.fill("");
        await emailInput.fill(email);
        await portalPage.waitForTimeout(500);
        await sendScreenshot(portalPage);

        // Step 3: Trigger OTP
        sendStep("Requesting OTP", "Clicking 'Send OTP' / 'Send my login code' button...", { currentUrl: targetUrl });
        const requestTime = Date.now();

        const submitBtnSelector = "button#submit-id-email, button:has-text('login code'), button:has-text('Send OTP'), button:has-text('Get OTP'), button[type='submit']";
        const submitBtn = await portalPage.$(submitBtnSelector);
        if (submitBtn) {
            await submitBtn.click();
        } else {
            await emailInput.press("Enter");
        }

        await portalPage.waitForTimeout(2000);
        await sendScreenshot(portalPage);

        // Step 4: Intercept OTP from Outlook (Dual-mode: Graph API + Outlook Web)
        sendStep("Checking Outlook for OTP", `Listening for incoming verification email to ${email}...`, { currentUrl: outlookUrl });

        let detectedOtp = null;
        let otpSource = null;
        const maxWaitMs = 60000;
        const checkStart = Date.now();

        while (Date.now() - checkStart < maxWaitMs) {
            // 1. Try Graph API first
            const graphResult = await fetchOtpViaGraphApi(email, requestTime);
            if (graphResult && graphResult.otp) {
                detectedOtp = graphResult.otp;
                otpSource = graphResult.source;
                break;
            }

            // 2. Try Outlook Web page in Tab 1
            if (!outlookPage.isClosed()) {
                const webResult = await readOtpFromOutlookWebPage(outlookPage, 4000, requestTime);
                if (webResult && webResult.otp) {
                    detectedOtp = webResult.otp;
                    otpSource = webResult.source;
                    break;
                }
            }

            // Update screencast alternately
            await sendScreenshot(portalPage);
            await new Promise((r) => setTimeout(r, 2000));
        }

        if (!detectedOtp) {
            throw new Error(`No OTP email received in Outlook for ${email} within 60 seconds.`);
        }

        sendStep("OTP Intercepted Successfully!", `Found Code: [ ${detectedOtp} ] via ${otpSource}`, {
            otp: detectedOtp,
            currentUrl: targetUrl,
        });

        // Step 5: Fill OTP into Target Portal
        sendStep("Entering OTP into Portal", `Auto-typing verification code ${detectedOtp}...`, { currentUrl: portalPage.url() });
        await portalPage.bringToFront();

        const otpInputSelector = "input[name*='otp' i], input[id*='otp' i], input[placeholder*='otp' i], input[placeholder*='code' i], input[type='number'], input[maxlength='6'], input[maxlength='4']";
        const otpInput = await portalPage.waitForSelector(otpInputSelector, { timeout: 15000 });
        await otpInput.fill("");
        await otpInput.type(detectedOtp, { delay: 100 });
        await portalPage.waitForTimeout(500);
        await sendScreenshot(portalPage);

        // Step 6: Click Verify / Login
        sendStep("Verifying OTP", "Submitting verification code...", { currentUrl: portalPage.url() });
        const verifyBtnSelector = "button:has-text('Verify'), button:has-text('Submit'), button:has-text('Login'), button:has-text('Continue'), button[type='submit']";
        const verifyBtn = await portalPage.$(verifyBtnSelector);
        if (verifyBtn) {
            await verifyBtn.click();
        } else {
            await otpInput.press("Enter");
        }

        // Wait for post-login navigation
        await portalPage.waitForTimeout(4000);
        await sendScreenshot(portalPage);

        const finalUrl = portalPage.url();
        console.log(`[OUTLOOK-SERVICE] Login finished. Final URL: ${finalUrl}`);

        // Emit Complete Event
        if (!res.writableEnded) {
            res.write(
                `data: ${JSON.stringify({
                    completed: true,
                    success: true,
                    title: "Outlook RPA Login Complete!",
                    otp: detectedOtp,
                    finalUrl,
                    message: `Successfully authenticated using Outlook OTP: ${detectedOtp}`,
                })}\n\n`
            );
            res.end();
        }
    } catch (err) {
        console.error("[OUTLOOK-SERVICE] Automation Error:", err);
        if (!res.writableEnded) {
            res.write(
                `data: ${JSON.stringify({
                    completed: true,
                    success: false,
                    title: "Outlook RPA Failed",
                    message: err.message,
                })}\n\n`
            );
            res.end();
        }
    } finally {
        // Keep context open briefly for user inspection, then clean up
        setTimeout(() => {
            if (context) {
                context.close().catch(() => {});
            }
        }, 15000);
    }
}

/**
 * Disconnect and clear user's Outlook session
 */
async function disconnectUserOutlook(userId = "admin") {
    const dir = getSessionDir(userId);
    cleanupStaleSessionLocks(dir);
    try {
        if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        return { success: true, message: `Outlook session cleared for user: ${userId}` };
    } catch (err) {
        return { success: false, error: err.message };
    }
}

module.exports = {
    getOutlookStatus,
    extractOtpFromText,
    fetchOtpViaGraphApi,
    readOtpFromOutlookWebPage,
    streamPortalAutomation,
    disconnectUserOutlook,
    hasSavedSession,
};
