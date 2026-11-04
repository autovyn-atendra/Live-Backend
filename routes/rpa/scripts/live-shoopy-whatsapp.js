const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../../.env") });
const fs = require("fs");
const { chromium } = require("playwright");
const rpaModel = require("../rpa.model");

// Configuration
const SESSION_DIR = process.env.WHATSAPP_SESSION_DIR || path.resolve("D:/ERP/whatsapp_sessions/user_admin");
const SHOOPY_LOGIN_URL = "https://web.shoopy.in/login";
let MOBILE_NUMBER = process.argv[2] || process.env.SHOOPY_MOBILE || null;

if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
}

/**
 * Clean up stale Windows Chrome lock files and zombie processes
 */
function cleanupStaleLocks(dir) {
    if (!dir || !fs.existsSync(dir)) return;
    for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"]) {
        const full = path.join(dir, lock);
        try { if (fs.existsSync(full)) fs.unlinkSync(full); } catch (_) {}
    }

    try {
        const { execSync } = require("child_process");
        const cleanPath = dir.replace(/\\/g, "\\\\");
        const cmd = `powershell -NoProfile -Command "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.Name -match 'chrome|chromium|msedge') -and ($_.CommandLine -match '${cleanPath.replace(/'/g, "''")}') } | Stop-Process -Force -ErrorAction SilentlyContinue"`;
        execSync(cmd, { stdio: "ignore", timeout: 4000 });
    } catch (_) {}
}

/**
 * Extract 4-digit OTP using bidirectional pattern matching
 */
function extractOtpFromText(text) {
    if (!text || typeof text !== "string") return null;
    const clean = text.replace(/[\r\n]+/g, " ");

    const patternA = /(?:otp|code|pin|verification|shoopy)[^\d]{1,30}(\b\d{4}\b)/i;
    const matchA = clean.match(patternA);
    if (matchA && matchA[1]) return matchA[1];

    const patternB = /(\b\d{4}\b)[^\d]{1,30}(?:otp|code|pin|verification|shoopy|is your|valid for)/i;
    const matchB = clean.match(patternB);
    if (matchB && matchB[1]) return matchB[1];

    const noTime = clean.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "").replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, "");
    const allMatches = Array.from(noTime.matchAll(/\b\d{4}\b/g)).map(m => m[0]);
    const valid = allMatches.filter(n => !["2023", "2024", "2025", "2026", "2027", "2028"].includes(n));
    if (valid.length > 0) {
        return valid[valid.length - 1];
    }
    return null;
}

/**
 * Launch visible persistent browser for user
 */
async function launchBrowser(userDataDir) {
    cleanupStaleLocks(userDataDir);

    const baseArgs = [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--start-maximized",
    ];

    const launchOpts = {
        headless: false, // Visible browser so user can see every step live!
        viewport: null,
        slowMo: 60,
        ignoreDefaultArgs: ["--enable-automation"],
        permissions: ["notifications", "clipboard-read", "clipboard-write"],
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
        args: baseArgs,
    };

    try {
        console.log("[LAUNCHER] Launching Playwright Chromium...");
        return await chromium.launchPersistentContext(userDataDir, launchOpts);
    } catch (e1) {
        console.warn(`[LAUNCHER] Chromium failed (${e1.message.split("\n")[0]}). Retrying after lock clean...`);
        cleanupStaleLocks(userDataDir);
        await new Promise(r => setTimeout(r, 1000));
        try {
            return await chromium.launchPersistentContext(userDataDir, { ...launchOpts, channel: "chrome" });
        } catch (e2) {
            console.warn(`[LAUNCHER] Chrome failed (${e2.message.split("\n")[0]}). Trying Microsoft Edge...`);
            return await chromium.launchPersistentContext(userDataDir, { ...launchOpts, channel: "msedge" });
        }
    }
}

/**
 * Wait for incoming 4-digit OTP in WhatsApp Web
 */
async function waitForWhatsAppOtp(pageWhatsApp, timeoutMs = 90000) {
    console.log("[WHATSAPP] ⏳ Watching WhatsApp Web for incoming Shoopy OTP message...");
    const startTime = Date.now();
    let initialTopChatClicked = false;

    while (Date.now() - startTime < timeoutMs) {
        if (pageWhatsApp.isClosed()) {
            throw new Error("WhatsApp browser window was closed.");
        }

        try {
            // Read active open chat messages first
            const result = await pageWhatsApp.evaluate(() => {
                const bubbles = Array.from(document.querySelectorAll("div.message-in, div[data-pre-plain-text], span.selectable-text, div.copyable-text"));
                for (let i = bubbles.length - 1; i >= Math.max(0, bubbles.length - 15); i--) {
                    const text = bubbles[i]?.innerText || bubbles[i]?.textContent || "";
                    if (!text || text.length < 4) continue;
                    return { text: text.trim() };
                }
                return null;
            }).catch(() => null);

            if (result && result.text) {
                const otp = extractOtpFromText(result.text);
                if (otp) {
                    console.log(`[WHATSAPP] 📩 Incoming Message Received: "${result.text.replace(/\n/g, " ")}"`);
                    console.log(`[WHATSAPP] 🔑 Extracted Shoopy OTP: >>> ${otp} <<<`);
                    return otp;
                }
            }

            // Click unread chat or Shoopy chat in sidebar
            const clickedChat = await pageWhatsApp.evaluate(() => {
                const pane = document.querySelector("#pane-side");
                if (!pane) return false;
                const unread = pane.querySelector("span[aria-label*='unread'], span[data-icon='unread-count'], [class*='badge'], [aria-label*='unread message']");
                if (unread) {
                    const item = unread.closest("div[role='listitem'], div[role='row'], div[tabindex='-1']");
                    if (item) { item.click(); return true; }
                }
                const shoopyItem = Array.from(pane.querySelectorAll("div[role='listitem'], div[role='row'], div[tabindex='-1']"))
                    .find(el => /shoopy|otp|code/i.test(el.innerText || ""));
                if (shoopyItem) { shoopyItem.click(); return true; }
                return false;
            }).catch(() => false);

            if (clickedChat) {
                await pageWhatsApp.waitForTimeout(800);
                continue;
            }

            if (!initialTopChatClicked) {
                await pageWhatsApp.evaluate(() => {
                    const top = document.querySelector("#pane-side div[role='listitem'], #pane-side div[role='row'], #pane-side [tabindex='-1']");
                    if (top) top.click();
                }).catch(() => {});
                initialTopChatClicked = true;
                await pageWhatsApp.waitForTimeout(800);
            }

        } catch (_) {}

        await pageWhatsApp.waitForTimeout(2000);
    }

    throw new Error(`[WHATSAPP] Timeout: No 4-digit OTP message detected in WhatsApp Web within ${timeoutMs / 1000} seconds.`);
}

/**
 * Main Runner
 */
async function main() {
    if (!MOBILE_NUMBER) {
        MOBILE_NUMBER = await rpaModel.getRpaConfig("SHOOPY_MOBILE", "devteam");
    }
    if (!MOBILE_NUMBER) {
        console.error("❌ CRITICAL: Mobile number is required. Pass as argument, configure SHOOPY_MOBILE in .env, or in Database Vault (dbo.RPA_Config).");
        process.exit(1);
    }

    console.log("======================================================================");
    console.log("   🛍️  LIVE SHOOPY LOGIN & STORE LINK RPA AUTOMATION");
    console.log("======================================================================");
    console.log(`- Mobile Number:       ${MOBILE_NUMBER}`);
    console.log(`- Shoopy Login URL:    ${SHOOPY_LOGIN_URL}`);
    console.log(`- WhatsApp Session:    ${SESSION_DIR}`);
    console.log("----------------------------------------------------------------------\n");

    const context = await launchBrowser(SESSION_DIR);

    try {
        // Tab 1: WhatsApp Web
        const pages = context.pages();
        const pageWhatsApp = pages.length > 0 ? pages[0] : await context.newPage();
        console.log("[STEP 1] Opening WhatsApp Web...");
        await pageWhatsApp.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 50000 });

        let isWaConnected = false;
        const waStart = Date.now();
        while (Date.now() - waStart < 90000) {
            const hasChatList = await pageWhatsApp.$("#pane-side, [aria-label='Chat list']");
            if (hasChatList) {
                isWaConnected = true;
                break;
            }

            const useHere = await pageWhatsApp.$("button:has-text('Use here'), div[role='button']:has-text('Use here')");
            if (useHere) {
                console.log("[WHATSAPP] Clicking 'Use here' to claim session...");
                await useHere.click().catch(() => {});
                await pageWhatsApp.waitForTimeout(2000);
                continue;
            }

            const hasQr = await pageWhatsApp.evaluate(() => Boolean(document.querySelector("canvas") || document.querySelector("div[data-ref]"))).catch(() => false);
            if (hasQr) {
                console.log("[WHATSAPP] 📱 Please SCAN THE QR CODE on screen with your phone's WhatsApp...");
            }
            await pageWhatsApp.waitForTimeout(2000);
        }

        if (!isWaConnected) {
            throw new Error("WhatsApp Web did not link within 90 seconds.");
        }
        console.log("[WHATSAPP] ✅ WhatsApp Web session verified and active!");

        // Tab 2: Shoopy Login
        console.log("\n[STEP 2] Opening Shoopy Login Page: " + SHOOPY_LOGIN_URL);
        const pageShoopy = await context.newPage();
        await pageShoopy.bringToFront();
        await pageShoopy.goto(SHOOPY_LOGIN_URL, { waitUntil: "networkidle", timeout: 45000 });
        await pageShoopy.waitForTimeout(1000);

        // Fill Mobile Number
        console.log(`[SHOOPY] Entering Mobile Number: ${MOBILE_NUMBER}...`);
        const contactInput = pageShoopy.locator("input[name='contact'], input[placeholder*='Mobile' i]").first();
        await contactInput.waitFor({ state: "visible", timeout: 15000 });
        await contactInput.click();
        await pageShoopy.keyboard.press("Control+A");
        await pageShoopy.keyboard.press("Backspace");
        await contactInput.pressSequentially(MOBILE_NUMBER, { delay: 60 });
        await pageShoopy.waitForTimeout(500);

        // Click "Get OTP on WhatsApp" checkbox
        console.log("[SHOOPY] Checking 'Get OTP on WhatsApp' checkbox...");
        const waCheckbox = pageShoopy.locator("input[type='checkbox']").first();
        const isAlreadyChecked = await waCheckbox.isChecked().catch(() => false);
        if (!isAlreadyChecked) {
            const waLabel = pageShoopy.locator("label:has-text('Get OTP on WhatsApp'), span:has-text('Get OTP on WhatsApp')").first();
            if (await waLabel.isVisible().catch(() => false)) {
                await waLabel.click();
            } else {
                await waCheckbox.check().catch(() => waCheckbox.click());
            }
            console.log("[SHOOPY] ✅ Checked 'Get OTP on WhatsApp'!");
        }
        await pageShoopy.waitForTimeout(400);

        // Click Sign In
        console.log("[SHOOPY] Clicking 'Sign In →' button...");
        const signInBtn = pageShoopy.locator("button:has-text('Sign In'), button:has-text('Sign in')").first();
        await signInBtn.click();

        // Wait for 4-digit OTP screen
        console.log("[SHOOPY] Waiting for OTP verification screen...");
        await pageShoopy.waitForSelector("input[type='tel']", { state: "visible", timeout: 20000 });
        console.log("[SHOOPY] 📲 OTP screen loaded! Swapping to WhatsApp Web to intercept incoming code...");

        // Tab 1: Intercept OTP
        await pageWhatsApp.bringToFront();
        const otp = await waitForWhatsAppOtp(pageWhatsApp, 60000);

        // Tab 2: Fill OTP on Shoopy
        console.log(`\n[STEP 3] Entering OTP ${otp} on Shoopy...`);
        await pageShoopy.bringToFront();
        await pageShoopy.waitForTimeout(500);

        const telInputs = pageShoopy.locator("input[type='tel']");
        const count = await telInputs.count();
        if (count >= 4) {
            for (let i = 0; i < 4; i++) {
                await telInputs.nth(i).click();
                await telInputs.nth(i).fill(otp[i]);
                await pageShoopy.waitForTimeout(100);
            }
        } else {
            const firstTel = telInputs.first();
            await firstTel.click();
            await firstTel.pressSequentially(otp, { delay: 100 });
        }

        console.log("[SHOOPY] Submitting OTP (clicking 'Verify & Continue →')...");
        const verifyBtn = pageShoopy.locator("button:has-text('Verify & Continue'), button:has-text('Verify')").first();
        await verifyBtn.click();

        // Wait for navigation to Dashboard
        console.log("\n[STEP 4] Awaiting Dashboard navigation...");
        await pageShoopy.waitForURL((url) => url.toString().includes("/dashboard") || url.toString().includes("shoopy.in/"), { timeout: 30000 });
        console.log(`[SHOOPY] Landed on: ${pageShoopy.url()}`);
        await pageShoopy.waitForTimeout(3000);

        // Step 5: Locate and copy "Your store link"
        console.log("\n[STEP 5] Locating 'Your store link' / 'Share with customers to get orders.'...");
        let storeLink = null;

        const findLink = async () => {
            return await pageShoopy.evaluate(() => {
                // Method A: Look near text "Your store link" or "Share with customers"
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
                        // Check link tags
                        const linkEl = card.querySelector("a[href*='shoopy'], a[href*='http']");
                        if (linkEl && linkEl.href) return linkEl.href.trim();

                        // Check input fields
                        const inputEl = card.querySelector("input");
                        if (inputEl && inputEl.value && inputEl.value.includes("http")) return inputEl.value.trim();

                        // Check any text inside card matching http URL
                        const textMatch = card.innerText.match(/https?:\/\/[^\s\n]+/);
                        if (textMatch) return textMatch[0].trim();
                    }
                }

                // Method B: Find any anchor tag containing custom domain or my.shoopy.in
                const storeAnchors = Array.from(document.querySelectorAll("a[href*='shoopy.in']")).map(a => a.href);
                const filtered = storeAnchors.filter(h => !h.includes("/dashboard") && !h.includes("/login") && !h.includes("web.shoopy.in"));
                if (filtered.length > 0) return filtered[0].trim();

                // Method C: Check button with copy icon
                const copyBtn = document.querySelector("button[aria-label*='copy' i], button:has-text('Copy')");
                if (copyBtn) {
                    const parent = copyBtn.closest("div");
                    if (parent) {
                        const m = parent.innerText.match(/https?:\/\/[^\s\n]+/);
                        if (m) return m[0].trim();
                    }
                }

                return null;
            });
        };

        // Try extracting link
        for (let attempt = 0; attempt < 5; attempt++) {
            storeLink = await findLink();
            if (storeLink) break;
            await pageShoopy.waitForTimeout(1500);
        }

        // Also try clicking the Copy button if present to ensure it's in user's system clipboard
        try {
            const copyBtn = pageShoopy.locator("button:has-text('Copy'), button[aria-label*='copy' i], [data-testid*='copy' i]").first();
            if (await copyBtn.isVisible().catch(() => false)) {
                await copyBtn.click();
                console.log("[SHOOPY] 📋 Clicked 'Copy' button on dashboard!");
            }
        } catch (_) {}

        console.log("\n======================================================================");
        console.log("   🎉 AUTOMATION COMPLETED SUCCESSFULLY!");
        console.log("======================================================================");
        if (storeLink) {
            console.log(`🔗 YOUR STORE LINK: ${storeLink}`);
        } else {
            console.log("ℹ️ Dashboard loaded! Store link card is visible on screen.");
        }
        console.log("======================================================================\n");
        console.log("[INFO] Browser window will remain open on your desktop.");
        console.log("[INFO] Press Ctrl+C in this terminal whenever you want to close it.\n");

        // Keep window open indefinitely
        await new Promise(() => {});

    } catch (err) {
        console.error("\n❌ [ERROR]:", err.message);
        console.log("[INFO] Leaving browser open for inspection. Press Ctrl+C to close.");
        await new Promise(() => {});
    }
}

main();
