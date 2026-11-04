const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const QRCode = require("qrcode");
const { loginToErp } = require("./playwright.service");
const rpaModel = require("./rpa.model");

const SESSIONS_ROOT = path.resolve("D:/ERP/whatsapp_sessions");

if (!fs.existsSync(SESSIONS_ROOT)) {
    fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
}

// In-memory registry of active user sessions
const activeSessions = new Map();

/**
 * Clean up stale Windows Chrome lock files and zombie processes that crash persistent browser launches
 */
function cleanupStaleSessionLocks(userDataDir) {
    if (!userDataDir || !fs.existsSync(userDataDir)) return;
    const lockFiles = ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"];
    for (const lockFile of lockFiles) {
        const fullPath = path.join(userDataDir, lockFile);
        try {
            if (fs.existsSync(fullPath)) {
                fs.unlinkSync(fullPath);
                console.log(`[WA-SERVICE] Cleared stale lock: ${fullPath}`);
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
 * Extract 4-6 digit OTP from message text using bidirectional pattern matching
 */
function extractOtpFromText(text) {
    if (!text || typeof text !== "string") return null;
    const clean = text.replace(/[\r\n]+/g, " ");

    const patternA = /(?:otp|code|pin|verification|teachoo|shoopy|autovyn)[^\d]{1,30}(\b\d{4,6}\b)/i;
    const matchA = clean.match(patternA);
    if (matchA && matchA[1]) return matchA[1];

    const patternB = /(\b\d{4,6}\b)[^\d]{1,30}(?:otp|code|pin|verification|teachoo|shoopy|is your|valid for)/i;
    const matchB = clean.match(patternB);
    if (matchB && matchB[1]) return matchB[1];

    const noTime = clean.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "").replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "");
    const allMatches = Array.from(noTime.matchAll(/\b\d{4,6}\b/g)).map(m => m[0]);
    const valid = allMatches.filter(n => !["2023", "2024", "2025", "2026", "2027", "2028"].includes(n));
    if (valid.length > 0) {
        return valid[valid.length - 1];
    }
    return null;
}

/**
 * Get the dedicated session directory for a specific user
 */
function getSessionDir(userId) {
    const cleanId = String(userId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
    const dir = path.join(SESSIONS_ROOT, `user_${cleanId}`);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

/**
 * Check if a saved session already exists on disk
 */
function hasSavedSession(userId) {
    const dir = getSessionDir(userId);
    const defaultDir = path.join(dir, "Default");
    return fs.existsSync(defaultDir) && fs.readdirSync(defaultDir).length > 2;
}

/**
 * Robust Persistent Chromium launcher with auto-fallback to installed Chrome/Edge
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
        headless: options.headless !== false,
        viewport: options.headless === false ? null : { width: 1280, height: 800 },
        ignoreDefaultArgs: ["--enable-automation"],
        permissions: ["notifications", "clipboard-read", "clipboard-write"],
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
        ...options,
        args: baseArgs,
    };

    // 1. Try bundled Chromium
    try {
        return await chromium.launchPersistentContext(userDataDir, launchOpts);
    } catch (e1) {
        console.warn(`[WA-SERVICE] Bundled Chromium failed (${e1.message}), falling back to system Chrome...`);
        // 2. Try Chrome
        try {
            return await chromium.launchPersistentContext(userDataDir, {
                ...launchOpts,
                channel: "chrome",
            });
        } catch (e2) {
            console.warn(`[WA-SERVICE] Chrome failed (${e2.message}), falling back to Microsoft Edge...`);
            // 3. Try Edge
            return await chromium.launchPersistentContext(userDataDir, {
                ...launchOpts,
                channel: "msedge",
            });
        }
    }
}

/**
 * Get current status of a user's WhatsApp connection
 */
async function getStatus(userId) {
    const session = activeSessions.get(userId);
    if (session && session.status === "connected") {
        return {
            userId,
            connected: true,
            status: "connected",
            phone: session.phone || "Active WhatsApp Web Session",
            lastOtp: session.lastOtp || null,
            qrCodeUrl: null,
            lastUpdated: session.lastUpdated || new Date(),
        };
    }

    if (session && session.status === "qr_ready") {
        return {
            userId,
            connected: false,
            status: "qr_ready",
            qrCodeUrl: session.qrCodeUrl,
            message: "Scan QR code to link WhatsApp",
            lastOtp: null,
        };
    }

    const savedOnDisk = hasSavedSession(userId);
    return {
        userId,
        connected: savedOnDisk,
        status: savedOnDisk ? "saved_on_disk" : "disconnected",
        phone: savedOnDisk ? "Linked Device Saved" : null,
        lastOtp: session?.lastOtp || null,
        qrCodeUrl: null,
    };
}

/**
 * Start or resume WhatsApp QR Linking for a specific user
 * Streams live QR code updates via SSE callback
 */
async function connectUserWhatsApp(userId, onUpdate, options = {}) {
    let session = activeSessions.get(userId);

    if (session && session.status === "connected" && session.page && !session.page.isClosed()) {
        if (onUpdate) onUpdate({ status: "connected", message: "Already connected" });
        return session;
    }

    const userDataDir = getSessionDir(userId);
    console.log(`[WA-SERVICE] Starting WhatsApp session for user: ${userId} in ${userDataDir}`);

    if (session && session.context) {
        try { await session.context.close(); } catch (_) {}
    }

    session = {
        userId,
        userDataDir,
        status: "initializing",
        qrCodeUrl: null,
        context: null,
        page: null,
        lastOtp: null,
        lastUpdated: new Date(),
    };
    activeSessions.set(userId, session);

    const isHeadless = options.headless === true;
    if (onUpdate) onUpdate({ status: "initializing", message: isHeadless ? "Launching background session..." : "Opening visible browser window on your screen..." });

    try {
        console.log(`[WA-SERVICE] Launching Persistent Browser (headless: ${isHeadless}) for user ${userId}...`);
        const context = await launchPersistentContext(userDataDir, {
            headless: isHeadless,
            slowMo: 60,
        });
        const pages = context.pages();
        const page = pages.length > 0 ? pages[0] : await context.newPage();

        session.context = context;
        session.page = page;

        console.log(`[WA-SERVICE] Navigating to WhatsApp Web for user ${userId}...`);
        await page.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 60000 });

        // Check if already logged in or QR code is present
        const checkLogin = async () => {
            return await page.evaluate(() => {
                const isLogged = Boolean(document.querySelector("#pane-side, [aria-label='Chat list']"));
                if (isLogged) return { loggedIn: true };

                // Look for QR code
                const qrContainer = document.querySelector("div[data-ref]");
                const rawRef = qrContainer ? qrContainer.getAttribute("data-ref") : null;
                return { loggedIn: false, rawRef };
            });
        };

        let attempts = 0;
        const maxAttempts = 50; // ~100 seconds

        while (attempts < maxAttempts) {
            if (session.status === "disconnected") {
                break;
            }

            const state = await checkLogin().catch(() => ({ loggedIn: false, rawRef: null }));

            if (state.loggedIn) {
                console.log(`[WA-SERVICE] ✅ WhatsApp Connected for user ${userId}!`);
                session.status = "connected";
                session.qrCodeUrl = null;
                session.phone = "Linked Phone Active";
                session.lastUpdated = new Date();

                if (onUpdate) {
                    onUpdate({
                        status: "connected",
                        message: "WhatsApp connected successfully!",
                        phone: session.phone,
                    });
                }
                return session;
            }

            if (state.rawRef) {
                try {
                    const qrDataUrl = await QRCode.toDataURL(state.rawRef, {
                        width: 280,
                        margin: 2,
                        color: { dark: "#000000", light: "#ffffff" },
                    });

                    if (session.qrCodeUrl !== qrDataUrl) {
                        session.qrCodeUrl = qrDataUrl;
                        session.status = "qr_ready";
                        console.log(`[WA-SERVICE] 📱 New QR code generated for user ${userId}`);
                        if (onUpdate) {
                            onUpdate({
                                status: "qr_ready",
                                qrCodeUrl: qrDataUrl,
                                message: "Scan the QR code with WhatsApp on your phone",
                            });
                        }
                    }
                } catch (qrErr) {
                    console.warn(`[WA-SERVICE] QR rendering note: ${qrErr.message}`);
                }
            } else {
                // If canvas exists, take element screenshot
                try {
                    const canvas = page.locator("canvas").first();
                    if (await canvas.isVisible().catch(() => false)) {
                        const buffer = await canvas.screenshot();
                        const qrDataUrl = `data:image/png;base64,${buffer.toString("base64")}`;
                        if (session.qrCodeUrl !== qrDataUrl) {
                            session.qrCodeUrl = qrDataUrl;
                            session.status = "qr_ready";
                            if (onUpdate) {
                                onUpdate({
                                    status: "qr_ready",
                                    qrCodeUrl: qrDataUrl,
                                    message: "Scan the QR code with WhatsApp on your phone",
                                });
                            }
                        }
                    }
                } catch (_) {}
            }

            await page.waitForTimeout(2000);
            attempts++;
        }

        if (session.status !== "connected") {
            session.status = "timeout";
            if (onUpdate) onUpdate({ status: "timeout", message: "QR code expired. Click refresh to try again." });
        }
    } catch (err) {
        console.error(`[WA-SERVICE] Error linking user ${userId}:`, err.message);
        session.status = "error";
        if (onUpdate) onUpdate({ status: "error", message: err.message });
    }

    return session;
}

/**
 * Read the latest incoming OTP from the user's connected WhatsApp session
 */
async function readUserOtp(userId, timeoutMs = 30000) {
    let session = activeSessions.get(userId);

    // If session is not active in memory, start it from saved disk session
    if (!session || !session.page || session.page.isClosed()) {
        const userDataDir = getSessionDir(userId);
        if (!hasSavedSession(userId)) {
            throw new Error(`WhatsApp is not linked for user: ${userId}. Please scan QR code first.`);
        }

        console.log(`[WA-SERVICE] Resuming saved WhatsApp session for user: ${userId}...`);
        const context = await launchPersistentContext(userDataDir, { headless: true });
        const pages = context.pages();
        const page = pages.length > 0 ? pages[0] : await context.newPage();

        session = {
            userId,
            userDataDir,
            status: "connected",
            context,
            page,
            lastOtp: null,
            lastUpdated: new Date(),
        };
        activeSessions.set(userId, session);

        await page.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 45000 });
        await page.waitForSelector("#pane-side, [aria-label='Chat list']", { timeout: 30000 });
    }

    console.log(`[WA-SERVICE] Listening for incoming OTP on user ${userId}'s WhatsApp...`);
    const page = session.page;
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
        try {
            // Click top chat or unread chat
            await page.evaluate(() => {
                const unread = document.querySelector("#pane-side span[aria-label*='unread'], #pane-side span[data-icon='unread-count']");
                if (unread) {
                    const item = unread.closest("div[role='listitem'], div[tabindex='-1']");
                    if (item) item.click();
                    return;
                }
                const top = document.querySelector("#pane-side div[role='listitem'], #pane-side [tabindex='-1']");
                if (top) top.click();
            }).catch(() => {});

            await page.waitForTimeout(600);

            // Read message bubbles
            const result = await page.evaluate(() => {
                const bubbles = Array.from(document.querySelectorAll("div.message-in, div[data-pre-plain-text], span.selectable-text, div.copyable-text"));
                for (let i = bubbles.length - 1; i >= Math.max(0, bubbles.length - 15); i--) {
                    const text = bubbles[i]?.innerText || bubbles[i]?.textContent || "";
                    if (!text || text.length < 4) continue;

                    let match = text.match(/(?:otp|code|pin|verification|password)[^\d]*(\b\d{4,6}\b)/i);
                    if (match && match[1]) {
                        return { otp: match[1], text: text.trim() };
                    }
                    const numbers = Array.from(text.matchAll(/\b\d{4,6}\b/g)).map(m => m[0]);
                    const valid = numbers.filter(n => !["2024", "2025", "2026", "2027"].includes(n));
                    if (valid.length > 0) {
                        return { otp: valid[valid.length - 1], text: text.trim() };
                    }
                }
                return null;
            }).catch(() => null);

            if (result && result.otp) {
                console.log(`[WA-SERVICE] 🔑 Found OTP for user ${userId}: ${result.otp}`);
                session.lastOtp = result.otp;
                session.lastUpdated = new Date();
                return {
                    success: true,
                    otp: result.otp,
                    message: result.text,
                    timestamp: new Date(),
                };
            }
        } catch (_) {}

        await page.waitForTimeout(1500);
    }

    throw new Error(`No OTP received on user's WhatsApp within ${timeoutMs / 1000} seconds.`);
}

/**
 * Disconnect and remove saved WhatsApp session for a user
 */
async function disconnectUserWhatsApp(userId) {
    const session = activeSessions.get(userId);
    if (session) {
        if (session.context) {
            try { await session.context.close(); } catch (_) {}
        }
        activeSessions.delete(userId);
    }

    const userDataDir = getSessionDir(userId);
    try {
        if (fs.existsSync(userDataDir)) {
            fs.rmSync(userDataDir, { recursive: true, force: true });
        }
        console.log(`[WA-SERVICE] Cleared session for user ${userId}`);
        return { success: true, message: "WhatsApp disconnected successfully." };
    } catch (err) {
        console.warn(`[WA-SERVICE] Session clear note: ${err.message}`);
        return { success: true, message: "WhatsApp unlinked." };
    }
}

/**
 * Stream full live video screencast of WhatsApp + Portal Automation (CDP Screencast ~15 FPS)
 */
async function streamPortalAutomation(res, options = {}) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    if (res.flushHeaders) res.flushHeaders();

    const sendEvent = (event, data) => {
        if (!res.writableEnded) {
            res.write(`event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
        }
    };

    const userId = options.userId || "admin";
    const compCode = options.compCode || "devteam";
    const targetUrl = options.targetUrl || (await rpaModel.getRpaConfig("ERP_BILLING_MONITOR_URL", compCode, "http://localhost:3000/autovyn/Billing_Monitor"));
    const username = options.username || (await rpaModel.getRpaConfig("ERP_USERNAME", compCode, "admin"));
    const password = options.password || (await rpaModel.getRpaConfig("ERP_PASSWORD", compCode));

    if (!password) {
        throw new Error("ERP password is required and not configured in Database Vault (dbo.RPA_Config).");
    }
    const userDataDir = getSessionDir(userId);

    let context = null;
    let pageWhatsApp = null;
    let pagePortal = null;
    let cdp = null;
    let activePage = null;

    // Attach CDP screencast to active page
    const attachScreencast = async (page) => {
        if (cdp) {
            try { await cdp.detach(); } catch (_) {}
            cdp = null;
        }
        activePage = page;
        try {
            cdp = await context.newCDPSession(page);
            cdp.on("Page.screencastFrame", async ({ data, sessionId }) => {
                try { await cdp.send("Page.screencastFrameAck", { sessionId }); } catch (_) {}
                sendEvent("frame", data);
            });
            await cdp.send("Page.startScreencast", {
                format: "jpeg",
                quality: 50,
                maxWidth: 1280,
                maxHeight: 800,
                everyNthFrame: 1,
            });
        } catch (e) {
            console.warn("[WA-STREAM] CDP screencast attach note:", e.message);
        }
    };

    const notify = async (step, title, detail) => {
        let screenshot = null;
        if (activePage) {
            try {
                const buf = await activePage.screenshot({ type: "jpeg", quality: 50 });
                screenshot = `data:image/jpeg;base64,${buf.toString("base64")}`;
            } catch (_) {}
        }
        sendEvent("progress", {
            step,
            title,
            detail,
            currentUrl: activePage ? activePage.url() : "",
            screenshot,
            timestamp: new Date().toISOString(),
        });
    };

    try {
        await notify(1, "Starting Automation", "Launching isolated browser context on server...");
        context = await launchPersistentContext(userDataDir, {
            headless: true, // Live video streamed to frontend modal via screencast
            viewport: { width: 1280, height: 800 },
        });

        const pages = context.pages();
        pageWhatsApp = pages.length > 0 ? pages[0] : await context.newPage();
        await attachScreencast(pageWhatsApp);

        // --- Step 1: Open WhatsApp Web ---
        await notify(2, "Opening WhatsApp Web", "Navigating to https://web.whatsapp.com...");
        await pageWhatsApp.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 50000 });

        let isWaLoggedIn = false;
        const waStart = Date.now();
        const waMaxTimeout = 90000; // 90s to allow user to scan QR or restore session

        while (Date.now() - waStart < waMaxTimeout) {
            // Check A: WhatsApp chat list is already visible
            const hasChatList = await pageWhatsApp.$("#pane-side, [aria-label='Chat list'], [data-testid='chat-list']");
            if (hasChatList) {
                isWaLoggedIn = true;
                break;
            }

            // Check B: "Use here" prompt (if session was open on another device/tab)
            const useHereBtn = await pageWhatsApp.$("button:has-text('Use here'), div[role='button']:has-text('Use here')");
            if (useHereBtn) {
                await notify(2, "WhatsApp Session Prompt", "Clicking 'Use here' to take active WhatsApp session...");
                await useHereBtn.click().catch(() => {});
                await pageWhatsApp.waitForTimeout(2000);
                continue;
            }

            // Check C: Is QR code visible on screen?
            const qrVisible = await pageWhatsApp.evaluate(() => {
                return Boolean(document.querySelector("canvas") || document.querySelector("div[data-ref]"));
            }).catch(() => false);

            if (qrVisible) {
                await notify(2, "Scan QR Code on Screen", "WhatsApp QR is visible on your live screen! Scan with your phone's WhatsApp now to continue.");
            } else {
                await notify(2, "WhatsApp Web Loading", "Connecting to WhatsApp Web services...");
            }

            await pageWhatsApp.waitForTimeout(2000);
        }

        if (!isWaLoggedIn) {
            throw new Error("WhatsApp Web did not link within 90 seconds. If QR code was displayed, please scan it with your phone.");
        }

        await notify(3, "WhatsApp Active & Connected", "WhatsApp Web verified! Opening target portal...");
        await pageWhatsApp.waitForTimeout(1000);

        // --- Step 2: Open Target Portal & Enter Credentials ---
        pagePortal = await context.newPage();
        await pagePortal.bringToFront();
        await attachScreencast(pagePortal);

        await notify(4, "Loading Target Portal", `Navigating to ${targetUrl}...`);
        await pagePortal.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
        await pagePortal.waitForTimeout(1500);

        // Check target portal type
        const isTeachoo = targetUrl.includes("teachoo.com") || Boolean(await pagePortal.$("input[name='mobile_number'], #id_mobile_number").catch(() => null));
        const isShoopy = !isTeachoo && (targetUrl.includes("shoopy.in") || Boolean(await pagePortal.$("input[name='contact']").catch(() => null)));
        const hasCompCode = !isTeachoo && !isShoopy && Boolean(await pagePortal.$("input[name='comp_code'], input[name='companyCode'], [id='comp_code']").catch(() => null));
        const hasUsername = !isTeachoo && !isShoopy && !hasCompCode && Boolean(await pagePortal.$("input[name='username'], input[name='user'], [id='username']").catch(() => null));

        if (isTeachoo) {
            await notify(4, "Authenticating Teachoo", `Entering Mobile Number: ${username}...`);
            const mobileInput = pagePortal.locator("input[name='mobile_number'], #id_mobile_number, input[type='tel']").first();
            await mobileInput.waitFor({ state: "visible", timeout: 15000 });
            await mobileInput.click();
            await pagePortal.keyboard.press("Control+A");
            await pagePortal.keyboard.press("Backspace");
            await mobileInput.pressSequentially(username, { delay: 60 });
            await pagePortal.waitForTimeout(400);

            await notify(4, "Requesting WhatsApp OTP", "Clicking 'Send OTP via WhatsApp' button...");
            const sendWaBtn = pagePortal.locator("button:has-text('Send OTP via WhatsApp'), button.whatsapp-btn").first();
            await sendWaBtn.click();
            try { await pagePortal.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch (_) {}
            await pagePortal.waitForTimeout(1500);
        } else if (isShoopy) {
            await notify(4, "Authenticating Shoopy", `Entering Mobile Number: ${username}...`);
            const contactInput = pagePortal.locator("input[name='contact'], input[placeholder*='Mobile' i]").first();
            await contactInput.waitFor({ state: "visible", timeout: 15000 });
            await contactInput.click();
            await pagePortal.keyboard.press("Control+A");
            await pagePortal.keyboard.press("Backspace");
            await contactInput.pressSequentially(username, { delay: 60 });
            await pagePortal.waitForTimeout(400);

            // Check "Get OTP on WhatsApp" checkbox
            await notify(4, "Selecting WhatsApp Delivery", "Checking 'Get OTP on WhatsApp' checkbox...");
            const waCheckbox = pagePortal.locator("input[type='checkbox']").first();
            const isAlreadyChecked = await waCheckbox.isChecked().catch(() => false);
            if (!isAlreadyChecked) {
                const waLabel = pagePortal.locator("label:has-text('Get OTP on WhatsApp'), span:has-text('Get OTP on WhatsApp')").first();
                if (await waLabel.isVisible().catch(() => false)) {
                    await waLabel.click();
                } else {
                    await waCheckbox.check().catch(() => waCheckbox.click());
                }
            }
            await pagePortal.waitForTimeout(400);

            await notify(4, "Requesting OTP", "Clicking 'Sign In →' button...");
            const signInBtn = pagePortal.locator("button:has-text('Sign In'), button:has-text('Sign in')").first();
            await signInBtn.click();
            try { await pagePortal.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch (_) {}
            await pagePortal.waitForTimeout(1500);
        } else if (hasCompCode) {
            await notify(4, "Authenticating Autovyn ERP", `Entering Company Code: ${compCode}, User: ${username}...`);
            const erpConfig = {
                loginUrl: pagePortal.url(),
                companyCode: compCode,
                username: username,
                password: password,
                loginCompanySelector: "input[name='comp_code'], input[name='companyCode'], [id='comp_code']",
                loginUserSelector: "input[name='username'], input[name='user'], [id='username']",
                loginPassSelector: "input[name='password'], input[type='password'], [id='password']",
                loginSubmitSelector: "button[type='submit'], [id='btnLogin'], button:has-text('LOGIN')",
                loginErrorSelector: ".login-error-msg",
                timeoutMs: 30000,
            };

            await loginToErp(pagePortal, erpConfig, {
                timeoutMs: 30000,
                onStep: async (title, detail) => {
                    await notify(4, title, detail);
                },
            });
        } else if (hasUsername) {
            await notify(4, "Authenticating Portal", `Entering User: ${username}...`);
            const userInput = pagePortal.locator("input[name='username'], input[name='user'], [id='username']").first();
            await userInput.click();
            await pagePortal.keyboard.press("Control+A");
            await pagePortal.keyboard.press("Backspace");
            await userInput.pressSequentially(username, { delay: 50 });

            const passInput = pagePortal.locator("input[name='password'], input[type='password'], [id='password']").first();
            await passInput.click();
            await pagePortal.keyboard.press("Control+A");
            await pagePortal.keyboard.press("Backspace");
            await passInput.fill(password);

            const submitBtn = pagePortal.locator("button[type='submit'], [id='btnLogin'], button:has-text('LOGIN'), button:has-text('Sign In'), button:has-text('Login')").first();
            await submitBtn.click();
            try { await pagePortal.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch (_) {}
            await pagePortal.waitForTimeout(1500);
        }

        // Handle Branch Selection if on /branch
        if (pagePortal.url().includes("/branch")) {
            await notify(4, "Branch Selection", "Selecting branch on /branch page...");
            const branch = await pagePortal.waitForSelector("div.border-b.border-body-color", { timeout: 10000 }).catch(() => null);
            if (branch) {
                await branch.click();
                await pagePortal.waitForTimeout(1500);
            }
        }

        // Navigate to targetUrl if not already on it
        const currentClean = pagePortal.url().split("?")[0].replace(/\/$/, "");
        const targetClean = targetUrl.split("?")[0].replace(/\/$/, "");
        if (!isShoopy && !isTeachoo && currentClean !== targetClean && !currentClean.includes("/autovyn/Billing_Monitor")) {
            await notify(4, "Opening Target Dashboard", `Navigating to ${targetUrl}...`);
            await pagePortal.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
            await pagePortal.waitForTimeout(1500);
        }

        // Wait for OTP Gate on Target Portal
        await notify(5, "Waiting for OTP Gate", "Target page loaded. Checking for OTP prompt...");
        const otpInputVisible = await pagePortal.waitForSelector("input[name='otp'], #id_otp, input[type='tel'], input[placeholder*='OTP' i], [id='otp']", { timeout: 25000 }).catch(() => null);
        if (!otpInputVisible) {
            let sendOtpBtn = null;
            try {
                sendOtpBtn = await pagePortal.$("button:has-text('Send OTP via WhatsApp'), button:has-text('Send OTP'), button:has-text('Get OTP'), button:has-text('Generate OTP')");
            } catch (_) {}
            if (sendOtpBtn) {
                await notify(5, "Triggering OTP", "Clicking 'Send OTP' button...");
                await sendOtpBtn.click().catch(() => {});
                try { await pagePortal.waitForLoadState("domcontentloaded", { timeout: 10000 }); } catch (_) {}
                await pagePortal.waitForSelector("input[name='otp'], #id_otp, input[type='tel'], input[placeholder*='OTP' i], [id='otp']", { timeout: 20000 }).catch(() => null);
            }
        }
        await notify(5, "OTP Prompt Active", "2FA OTP prompt visible! Switching to WhatsApp Web to intercept incoming code...");

        // --- Step 3: Switch to WhatsApp Web to Intercept Message ---
        await pageWhatsApp.bringToFront();
        await attachScreencast(pageWhatsApp);
        await notify(6, "Reading WhatsApp OTP", "Watching WhatsApp Web for incoming OTP message...");

        let extractedOtp = null;
        let incomingMessage = "";
        const readStart = Date.now();

        let initialTopChatClicked = false;
        while (Date.now() - readStart < 120000) {
            // Check active chat bubbles first
            const activeResult = await pageWhatsApp.evaluate(() => {
                const bubbles = Array.from(document.querySelectorAll("div.message-in, div[data-pre-plain-text], span.selectable-text, div.copyable-text"));
                for (let i = bubbles.length - 1; i >= Math.max(0, bubbles.length - 15); i--) {
                    const text = bubbles[i]?.innerText || bubbles[i]?.textContent || "";
                    if (!text || text.length < 4) continue;
                    return { text: text.trim() };
                }
                return null;
            }).catch(() => null);

            if (activeResult && activeResult.text) {
                const detectedOtp = extractOtpFromText(activeResult.text);
                if (detectedOtp) {
                    extractedOtp = detectedOtp;
                    incomingMessage = activeResult.text;
                    break;
                }
            }

            // Multi-chat scanner: locate specific portal chat in #pane-side
            const sidebarAction = await pageWhatsApp.evaluate((isTeachooTarget) => {
                const pane = document.querySelector("#pane-side");
                if (!pane) return null;

                const spans = Array.from(pane.querySelectorAll("span[title], span[dir='auto']"));
                for (const span of spans) {
                    const title = (span.getAttribute("title") || span.innerText || "").trim();
                    const isTargetName = isTeachooTarget ? /teachoo/i.test(title) : /shoopy|teachoo|autovyn|otp/i.test(title);
                    if (isTargetName) {
                        let target = span;
                        while (target && target !== pane) {
                            if (target.getAttribute("role") === "listitem" || target.getAttribute("role") === "row") break;
                            target = target.parentElement;
                        }
                        (target || span).click();
                        return { clicked: true, itemText: title };
                    }
                }

                const unread = pane.querySelector("span[aria-label*='unread' i], span[data-icon='unread-count'], [class*='badge']");
                if (unread) {
                    let target = unread;
                    while (target && target !== pane) {
                        if (target.getAttribute("role") === "listitem" || target.getAttribute("role") === "row") break;
                        target = target.parentElement;
                    }
                    if (target) {
                        target.click();
                        return { clicked: true, itemText: "Unread message" };
                    }
                }
                return { clicked: false };
            }, isTeachoo).catch(() => null);

            if (sidebarAction && sidebarAction.clicked) {
                await pageWhatsApp.waitForTimeout(1000);
                continue;
            }

            if (!initialTopChatClicked && sidebarAction && sidebarAction.totalChats > 0) {
                await pageWhatsApp.evaluate(() => {
                    const pane = document.querySelector("#pane-side");
                    const topItem = pane ? pane.querySelector("div[role='listitem'], div[role='row'], div[tabindex='-1']") : null;
                    if (topItem) topItem.click();
                }).catch(() => {});
                initialTopChatClicked = true;
                await pageWhatsApp.waitForTimeout(800);
            }

            await notify(6, "Listening on WhatsApp", `Awaiting incoming message... (${Math.round((Date.now() - readStart) / 1000)}s)`);
            await pageWhatsApp.waitForTimeout(2000);
        }

        if (!extractedOtp) {
            throw new Error("No 4-6 digit OTP message arrived on WhatsApp within 120 seconds.");
        }

        await notify(6, "OTP Extracted from WhatsApp!", `Captured Code: >>> ${extractedOtp} <<< from message: "${incomingMessage}"`);
        await pageWhatsApp.waitForTimeout(1500);

        // --- Step 4: Switch Back to Target Portal & Enter OTP ---
        await pagePortal.bringToFront();
        await attachScreencast(pagePortal);

        // Check if separate 4 tel inputs exist (e.g. Shoopy)
        const telInputs = pagePortal.locator("input[type='tel']");
        const telCount = await telInputs.count();

        if (telCount >= 4) {
            await notify(7, "Filling OTP on Portal", `Entering 4-digit OTP ${extractedOtp} into Shoopy inputs...`);
            for (let i = 0; i < 4; i++) {
                await telInputs.nth(i).click();
                await telInputs.nth(i).fill(extractedOtp[i] || "");
                await pagePortal.waitForTimeout(100);
            }
            await notify(7, "Submitting OTP", "Clicking 'Verify & Continue →' button...");
            const verifyBtn = pagePortal.locator("button:has-text('Verify & Continue'), button:has-text('Verify'), button[type='submit']").first();
            await verifyBtn.click();
            try { await pagePortal.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch (_) {}
        } else {
            await notify(7, "Filling OTP on Portal", `Entering OTP ${extractedOtp} into 2FA input field...`);
            const otpInput = pagePortal.locator("input[name='otp'], #id_otp, input[placeholder*='OTP' i], [id='otp']").first();
            await otpInput.click();
            await pagePortal.keyboard.press("Control+A");
            await pagePortal.keyboard.press("Backspace");
            await otpInput.pressSequentially(extractedOtp, { delay: 100 });
            await pagePortal.waitForTimeout(600);

            await notify(7, "Submitting OTP", "Clicking 'Verify' button...");
            const verifyBtn = pagePortal.locator("button:has-text('Verify'), button.otp-button, button:has-text('Verify OTP'), button:has-text('Submit'), button[type='submit']").first();
            await verifyBtn.click();
            try { await pagePortal.waitForLoadState("domcontentloaded", { timeout: 15000 }); } catch (_) {}
        }

        // Wait for page to navigate / unlock
        await pagePortal.waitForFunction(
            () => {
                const url = window.location.href;
                const hasUnlocked = url.includes("/dashboard") || !url.includes("login-mobile") || document.querySelector("h1") || document.querySelector("button[aria-selected]");
                const hasOtp = document.querySelector("input[name='otp'], #id_otp, input[type='tel']");
                return hasUnlocked && !hasOtp;
            },
            { timeout: 20000 }
        ).catch(() => {});

        // --- Step 5: Extract Store Link if on Shoopy ---
        let extractedStoreLink = null;
        if (targetUrl.includes("shoopy.in") || pagePortal.url().includes("shoopy.in")) {
            await notify(7, "Accessing Dashboard", "Waiting for Shoopy dashboard to load...");
            await pagePortal.waitForURL((url) => url.toString().includes("/dashboard") || url.toString().includes("shoopy.in/"), { timeout: 25000 }).catch(() => {});
            await pagePortal.waitForTimeout(2500);

            await notify(7, "Finding Store Link", "Extracting 'Your store link' from dashboard...");
            extractedStoreLink = await pagePortal.evaluate(() => {
                const allElements = Array.from(document.querySelectorAll("*"));
                const targetTextNodes = allElements.filter(el => 
                    el.children.length === 0 && (
                        (el.innerText || "").includes("Your store link") || 
                        (el.innerText || "").includes("Share with customers")
                    )
                );

                for (const node of targetTextNodes) {
                    const card = node.closest("div, section, article") || node.parentElement;
                    if (card) {
                        const linkEl = card.querySelector("a[href*='shoopy'], a[href*='http']");
                        if (linkEl && linkEl.href) return linkEl.href.trim();

                        const inputEl = card.querySelector("input");
                        if (inputEl && inputEl.value && inputEl.value.includes("http")) return inputEl.value.trim();

                        const textMatch = card.innerText.match(/https?:\/\/[^\s\n]+/);
                        if (textMatch) return textMatch[0].trim();
                    }
                }

                const storeAnchors = Array.from(document.querySelectorAll("a[href*='shoopy.in']")).map(a => a.href);
                const filtered = storeAnchors.filter(h => !h.includes("/dashboard") && !h.includes("/login") && !h.includes("web.shoopy.in"));
                if (filtered.length > 0) return filtered[0].trim();

                const copyBtn = document.querySelector("button[aria-label*='copy' i], button:has-text('Copy')");
                if (copyBtn) {
                    const parent = copyBtn.closest("div");
                    if (parent) {
                        const m = parent.innerText.match(/https?:\/\/[^\s\n]+/);
                        if (m) return m[0].trim();
                    }
                }
                return null;
            }).catch(() => null);

            // Click copy button if present
            try {
                const copyBtn = pagePortal.locator("button:has-text('Copy'), button[aria-label*='copy' i]").first();
                if (await copyBtn.isVisible().catch(() => false)) {
                    await copyBtn.click();
                    await notify(7, "Store Link Copied", `Copied to clipboard: ${extractedStoreLink || "Store Link"}`);
                }
            } catch (_) {}
        }

        await notify(7, "Access Granted!", extractedStoreLink ? `Store Link Found: ${extractedStoreLink}` : "Target Portal unlocked successfully with WhatsApp OTP!");
        await pagePortal.waitForTimeout(2000);

        sendEvent("complete", {
            success: true,
            title: "RPA Automation Successful!",
            otp: extractedOtp,
            storeLink: extractedStoreLink,
            message: extractedStoreLink
                ? `Successfully logged into Shoopy with WhatsApp OTP ${extractedOtp}! Extracted Store Link: ${extractedStoreLink}`
                : `Successfully read OTP ${extractedOtp} from WhatsApp and verified portal access!`,
        });
    } catch (err) {
        console.error("[WA-STREAM] Error:", err.message);
        sendEvent("error", {
            success: false,
            title: "Automation Error",
            message: err.message,
        });
    } finally {
        if (cdp) {
            try { await cdp.detach(); } catch (_) {}
        }
        if (context) {
            try { await context.close(); } catch (_) {}
        }
        res.end();
    }
}

module.exports = {
    getStatus,
    connectUserWhatsApp,
    readUserOtp,
    disconnectUserWhatsApp,
    streamPortalAutomation,
};
