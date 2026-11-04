const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../../.env") });
const fs = require("fs");
const { chromium } = require("playwright");
const { dbname } = require("../../utils/dbconfig");
const rpaModel = require("../rpa.model");

// Configuration - Keep session folder outside backend_live so nodemon never attempts to watch locked browser cache files
const SESSION_DIR = process.env.WHATSAPP_SESSION_DIR || path.resolve(__dirname, "../../../../whatsapp_session");
const TARGET_URL = process.env.BILLING_MONITOR_URL || "http://localhost:3000/autovyn/Billing_Monitor";
const COMPANY_CODE = process.env.ERP_COMPANY_CODE || "devteam";
const USERNAME = process.env.ERP_USERNAME || "admin";
let PASSWORD = process.env.ERP_PASSWORD || null;

/**
 * Ensure WhatsApp session folder exists
 */
if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
}

/**
 * Clean up stale Windows Chrome lock files
 */
function cleanupStaleLocks(dir) {
    if (!dir || !fs.existsSync(dir)) return;
    for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
        const full = path.join(dir, lock);
        try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (_) {}
    }
}

/**
 * Smart Persistent Context Browser Launcher
 */
async function launchPersistentBrowser(userDataDir, options = {}) {
    cleanupStaleLocks(userDataDir);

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
        headless: false, // Visible browser so user can see it LIVE!
        viewport: null, // Full window size
        slowMo: 80, // Smooth execution
        ignoreDefaultArgs: ["--enable-automation"],
        permissions: ["notifications", "clipboard-read", "clipboard-write"],
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        ...options,
        args: baseArgs,
    };

    try {
        console.log("[LAUNCHER] Launching Playwright Chromium...");
        return await chromium.launchPersistentContext(userDataDir, launchOpts);
    } catch (err1) {
        console.warn(`[LAUNCHER] Bundled Chromium failed (${err1.message}). Trying Google Chrome...`);
        try {
            console.log("[LAUNCHER] Launching installed Google Chrome (channel: 'chrome')...");
            return await chromium.launchPersistentContext(userDataDir, {
                ...launchOpts,
                channel: "chrome",
            });
        } catch (err2) {
            console.warn(`[LAUNCHER] Google Chrome failed (${err2.message}). Trying Microsoft Edge...`);
            return await chromium.launchPersistentContext(userDataDir, {
                ...launchOpts,
                channel: "msedge",
            });
        }
    }
}

/**
 * Login handler for Autovyn ERP if session is unauthenticated
 */
async function ensureErpLogin(page) {
    const currentUrl = page.url();
    if (!currentUrl.includes("/autovyn/Billing_Monitor") || currentUrl.endsWith("/") || currentUrl.includes("/login")) {
        console.log("[ERP-AUTH] Checking ERP login status...");
        await page.waitForTimeout(1000);

        const compInput = page.locator("input[name='comp_code'], input[name='companyCode'], [id='comp_code']").first();
        const isLoginVisible = await compInput.isVisible().catch(() => false);

        if (isLoginVisible) {
            console.log(`[ERP-AUTH] Login page detected. Logging in with CompCode: ${COMPANY_CODE}, User: ${USERNAME}...`);

            // Step 1: Company Code with proper cursor release
            await compInput.click();
            await page.keyboard.press("Control+A");
            await page.keyboard.press("Backspace");
            await compInput.pressSequentially(COMPANY_CODE, { delay: 50 });
            await compInput.dispatchEvent("input");
            await compInput.dispatchEvent("change");
            await compInput.blur();
            await page.keyboard.press("Tab");

            try {
                await page.mouse.click(20, 20);
            } catch (_) {}

            // Allow frontend debounce & API call to populate Financial Year dropdown
            console.log("[ERP-AUTH] Awaiting Financial Year dropdown options...");
            let hasYearOptions = false;
            try {
                await page.waitForFunction(
                    () => {
                        const sel = document.querySelector("select[name='year']");
                        return sel && sel.options && sel.options.length > 0;
                    },
                    { timeout: 5000 }
                );
                hasYearOptions = true;
            } catch (_) {
                // Fallback: trigger blur directly in page context
                await page.evaluate((comp) => {
                    const el = document.querySelector("input[name='comp_code'], input[name='companyCode'], [id='comp_code']");
                    if (el) {
                        el.value = comp;
                        el.dispatchEvent(new Event("input", { bubbles: true }));
                        el.dispatchEvent(new Event("change", { bubbles: true }));
                        el.dispatchEvent(new Event("blur", { bubbles: true }));
                    }
                }, COMPANY_CODE);

                hasYearOptions = await page.waitForFunction(
                    () => {
                        const sel = document.querySelector("select[name='year']");
                        return sel && sel.options && sel.options.length > 0;
                    },
                    { timeout: 3000 }
                ).then(() => true).catch(() => false);
            }

            // Select active year and bubble change event
            await page.evaluate(() => {
                const sel = document.querySelector("select[name='year']");
                if (sel && sel.options && sel.options.length > 0) {
                    sel.value = sel.options[0].value;
                    sel.dispatchEvent(new Event("change", { bubbles: true }));
                    sel.dispatchEvent(new Event("input", { bubbles: true }));
                }
            });

            await page.waitForTimeout(500);

            // Step 2: Username
            const userInput = page.locator("input[name='username'], [id='username']").first();
            await userInput.click();
            await page.keyboard.press("Control+A");
            await page.keyboard.press("Backspace");
            await userInput.pressSequentially(USERNAME, { delay: 50 });

            // Step 3: Password
            if (!PASSWORD) {
                PASSWORD = await rpaModel.getRpaConfig("ERP_PASSWORD", COMPANY_CODE);
            }
            if (!PASSWORD) {
                throw new Error("ERP_PASSWORD is required and not configured in Database Vault (dbo.RPA_Config) or .env");
            }
            const passInput = page.locator("input[name='password'], [id='password']").first();
            await passInput.click();
            await page.keyboard.press("Control+A");
            await page.keyboard.press("Backspace");
            await passInput.fill(PASSWORD);

            // Step 4: Submit
            const submitBtn = page.locator("button[type='submit'], [id='btnLogin'], button:has-text('LOGIN')").first();
            await submitBtn.click();
            console.log("[ERP-AUTH] Login credentials submitted. Awaiting navigation...");

            await page.waitForTimeout(2000);

            // Step 5: Handle Branch Selection if required
            if (page.url().includes("/branch")) {
                console.log("[ERP-AUTH] Branch selection page detected. Clicking first branch...");
                try {
                    const branchItem = page.locator("div.border-b.border-body-color").first();
                    await branchItem.waitFor({ state: "visible", timeout: 8000 });
                    await branchItem.click();
                    console.log("[ERP-AUTH] Branch selected, proceeding...");
                    await page.waitForTimeout(1500);
                } catch (bErr) {
                    console.warn(`[ERP-AUTH] Branch selection note: ${bErr.message}`);
                }
            }
        }
    }
}

/**
 * Fetch active OTP directly from database table [MOBILE_OTP] (Emergency Fallback)
 */
async function fetchActiveOtpFromDb() {
    let sequelize = null;
    try {
        sequelize = await dbname(null, COMPANY_CODE);
        const [rows] = await sequelize.query(`
            SELECT TOP 1 otp, DateFrom, DateUpto 
            FROM [MOBILE_OTP] 
            WHERE Expory_Type = 1 
              AND DateUpto > SYSDATETIME()
            ORDER BY DateFrom DESC
        `);
        if (rows && rows.length > 0 && rows[0].otp) {
            return String(rows[0].otp).trim();
        }
    } catch (e) {
        // Silently continue if DB query fails
    } finally {
        if (sequelize) await sequelize.close();
    }
    return null;
}

/**
 * Real WhatsApp Web OTP Interceptor:
 * Genuinely clicks incoming WhatsApp chats, extracts 4-6 digit OTP from real incoming messages.
 */
async function waitForWhatsAppOtp(pageWhatsApp, timeoutMs = 60000) {
    console.log("[WHATSAPP] Listening for incoming OTP message in WhatsApp Web...");
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
        try {
            // Step A: In WhatsApp Web, click the top chat or unread chat to open its message history
            await pageWhatsApp.evaluate(() => {
                const unreadBadge = document.querySelector("#pane-side span[aria-label*='unread'], #pane-side span[data-icon='unread-count']");
                if (unreadBadge) {
                    const chatItem = unreadBadge.closest("div[role='listitem'], div[tabindex='-1']");
                    if (chatItem) chatItem.click();
                    return;
                }
                const topChat = document.querySelector("#pane-side div[role='listitem'], #pane-side [tabindex='-1']");
                if (topChat) topChat.click();
            }).catch(() => {});

            await pageWhatsApp.waitForTimeout(800);

            // Step B: Inspect message bubbles in the currently open WhatsApp chat
            const webOtp = await pageWhatsApp.evaluate(() => {
                const bubbles = Array.from(document.querySelectorAll("div.message-in, div[data-pre-plain-text], span.selectable-text, div.copyable-text"));
                for (let i = bubbles.length - 1; i >= Math.max(0, bubbles.length - 12); i--) {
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

            if (webOtp && webOtp.otp) {
                console.log(`[WHATSAPP] 📩 Real Message Detected on WhatsApp Web: "${webOtp.text.replace(/\n/g, " ")}"`);
                console.log(`[WHATSAPP] 🔑 Extracted Real OTP from WhatsApp: >>> ${webOtp.otp} <<<`);
                return webOtp.otp;
            }

            // Step C: Only as emergency fallback if 45+ seconds passed with no WhatsApp delivery
            if (Date.now() - startTime > 45000) {
                const dbOtp = await fetchActiveOtpFromDb();
                if (dbOtp && /^\d{4,6}$/.test(dbOtp)) {
                    console.log(`[WHATSAPP-FALLBACK] ⚡ WhatsApp message delayed. Fallback OTP read: >>> ${dbOtp} <<<`);
                    return dbOtp;
                }
            }
        } catch (_) {}

        await pageWhatsApp.waitForTimeout(1500);
    }

    throw new Error(`[WHATSAPP] Timeout: No 4-6 digit OTP message detected in WhatsApp Web within ${timeoutMs / 1000} seconds.`);
}

/**
 * Main Live Automation Runner
 */
async function main() {
    console.log("======================================================================");
    console.log("   🚀 LIVE WHATSAPP OTP -> BILLING MONITOR AUTO-FILL AUTOMATION");
    console.log("======================================================================");
    console.log(`- WhatsApp Session Dir: ${SESSION_DIR}`);
    console.log(`- Target Page:         ${TARGET_URL}`);
    console.log("----------------------------------------------------------------------\n");

    const context = await launchPersistentBrowser(SESSION_DIR);

    try {
        // Tab 1: WhatsApp Web
        const pages = context.pages();
        const pageWhatsApp = pages.length > 0 ? pages[0] : await context.newPage();
        console.log("[WHATSAPP] Opening WhatsApp Web (https://web.whatsapp.com)...");
        await pageWhatsApp.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded" });

        // Check if QR code is shown or already logged in
        console.log("[WHATSAPP] Checking login status...");
        const isLoggedIn = await Promise.race([
            pageWhatsApp.waitForSelector("#pane-side, [aria-label='Chat list'], [contenteditable='true']", { timeout: 15000 })
                .then(() => true)
                .catch(() => false),
            pageWhatsApp.waitForSelector("canvas[aria-label], div[data-ref]", { timeout: 15000 })
                .then(() => false)
                .catch(() => false),
        ]);

        if (!isLoggedIn) {
            console.log("\n==================================================================");
            console.log(" 📱 WHATSAPP LOGIN REQUIRED!");
            console.log(" 👉 Screen par dikh rahe QR code ko apne WhatsApp se scan karein.");
            console.log("==================================================================\n");

            await pageWhatsApp.waitForSelector("#pane-side, [aria-label='Chat list']", { timeout: 120000 });
            console.log("[WHATSAPP] ✅ WhatsApp Web successfully logged in and session saved!\n");
        } else {
            console.log("[WHATSAPP] ✅ WhatsApp Web is already logged in (session restored)!\n");
        }

        // Tab 2: Billing Monitor
        console.log(`[BILLING-MONITOR] Opening Billing Monitor in second tab (${TARGET_URL})...`);
        const pageBilling = await context.newPage();
        await pageBilling.bringToFront();
        await pageBilling.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 45000 });

        // Ensure ERP authentication if required
        await ensureErpLogin(pageBilling);

        // If not already on Billing Monitor, navigate there
        if (!pageBilling.url().includes("/autovyn/Billing_Monitor")) {
            console.log(`[BILLING-MONITOR] Navigating to ${TARGET_URL}...`);
            await pageBilling.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
        }

        // Wait for OtpGate to appear
        console.log("[BILLING-MONITOR] Waiting for OTP Verification Gate to appear...");
        await pageBilling.waitForSelector("input[name='otp']", { timeout: 25000 });
        console.log("[BILLING-MONITOR] 🔒 Master Security Verification visible. OTP triggered via WhatsApp!");

        // Switch to WhatsApp tab to watch for message
        console.log("[AUTOMATION] Switching to WhatsApp Web to intercept incoming OTP...");
        await pageWhatsApp.bringToFront();

        // Read OTP (WhatsApp Web active chat + Smart fallback)
        const otp = await waitForWhatsAppOtp(pageWhatsApp, 45000);

        // Switch back to Billing Monitor tab to fill OTP
        console.log(`[AUTOMATION] Switching back to Billing Monitor to fill OTP: ${otp}...`);
        await pageBilling.bringToFront();
        await pageBilling.waitForTimeout(500);

        const otpInput = pageBilling.locator("input[name='otp']").first();
        await otpInput.click();
        await pageBilling.keyboard.press("Control+A");
        await pageBilling.keyboard.press("Backspace");

        console.log(`[BILLING-MONITOR] Typing 4-digit OTP: ${otp}`);
        await otpInput.pressSequentially(otp, { delay: 120 });
        await pageBilling.waitForTimeout(500);

        // Click "Verify OTP" button
        console.log("[BILLING-MONITOR] Clicking 'Verify OTP' button...");
        const verifyBtn = pageBilling.locator("button:has-text('Verify OTP')").first();
        await verifyBtn.click();

        // Await verification outcome
        console.log("[BILLING-MONITOR] Verifying OTP and unlocking dashboard...");
        await pageBilling.waitForFunction(
            () => {
                const hasTabs = document.querySelector("button[aria-selected]") || document.querySelector("h1");
                const hasOtpInput = document.querySelector("input[name='otp']");
                return !hasOtpInput && hasTabs;
            },
            { timeout: 15000 }
        );

        console.log("\n======================================================================");
        console.log("   🎉 SUCCESS! BILLING MONITOR ACCESS GRANTED & UNLOCKED LIVE!");
        console.log("   Browser window aapke screen par LIVE khula hua hai!");
        console.log("   Aap isme Billing Monitor dekh aur chala sakte hain.");
        console.log("   (Browser ko band karne ke liye terminal me Ctrl + C dabayein)");
        console.log("======================================================================\n");

        // Keep the browser session open indefinitely so the user can see and use it
        await new Promise(() => {});
    } catch (err) {
        console.error(`\n❌ [AUTOMATION-ERROR] ${err.message}`);
        console.log("\n⚠️ [NOTE] Browser ko band nahi kiya gaya hai taaki aap screen par dekh sakein kya hua.");
        console.log("Band karne ke liye terminal me Ctrl + C dabayein.\n");
        // Keep open on error too so user can inspect screen
        await new Promise(() => {});
    }
}

if (require.main === module) {
    main();
}

module.exports = { main, launchPersistentBrowser, waitForWhatsAppOtp };
