const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../../.env") });
const fs = require("fs");
const readline = require("readline");
const { execSync } = require("child_process");
const { chromium } = require("playwright");
const rpaModel = require("../rpa.model");

// Configuration
const SESSION_DIR = process.env.WHATSAPP_SESSION_DIR || path.resolve("D:/ERP/whatsapp_sessions/user_admin");
const TEACHOO_LOGIN_URL = "https://www.teachoo.com/login-mobile/1/";
let MOBILE_NUMBER = process.argv[2] || process.env.TEACHOO_MOBILE || null;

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
        const cleanPath = dir.replace(/\\/g, "\\\\");
        const cmd = `powershell -NoProfile -Command "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.Name -match 'chrome|chromium|msedge') -and ($_.CommandLine -match '${cleanPath.replace(/'/g, "''")}') } | Stop-Process -Force -ErrorAction SilentlyContinue"`;
        execSync(cmd, { stdio: "ignore", timeout: 4000 });
    } catch (_) {}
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
        headless: false,
        viewport: null,
        slowMo: 60,
        ignoreDefaultArgs: ["--enable-automation"],
        permissions: ["notifications", "clipboard-read", "clipboard-write"],
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
        args: baseArgs,
    };

    try {
        console.log("[LAUNCHER] Launching Playwright Chromium with persistent session...");
        return await chromium.launchPersistentContext(userDataDir, launchOpts);
    } catch (e1) {
        console.warn(`[LAUNCHER] Direct launch note (${e1.message.split("\n")[0]}). Retrying after lock clean...`);
        cleanupStaleLocks(userDataDir);
        await new Promise(r => setTimeout(r, 1000));
        try {
            return await chromium.launchPersistentContext(userDataDir, { ...launchOpts, channel: "chrome" });
        } catch (e2) {
            console.warn(`[LAUNCHER] System Chrome note (${e2.message.split("\n")[0]}). Trying Microsoft Edge...`);
            return await chromium.launchPersistentContext(userDataDir, { ...launchOpts, channel: "msedge" });
        }
    }
}

/**
 * Bidirectional OTP extraction
 */
function extractOtpFromText(text) {
    if (!text || typeof text !== "string") return null;
    const clean = text.replace(/[\r\n]+/g, " ");

    const patternA = /(?:otp|code|pin|verification|teachoo)[^\d]{1,30}(\b\d{4,6}\b)/i;
    const matchA = clean.match(patternA);
    if (matchA && matchA[1]) return matchA[1];

    const patternB = /(\b\d{4,6}\b)[^\d]{1,30}(?:otp|code|pin|verification|teachoo|is your|valid for)/i;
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
 * Terminal Prompt
 */
function promptUserForOtp(msg) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });
        rl.question(msg, (answer) => {
            rl.close();
            resolve(answer.trim());
        });
    });
}

/**
 * Specifically finds and clicks the 'Teachoo' chat in WhatsApp Web
 */
async function openTeachooChat(pageWhatsApp) {
    return await pageWhatsApp.evaluate(() => {
        const pane = document.querySelector("#pane-side");
        if (!pane) return false;

        const spans = Array.from(pane.querySelectorAll("span[title], span[dir='auto']"));
        for (const span of spans) {
            const title = (span.getAttribute("title") || span.innerText || "").trim();
            if (/teachoo/i.test(title)) {
                let target = span;
                while (target && target !== pane) {
                    if (target.getAttribute("role") === "listitem" || target.getAttribute("role") === "row") break;
                    target = target.parentElement;
                }
                (target || span).click();
                return { clicked: true, title };
            }
        }
        return false;
    }).catch(() => false);
}

/**
 * Read messages specifically from Teachoo chat and intercept OTP
 */
async function waitForTeachooOtp(context, pageWhatsApp, pageTeachoo, timeoutMs = 120000) {
    console.log("[WHATSAPP] ⏳ Watching Teachoo chat in WhatsApp Web for OTP message...");
    const startTime = Date.now();
    let teachooChatOpened = false;
    let promptTriggered = false;
    let promptResolvedOtp = null;

    while (Date.now() - startTime < timeoutMs) {
        let activePage = pageWhatsApp;
        if (activePage.isClosed()) {
            const pages = context.pages();
            const found = pages.find(p => !p.isClosed() && p.url().includes("web.whatsapp.com"));
            if (found) {
                activePage = found;
            } else {
                throw new Error("WhatsApp browser tab was closed by user.");
            }
        }

        try {
            // Step 1: Open Teachoo chat if not already opened
            if (!teachooChatOpened) {
                const openResult = await openTeachooChat(activePage);
                if (openResult && openResult.clicked) {
                    console.log(`[WHATSAPP] 💬 Successfully opened chat: '${openResult.title}'!`);
                    teachooChatOpened = true;
                    await activePage.waitForTimeout(1000);
                } else {
                    // Search box fallback
                    await activePage.evaluate(() => {
                        const searchBox = document.querySelector("#side div[contenteditable='true'], [aria-label*='Search' i]");
                        if (searchBox) {
                            searchBox.focus();
                            document.execCommand("insertText", false, "Teachoo");
                        }
                    }).catch(() => {});
                    await activePage.waitForTimeout(1000);

                    const searchClicked = await activePage.evaluate(() => {
                        const firstResult = document.querySelector("#pane-side span[title*='Teachoo' i]");
                        if (firstResult) {
                            firstResult.click();
                            return true;
                        }
                        return false;
                    }).catch(() => false);

                    if (searchClicked) {
                        console.log("[WHATSAPP] 💬 Found and opened 'Teachoo' chat via search!");
                        teachooChatOpened = true;
                        await activePage.waitForTimeout(1000);
                    }
                }
            }

            // Step 2: Read entire text of active chat area (#main)
            const chatData = await activePage.evaluate(() => {
                const main = document.querySelector("#main");
                if (!main) return { text: "", chatInputText: "" };

                const chatInput = main.querySelector("footer div[contenteditable='true']");
                const chatInputText = chatInput ? (chatInput.innerText || "").trim() : "";

                return {
                    text: main.innerText || "",
                    chatInputText
                };
            }).catch(() => ({ text: "", chatInputText: "" }));

            if (chatData && chatData.text) {
                // Priority 1: Direct OTP digits found in WhatsApp Web message
                const detectedOtp = extractOtpFromText(chatData.text);
                if (detectedOtp) {
                    console.log(`[WHATSAPP] 🔑 Extracted Teachoo OTP directly from WhatsApp Web: >>> ${detectedOtp} <<<`);
                    return detectedOtp;
                }

                // Priority 2: User typed OTP in WhatsApp chat box
                if (chatData.chatInputText && /^\d{4,6}$/.test(chatData.chatInputText)) {
                    console.log(`[WHATSAPP] 🔑 Detected OTP typed in WhatsApp Web chat bar: >>> ${chatData.chatInputText} <<<`);
                    return chatData.chatInputText;
                }

                // Priority 3: Meta masked OTP banner detected
                const isMaskedByMeta = /one-time passcode|primary device/i.test(chatData.text);
                if (isMaskedByMeta && !promptTriggered) {
                    promptTriggered = true;
                    console.log("\n======================================================================");
                    console.log("   📲 TEACHOO OTP DELIVERED ON WHATSAPP!");
                    console.log("======================================================================");
                    console.log("ℹ️  WhatsApp Web shows: 'You received a one-time passcode.'");
                    console.log("📱 Check your phone (" + MOBILE_NUMBER + ") for the 4-digit OTP.");
                    console.log("👉 Option 1: Type the 4 digits in WhatsApp chat bar & press Enter.");
                    console.log("👉 Option 2: Enter the 4 digits in terminal below.");
                    console.log("----------------------------------------------------------------------\n");

                    // Non-blocking terminal listener (Web reading keeps running in background!)
                    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
                    rl.question("👉 Enter 4-digit OTP (or type in WhatsApp): ", (ans) => {
                        const clean = (ans || "").trim();
                        if (/^\d{4,6}$/.test(clean)) {
                            promptResolvedOtp = clean;
                        }
                        rl.close();
                    });
                }

                if (promptResolvedOtp) {
                    console.log(`[WHATSAPP] 🔑 Using OTP: >>> ${promptResolvedOtp} <<<`);
                    return promptResolvedOtp;
                }
            }

        } catch (evalErr) {
            if (activePage.isClosed()) throw new Error("WhatsApp Web page was closed.");
        }

        try {
            await activePage.waitForTimeout(1000);
        } catch (_) {
            if (activePage.isClosed()) throw new Error("WhatsApp browser was closed.");
        }
    }

    throw new Error(`[WHATSAPP] Timeout: Could not retrieve Teachoo OTP within ${timeoutMs / 1000} seconds.`);
}

/**
 * Main Runner
 */
async function main() {
    if (!MOBILE_NUMBER) {
        MOBILE_NUMBER = await rpaModel.getRpaConfig("TEACHOO_MOBILE", "devteam");
    }
    if (!MOBILE_NUMBER) {
        console.error("❌ CRITICAL: Mobile number is required. Pass as argument, configure TEACHOO_MOBILE in .env, or in Database Vault (dbo.RPA_Config).");
        process.exit(1);
    }

    console.log("======================================================================");
    console.log("   📚 LIVE TEACHOO LOGIN VIA WHATSAPP OTP AUTOMATION");
    console.log("======================================================================\n");
    console.log(`- Mobile Number:       ${MOBILE_NUMBER}`);
    console.log(`- Teachoo Login URL:   ${TEACHOO_LOGIN_URL}`);
    console.log(`- WhatsApp Session:    ${SESSION_DIR}\n`);
    console.log("----------------------------------------------------------------------\n");

    const context = await launchBrowser(SESSION_DIR);

    const cleanExit = async () => {
        try { await context.close(); } catch (_) {}
        cleanupStaleLocks(SESSION_DIR);
        process.exit(0);
    };
    process.on("SIGINT", cleanExit);
    process.on("SIGTERM", cleanExit);

    try {
        // Tab 1: WhatsApp Web
        const pages = context.pages();
        const pageWhatsApp = pages.length > 0 ? pages[0] : await context.newPage();
        console.log("[STEP 1] Opening WhatsApp Web (https://web.whatsapp.com)...");
        await pageWhatsApp.goto("https://web.whatsapp.com", { waitUntil: "domcontentloaded", timeout: 50000 });

        let isWaConnected = false;
        const waStart = Date.now();
        let qrShownToUser = false;

        while (Date.now() - waStart < 120000) {
            if (pageWhatsApp.isClosed()) {
                throw new Error("WhatsApp Web browser window was closed by user.");
            }

            const hasChatList = await pageWhatsApp.evaluate(() => {
                const pane = document.querySelector("#pane-side");
                if (!pane) return false;
                const rows = pane.querySelectorAll("div[role='listitem'], div[role='row'], span[title]");
                return rows.length > 0;
            }).catch(() => false);

            if (hasChatList) {
                isWaConnected = true;
                break;
            }

            const useHere = await pageWhatsApp.$("button:has-text('Use here'), div[role='button']:has-text('Use here')").catch(() => null);
            if (useHere) {
                console.log("[WHATSAPP] 📲 Clicking 'Use here' to claim active session...");
                await useHere.click().catch(() => {});
                await pageWhatsApp.waitForTimeout(2000);
                continue;
            }

            const hasQr = await pageWhatsApp.evaluate(() => {
                return Boolean(document.querySelector("canvas") || document.querySelector("div[data-ref]"));
            }).catch(() => false);

            if (hasQr && !qrShownToUser) {
                console.log("\n======================================================================");
                console.log("   📸 SCAN THE WHATSAPP QR CODE ON SCREEN TO CONTINUE!");
                console.log("======================================================================");
                console.log("1. Look at the open browser window on your screen.");
                console.log("2. Open WhatsApp on your phone (" + MOBILE_NUMBER + ").");
                console.log("3. Tap Menu/Settings -> Linked Devices -> Link a Device.");
                console.log("4. Point your phone camera at the QR code on screen.");
                console.log("----------------------------------------------------------------------\n");
                qrShownToUser = true;
            }

            await pageWhatsApp.waitForTimeout(2000);
        }

        if (!isWaConnected) {
            throw new Error("WhatsApp Web did not link within 120 seconds. Please scan the QR code to link your phone.");
        }
        console.log("[WHATSAPP] ✅ WhatsApp Web session verified and active!\n");

        // Tab 2: Teachoo Login
        console.log("[STEP 2] Opening Teachoo Login Page: " + TEACHOO_LOGIN_URL);
        const pageTeachoo = await context.newPage();
        await pageTeachoo.bringToFront();
        await pageTeachoo.goto(TEACHOO_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
        await pageTeachoo.waitForTimeout(1000);

        // Fill Mobile Number
        console.log(`[TEACHOO] Entering Mobile Number: ${MOBILE_NUMBER}...`);
        const mobileInput = pageTeachoo.locator("input[name='mobile_number'], #id_mobile_number, input[type='tel']").first();
        await mobileInput.waitFor({ state: "visible", timeout: 15000 });
        await mobileInput.click();
        await pageTeachoo.keyboard.press("Control+A");
        await pageTeachoo.keyboard.press("Backspace");
        await mobileInput.pressSequentially(MOBILE_NUMBER, { delay: 60 });
        await pageTeachoo.waitForTimeout(400);

        // Click "Send OTP via WhatsApp"
        console.log("[TEACHOO] Clicking 'Send OTP via WhatsApp' button...");
        const sendWaBtn = pageTeachoo.locator("button#submit-id-whatsapp, button:has-text('Send OTP via WhatsApp'), button.whatsapp-btn").first();
        await sendWaBtn.click();

        // Wait for navigation / OTP screen
        console.log("[TEACHOO] Waiting for 'Verify OTP' screen...");
        try {
            await pageTeachoo.waitForLoadState("domcontentloaded", { timeout: 15000 });
        } catch (_) {}
        await pageTeachoo.waitForSelector("input[placeholder*='OTP' i], input[name='otp'], #id_otp, input[type='tel']", { state: "visible", timeout: 25000 });
        console.log(`[TEACHOO] 📲 'Verify OTP' screen loaded! Switching to WhatsApp Web to read OTP code...\n`);

        // Tab 1: Intercept OTP specifically from Teachoo chat
        await pageWhatsApp.bringToFront();
        const otp = await waitForTeachooOtp(context, pageWhatsApp, pageTeachoo, 120000);

        // Tab 2: Fill OTP on Teachoo
        console.log(`\n[STEP 3] Entering OTP >>> ${otp} <<< on Teachoo 'Verify OTP' page...`);
        await pageTeachoo.bringToFront();
        await pageTeachoo.waitForTimeout(600);

        const otpInput = pageTeachoo.locator("input[placeholder*='OTP' i], input[name='otp'], #id_otp, input[type='tel']").first();
        await otpInput.waitFor({ state: "visible", timeout: 10000 });
        await otpInput.click();
        await pageTeachoo.keyboard.press("Control+A");
        await pageTeachoo.keyboard.press("Backspace");
        await otpInput.pressSequentially(otp, { delay: 120 });
        await pageTeachoo.waitForTimeout(500);

        console.log("[TEACHOO] Submitting OTP (clicking green 'Verify' button)...");
        const verifyBtn = pageTeachoo.locator("button:has-text('Verify'), button.otp-button, button[type='submit']").first();
        await verifyBtn.click();

        // Wait for login to complete
        console.log("\n[STEP 4] Awaiting login verification...");
        try {
            await pageTeachoo.waitForLoadState("domcontentloaded", { timeout: 15000 });
        } catch (_) {}
        await pageTeachoo.waitForTimeout(3000);

        console.log("\n======================================================================");
        console.log("   🎉 TEACHOO LOGIN COMPLETED SUCCESSFULLY!");
        console.log(`   🔑 Verified OTP: >>> ${otp} <<<`);
        console.log(`   🌐 Landed on: ${pageTeachoo.url()}`);
        console.log("======================================================================\n");
        console.log("[INFO] Browser window will remain open on your desktop.");
        console.log("[INFO] Press Ctrl+C in this terminal whenever you want to close it.\n");

        await new Promise(() => {});

    } catch (err) {
        console.error("\n❌ [ERROR]:", err.message);
        console.log("[INFO] Leaving browser open for inspection. Press Ctrl+C to close.");
        await new Promise(() => {});
    }
}

main();
