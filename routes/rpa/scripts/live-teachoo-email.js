/**
 * ==============================================================================
 * 📧 LIVE TEACHOO LOGIN VIA OUTLOOK / OFFICE 365 EMAIL OTP
 * ==============================================================================
 * Usage:
 *   node live-teachoo-email.js [email] [targetUrl]
 * Example:
 *   node live-teachoo-email.js info@autovyn.com
 * ==============================================================================
 */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../../.env") });
const fs = require("fs");
const { chromium } = require("playwright");
const graphService = require("../graph.service");
const rpaModel = require("../rpa.model");

let TARGET_EMAIL = process.argv[2] || process.env.MS_ORGANIZER_EMAIL || null;
const TARGET_URL = process.argv[3] || "https://www.teachoo.com/login-email/1/";
const OUTLOOK_URL = process.env.MS_OUTLOOK_URL || "https://outlook.office.com/mail/";
const SESSION_DIR = path.resolve("D:/ERP/outlook_sessions/user_admin");

console.log("======================================================================");
console.log("   📧 LIVE TEACHOO LOGIN VIA OUTLOOK / OFFICE 365 EMAIL OTP");
console.log("======================================================================");
console.log(`- Target Email:      ${TARGET_EMAIL}`);
console.log(`- Portal Login URL:  ${TARGET_URL}`);
console.log(`- Outlook URL:       ${OUTLOOK_URL}`);
console.log(`- Session Directory: ${SESSION_DIR}`);
console.log("----------------------------------------------------------------------\n");

function cleanupStaleLocks(userDataDir) {
    if (!fs.existsSync(userDataDir)) {
        fs.mkdirSync(userDataDir, { recursive: true });
        return;
    }
    const lockFiles = ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"];
    for (const lock of lockFiles) {
        const fullPath = path.join(userDataDir, lock);
        try {
            if (fs.existsSync(fullPath)) {
                fs.unlinkSync(fullPath);
                console.log(`[CLEANUP] Removed stale lock: ${fullPath}`);
            }
        } catch (_) {}
    }
}

function extractOtp(text) {
    if (!text) return null;
    const clean = text.replace(/[\r\n]+/g, " ");

    const patternA = /(?:otp|code|pin|verification|passcode|login code)[^\d]{1,30}(\b\d{4,6}\b)/i;
    const matchA = clean.match(patternA);
    if (matchA && matchA[1]) return matchA[1];

    const patternB = /(\b\d{4,6}\b)[^\d]{1,30}(?:otp|code|pin|verification|passcode|is your|valid for)/i;
    const matchB = clean.match(patternB);
    if (matchB && matchB[1]) return matchB[1];

    const noTime = clean.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "").replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "");
    const allMatches = Array.from(noTime.matchAll(/\b\d{4,6}\b/g)).map((m) => m[0]);
    const valid = allMatches.filter((n) => !["2023", "2024", "2025", "2026", "2027", "2028"].includes(n));
    return valid.length > 0 ? valid[0] : null;
}

(async () => {
    if (!TARGET_EMAIL) {
        TARGET_EMAIL = await rpaModel.getRpaConfig("MS_ORGANIZER_EMAIL", "devteam");
    }
    if (!TARGET_EMAIL) {
        console.error("❌ CRITICAL: Target email is required. Pass as argument, configure MS_ORGANIZER_EMAIL in .env, or in Database Vault (dbo.RPA_Config).");
        process.exit(1);
    }

    cleanupStaleLocks(SESSION_DIR);

    console.log("[LAUNCHER] Launching Playwright Chromium with persistent Outlook profile...");
    const context = await chromium.launchPersistentContext(SESSION_DIR, {
        headless: false,
        viewport: null,
        args: [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-blink-features=AutomationControlled",
            "--start-maximized",
        ],
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
    });

    const pages = context.pages();
    const outlookPage = pages.length > 0 ? pages[0] : await context.newPage();

    console.log(`[STEP 1] Opening Outlook Web (${OUTLOOK_URL})...`);
    await outlookPage.goto(OUTLOOK_URL, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    await outlookPage.waitForTimeout(2000);

    // Open Target Portal in Tab 2
    console.log(`[STEP 2] Opening Target Portal (${TARGET_URL})...`);
    const portalPage = await context.newPage();
    await portalPage.goto(TARGET_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    await portalPage.waitForTimeout(1500);

    // Enter Email
    console.log(`[PORTAL] Entering Target Email: ${TARGET_EMAIL}...`);
    const emailInput = await portalPage.waitForSelector("input#id_email, input[type='email'], input[name*='email' i]", { timeout: 15000 });
    await emailInput.fill(TARGET_EMAIL);
    await portalPage.waitForTimeout(500);

    // Click Send OTP
    console.log("[PORTAL] Clicking 'Send my login code' button...");
    const requestTime = Date.now();
    const submitBtn = await portalPage.$("button#submit-id-email, button:has-text('login code'), button[type='submit']");
    if (submitBtn) {
        await submitBtn.click();
    } else {
        await emailInput.press("Enter");
    }

    console.log("[PORTAL] OTP code requested! Waiting for verification code input...");
    await portalPage.waitForTimeout(2000);

    // Switch to Outlook to intercept OTP
    console.log("[OUTLOOK] ⏳ Monitoring Outlook inbox for incoming OTP email...");
    await outlookPage.bringToFront();

    let interceptedOtp = null;
    let sourceUsed = "";
    const maxWaitMs = 60000;
    const checkStart = Date.now();

    while (Date.now() - checkStart < maxWaitMs) {
        // Method 1: Check Microsoft Graph API
        try {
            const token = await graphService.getAccessToken().catch(() => null);
            if (token) {
                const sinceIso = new Date(requestTime - 30000).toISOString();
                const resp = await graphService.callGraphApi(`users/${encodeURIComponent(TARGET_EMAIL)}/messages`, {
                    params: {
                        $select: "id,subject,bodyPreview,receivedDateTime",
                        $top: 3,
                        $orderby: "receivedDateTime desc",
                        $filter: `receivedDateTime ge ${sinceIso}`,
                    },
                });
                const msgs = resp.value || [];
                for (const m of msgs) {
                    const otp = extractOtp(`${m.subject || ""} ${m.bodyPreview || ""}`);
                    if (otp) {
                        interceptedOtp = otp;
                        sourceUsed = "Microsoft Graph API";
                        break;
                    }
                }
            }
        } catch (_) {}

        if (interceptedOtp) break;

        // Method 2: Check Outlook Web DOM
        try {
            const rows = await outlookPage.$$("[role='option'], div[aria-label*='received' i], div[data-convid]");
            for (let i = 0; i < Math.min(rows.length, 5); i++) {
                const text = await rows[i].innerText().catch(() => "");
                const otp = extractOtp(text);
                if (otp) {
                    interceptedOtp = otp;
                    sourceUsed = "Outlook Web Inbox Row";
                    break;
                }

                if (/(?:teachoo|otp|login code|verification)/i.test(text)) {
                    await rows[i].click().catch(() => {});
                    await outlookPage.waitForTimeout(1000);
                    const pane = await outlookPage.$("[role='document'], [aria-label='Message body']");
                    if (pane) {
                        const body = await pane.innerText().catch(() => "");
                        const bodyOtp = extractOtp(body);
                        if (bodyOtp) {
                            interceptedOtp = bodyOtp;
                            sourceUsed = "Outlook Web Reading Pane";
                            break;
                        }
                    }
                }
            }
        } catch (_) {}

        if (interceptedOtp) break;

        await outlookPage.waitForTimeout(2000);
    }

    if (!interceptedOtp) {
        console.error(`\n❌ [ERROR]: No OTP received within 60s. Check if ${TARGET_EMAIL} received the email.`);
        console.log("[INFO] Leaving browser open for inspection. Press Ctrl+C to close.");
        return;
    }

    console.log(`\n🎉 [SUCCESS] Intercepted OTP: [ ${interceptedOtp} ] via ${sourceUsed}!`);

    // Switch back to Portal and enter OTP
    console.log(`[PORTAL] Auto-typing OTP [${interceptedOtp}] into verification input...`);
    await portalPage.bringToFront();

    const otpInput = await portalPage.waitForSelector(
        "input[name*='otp' i], input[id*='otp' i], input[placeholder*='otp' i], input[placeholder*='code' i], input[type='number'], input[maxlength='6']",
        { timeout: 15000 }
    );
    await otpInput.fill("");
    await otpInput.type(interceptedOtp, { delay: 100 });
    await portalPage.waitForTimeout(500);

    console.log("[PORTAL] Clicking Verify / Submit button...");
    const verifyBtn = await portalPage.$("button:has-text('Verify'), button:has-text('Submit'), button:has-text('Login'), button[type='submit']");
    if (verifyBtn) {
        await verifyBtn.click();
    } else {
        await otpInput.press("Enter");
    }

    await portalPage.waitForTimeout(5000);
    console.log(`\n✅ LOGIN COMPLETED! Current Portal URL: ${portalPage.url()}`);
    console.log("[INFO] Browser left open for your review. Press Ctrl+C when done.");
})();
