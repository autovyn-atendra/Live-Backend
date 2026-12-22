const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const { chromium } = require("playwright");

const SCREENSHOTS_DIR = path.resolve(__dirname, "../../downloads/rpa/screenshots");

/**
 * Ensure screenshot directory exists
 */
function ensureScreenshotDir() {
    if (!fs.existsSync(SCREENSHOTS_DIR)) {
        fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
    }
    return SCREENSHOTS_DIR;
}

/**
 * Sanitize selector strings to strip trailing commas or comments caused by dotenv unquoted parsing
 */
function cleanSelector(selector, fallback) {
    if (!selector || typeof selector !== "string") return fallback;
    const cleaned = selector.trim().replace(/,\s*$/, "");
    return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Retrieve and validate ERP Playwright configuration from environment variables
 */
function getPlaywrightConfig() {
    const loginUrl = process.env.ERP_LOGIN_URL;
    const uploadUrl = process.env.ERP_UPLOAD_URL;
    const companyCode = process.env.ERP_COMPANY_CODE || process.env.RPA_COMP_CODE || "devteam";
    const username = process.env.ERP_USERNAME;
    const password = process.env.ERP_PASSWORD;

    return {
        loginUrl,
        uploadUrl,
        companyCode,
        username,
        password,
        // Selectors discovered directly from frontend app/page.tsx
        loginCompanySelector: cleanSelector(process.env.ERP_LOGIN_COMPANY_SELECTOR, "input[name='comp_code'], input[name='companyCode'], [id='comp_code']"),
        loginUserSelector: cleanSelector(process.env.ERP_LOGIN_USER_SELECTOR, "input[name='username'], input[name='user'], [id='username']"),
        loginPassSelector: cleanSelector(process.env.ERP_LOGIN_PASS_SELECTOR, "input[name='password'], input[type='password'], [id='password']"),
        loginSubmitSelector: cleanSelector(process.env.ERP_LOGIN_SUBMIT_SELECTOR, "button[type='submit'], input[type='submit'], button:has-text('LOGIN')"),
        loginErrorSelector: cleanSelector(process.env.ERP_LOGIN_ERROR_SELECTOR, ".login-error-msg"),
        uploadFileInputSelector: cleanSelector(process.env.ERP_UPLOAD_FILE_INPUT_SELECTOR, "input[type='file']"),
        uploadSubmitSelector: cleanSelector(process.env.ERP_UPLOAD_SUBMIT_SELECTOR, "button:has-text('Import'), button:has-text('Upload'), button[type='submit'], #btnUpload"),
        uploadSuccessSelector: cleanSelector(process.env.ERP_UPLOAD_SUCCESS_SELECTOR, ".swal2-popup.side-alert-success, .side-alert-success, .alert-success, .success-message, [data-status='success']"),
        uploadErrorSelector: cleanSelector(process.env.ERP_UPLOAD_ERROR_SELECTOR, ".swal2-popup.side-alert-error, .side-alert-error, .alert-danger, .error-message, [data-status='error']"),
        headless: process.env.PLAYWRIGHT_HEADLESS !== "false",
        timeoutMs: parseInt(process.env.PLAYWRIGHT_TIMEOUT_MS, 10) || 60000,
    };
}

/**
 * Retrieve and validate ERP Playwright configuration from Database Vault (dbo.RPA_Config),
 * falling back to environment variables.
 */
async function resolvePlaywrightConfig(options = {}) {
    const compCode = options.compCode || options.companyCode || process.env.ERP_COMPANY_CODE || process.env.RPA_COMP_CODE || "devteam";
    let dbConfig = {};
    try {
        const rpaModel = require("./rpa.model");
        const [loginUrl, uploadUrl, companyCode, username, password] = await Promise.all([
            rpaModel.getRpaConfig("ERP_LOGIN_URL", compCode),
            rpaModel.getRpaConfig("ERP_UPLOAD_URL", compCode),
            rpaModel.getRpaConfig("ERP_COMPANY_CODE", compCode),
            rpaModel.getRpaConfig("ERP_USERNAME", compCode),
            rpaModel.getRpaConfig("ERP_PASSWORD", compCode),
        ]);
        dbConfig = { loginUrl, uploadUrl, companyCode, username, password };
    } catch (_) {}

    const base = getPlaywrightConfig();
    return {
        ...base,
        loginUrl: options.loginUrl || dbConfig.loginUrl || base.loginUrl,
        uploadUrl: options.uploadUrl || dbConfig.uploadUrl || base.uploadUrl,
        companyCode: options.companyCode || dbConfig.companyCode || base.companyCode,
        username: options.username || dbConfig.username || base.username,
        password: options.password || dbConfig.password || base.password,
        headless: options.headless !== undefined ? options.headless : base.headless,
        timeoutMs: options.timeoutMs || base.timeoutMs,
    };
}

/**
 * Check if all required ERP credentials and URLs are configured
 */
function isConfigured() {
    const config = getPlaywrightConfig();
    return Boolean(config.loginUrl && config.uploadUrl && config.companyCode && config.username && config.password);
}

/**
 * Known paths where Google Chrome or Chromium can be pre-installed on Linux/Windows/macOS
 */
const SYSTEM_BROWSER_PATHS = [
    process.env.PLAYWRIGHT_CHROME_PATH,
    process.env.CHROME_BIN,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    // Linux standard paths
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/lib/chromium/chrome",
    // Windows standard paths
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);

/**
 * Smart Browser Launcher:
 * 1. Checks if any installed Chrome/Chromium binary exists on system
 * 2. Tries Playwright bundled Chromium
 * 3. Falls back to channel: 'chrome' or 'msedge'
 * 4. Auto-runs `npx playwright install chromium` if missing!
 */
async function launchBrowser(launchOptions = {}) {
    const baseArgs = [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-software-rasterizer",
        "--no-first-run",
        "--no-default-browser-check",
        ...(launchOptions.args || []),
    ];

    // Strategy 1: Check existing system binaries on Linux/Windows
    for (const binPath of SYSTEM_BROWSER_PATHS) {
        if (fs.existsSync(binPath)) {
            try {
                console.log(`[PLAYWRIGHT-SERVICE] Launching system browser at: ${binPath}`);
                return await chromium.launch({
                    ...launchOptions,
                    executablePath: binPath,
                    args: baseArgs,
                });
            } catch (sysErr) {
                console.warn(`[PLAYWRIGHT-SERVICE] Failed launching system browser at ${binPath}: ${sysErr.message}`);
            }
        }
    }

    // Strategy 2: Bundled Playwright Chromium
    try {
        return await chromium.launch({
            ...launchOptions,
            args: baseArgs,
        });
    } catch (defaultErr) {
        console.warn(`[PLAYWRIGHT-SERVICE] Bundled Chromium not ready: ${defaultErr.message}`);

        // Strategy 3: Try channels 'chrome' or 'msedge'
        for (const channel of ["chrome", "msedge", "chromium"]) {
            try {
                console.log(`[PLAYWRIGHT-SERVICE] Trying browser channel: '${channel}'...`);
                return await chromium.launch({
                    ...launchOptions,
                    channel,
                    args: baseArgs,
                });
            } catch (_) {}
        }

        // Strategy 4: Auto-download Playwright Chromium on-the-fly if missing
        if (defaultErr.message.includes("Executable doesn't exist") || defaultErr.message.includes("npx playwright install")) {
            console.log("[PLAYWRIGHT-SERVICE] ⚡ Attempting automatic 'npx playwright install chromium'...");
            try {
                execSync("npx playwright install chromium", {
                    stdio: "inherit",
                    timeout: 180000,
                    env: process.env,
                });
                console.log("[PLAYWRIGHT-SERVICE] ✅ Playwright chromium installed. Retrying launch...");
                return await chromium.launch({
                    ...launchOptions,
                    args: baseArgs,
                });
            } catch (installErr) {
                console.error("[PLAYWRIGHT-SERVICE] Auto-install failed:", installErr.message);
            }
        }

        throw new Error(
            `[PLAYWRIGHT-SERVICE] Playwright browser is not installed on this server. Please run: 'npx playwright install chromium' in the backend directory. Details: ${defaultErr.message}`
        );
    }
}

/**
 * Perform explicit login into Autovyn ERP with Company Code, Username, and Password.
 * Explicitly waits and verifies successful authentication before proceeding.
 * Never logs or prints the password.
 * 
 * @param {import('playwright').Page} page - Active Playwright page instance
 * @param {Object} config - Playwright configuration object
 * @param {Object} options - Optional execution parameters
 */
async function loginToErp(page, config, options = {}) {
    const timeoutMs = options.timeoutMs || config.timeoutMs;

    if (!config.loginUrl || !config.companyCode || !config.username || !config.password) {
        const missing = [];
        if (!config.loginUrl) missing.push("ERP_LOGIN_URL");
        if (!config.companyCode) missing.push("ERP_COMPANY_CODE");
        if (!config.username) missing.push("ERP_USERNAME");
        if (!config.password) missing.push("ERP_PASSWORD");
        throw new Error(`[PLAYWRIGHT-SERVICE] Cannot authenticate: Missing configuration variable(s): ${missing.join(", ")}`);
    }

    const maxLoginAttempts = 3;
    let loginSuccess = false;
    let lastError = null;

    for (let attempt = 1; attempt <= maxLoginAttempts; attempt++) {
        try {
            console.log(`[PLAYWRIGHT-SERVICE] --- Login Attempt ${attempt} of ${maxLoginAttempts} ---`);

            if (attempt > 1) {
                if (typeof options.onStep === "function") {
                    try {
                        await options.onStep(
                            `Retrying Login (${attempt}/${maxLoginAttempts})`,
                            "Refreshing login page and retrying Company Code & Financial Year..."
                        );
                    } catch (_) {}
                }
                console.log(`[PLAYWRIGHT-SERVICE] Refreshing login page: ${config.loginUrl}...`);
                await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
                await page.waitForTimeout(1500);
            } else {
                console.log(`[PLAYWRIGHT-SERVICE] Navigating to ERP login page: ${config.loginUrl}`);
                await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
            }

            // Step 1: Company Code
            console.log(`[PLAYWRIGHT-SERVICE] Filling Company Code: ${config.companyCode}`);
            await page.waitForSelector(config.loginCompanySelector, { state: "visible", timeout: timeoutMs });
            const compInput = page.locator(config.loginCompanySelector).first();
            await compInput.click();
            await page.keyboard.press("Control+A");
            await page.keyboard.press("Backspace");
            await compInput.fill("");
            await compInput.pressSequentially(config.companyCode, { delay: 50 });

            // Release the cursor immediately: dispatch input/change, blur, press Tab, and click outside
            console.log("[PLAYWRIGHT-SERVICE] Releasing cursor from Company Code (triggering blur & Tab)...");
            await compInput.dispatchEvent("input");
            await compInput.dispatchEvent("change");
            await compInput.blur();
            await page.keyboard.press("Tab");

            try {
                await page.mouse.click(20, 20);
            } catch (_) {}

            // Allow frontend debounce & API call to populate Financial Year dropdown
            console.log("[PLAYWRIGHT-SERVICE] Awaiting Financial Year dropdown options...");
            let hasYearOptions = false;
            try {
                await page.waitForFunction(
                    () => {
                        const el = document.querySelector("select[name='year']");
                        return el && el.options && el.options.length > 0;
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
                }, config.companyCode);

                hasYearOptions = await page.waitForFunction(
                    () => {
                        const el = document.querySelector("select[name='year']");
                        return el && el.options && el.options.length > 0;
                    },
                    { timeout: 3000 }
                ).then(() => true).catch(() => false);
            }

            // If financial year options STILL did not populate, refresh page and retry automatically
            if (!hasYearOptions) {
                console.warn(`[PLAYWRIGHT-SERVICE] Financial Year options did not load on attempt ${attempt}.`);
                if (attempt < maxLoginAttempts) {
                    console.log(`[PLAYWRIGHT-SERVICE] Refreshing page to retry login automatically...`);
                    continue; // Will reload page and re-enter company code on next attempt
                } else {
                    throw new Error("[PLAYWRIGHT-SERVICE] Financial Year dropdown failed to populate after 3 attempts.");
                }
            }

            // Ensure active financial year is selected and change event bubbles to React
            await page.evaluate(() => {
                const sel = document.querySelector("select[name='year']");
                if (sel && sel.options && sel.options.length > 0) {
                    const optVal = sel.options[0]?.value;
                    if (optVal) {
                        sel.value = optVal;
                        sel.dispatchEvent(new Event("change", { bubbles: true }));
                        sel.dispatchEvent(new Event("input", { bubbles: true }));
                    }
                }
            });

            await page.waitForTimeout(500);

            // Step 2: Username
            console.log(`[PLAYWRIGHT-SERVICE] Filling Username: ${config.username}`);
            await page.waitForSelector(config.loginUserSelector, { state: "visible", timeout: timeoutMs });
            const userInput = page.locator(config.loginUserSelector).first();
            await userInput.click();
            await page.keyboard.press("Control+A");
            await page.keyboard.press("Backspace");
            await userInput.fill(config.username);
            await userInput.blur();
            await page.keyboard.press("Tab");

            // Step 3: Password (filled directly without logging value)
            console.log("[PLAYWRIGHT-SERVICE] Filling Password...");
            await page.waitForSelector(config.loginPassSelector, { state: "visible", timeout: timeoutMs });
            const passInput = page.locator(config.loginPassSelector).first();
            await passInput.click();
            await page.keyboard.press("Control+A");
            await page.keyboard.press("Backspace");
            await passInput.fill(config.password);
            await passInput.blur();

            // Step 4: Submit form
            console.log("[PLAYWRIGHT-SERVICE] Submitting ERP login credentials...");
            await page.waitForSelector(config.loginSubmitSelector, { state: "visible", timeout: timeoutMs });

            const initialUrl = page.url();

            await page.waitForTimeout(300);
            await page.click(config.loginSubmitSelector);

            // Step 5: Explicit wait and verify login outcome
            console.log("[PLAYWRIGHT-SERVICE] Awaiting authentication outcome...");

            const outcome = await Promise.race([
                // Outcome A: Successful URL navigation away from login page
                page.waitForURL((url) => {
                    const current = url.toString().replace(/\/$/, "");
                    const initial = initialUrl.replace(/\/$/, "");
                    return current !== initial && !current.endsWith("/#");
                }, { timeout: 12000 }).then(() => ({ type: "NAVIGATED", url: page.url() })),

                // Outcome B: Error message banner appearing on the login page
                page.waitForSelector(config.loginErrorSelector, { state: "visible", timeout: 7000 }).then(async (el) => {
                    const text = ((await el.textContent()) || "").trim();
                    if (text.length > 0) {
                        return { type: "ERROR", message: text };
                    }
                    return new Promise(() => {});
                }),
            ]).catch((raceErr) => ({ type: "TIMEOUT", error: raceErr.message }));

            if (outcome.type === "ERROR") {
                const screenshot = await captureFailureScreenshot(page, "login_rejected");
                throw new Error(`[PLAYWRIGHT-SERVICE] ERP login rejected: "${outcome.message}". Safe diagnostic screenshot saved: ${screenshot}`);
            }

            if (outcome.type === "TIMEOUT") {
                const currentUrl = page.url().replace(/\/$/, "");
                const initial = initialUrl.replace(/\/$/, "");
                if (currentUrl === initial) {
                    console.warn(`[PLAYWRIGHT-SERVICE] Login submission timed out on attempt ${attempt}.`);
                    if (attempt < maxLoginAttempts) {
                        console.log(`[PLAYWRIGHT-SERVICE] Page stuck on login. Refreshing and retrying...`);
                        continue;
                    }
                    const screenshot = await captureFailureScreenshot(page, "login_timeout");
                    throw new Error(`[PLAYWRIGHT-SERVICE] ERP login timed out waiting for authentication response. Safe diagnostic screenshot: ${screenshot}`);
                }
            }

            // Navigated away from login successfully!
            loginSuccess = true;
            break;
        } catch (attemptErr) {
            lastError = attemptErr;
            if (attemptErr.message.includes("ERP login rejected")) {
                throw attemptErr; // Do not retry wrong credentials
            }
            console.warn(`[PLAYWRIGHT-SERVICE] Attempt ${attempt} failed: ${attemptErr.message}`);
            if (attempt < maxLoginAttempts) {
                console.log(`[PLAYWRIGHT-SERVICE] Retrying login after error...`);
                await page.waitForTimeout(1000);
                continue;
            } else {
                throw attemptErr;
            }
        }
    }

    // Step 6: Handle Branch Selection Page (/branch)
    // "branch select page me 1 option choose karna hi karna hai ok"
    await page.waitForTimeout(1000);
    let landedUrl = page.url();

    if (landedUrl.includes("/branch")) {
        console.log(`[PLAYWRIGHT-SERVICE] Detected Branch Selection page: ${landedUrl}. Selecting 1 branch option...`);
        if (typeof options.onStep === "function") {
            try { await options.onStep("Branch Selection", "Selecting branch on /branch page..."); } catch (_) {}
        }

        try {
            // Wait for branch options to finish loading and render in the UI
            await page.waitForFunction(
                () => {
                    const items = document.querySelectorAll("div.border-b.border-body-color");
                    return items && items.length > 0;
                },
                { timeout: 15000 }
            );

            await page.waitForTimeout(800);

            // Locate available branch items
            const branchItems = page.locator("div.border-b.border-body-color");
            const count = await branchItems.count();
            console.log(`[PLAYWRIGHT-SERVICE] Found ${count} branch item(s). Clicking first branch option...`);

            if (count > 0) {
                // Click the first branch option
                await branchItems.first().click();
                await page.waitForTimeout(600);
            }

            // Click the ENTER button if still visible and enabled
            const enterBtn = page.locator("button:has-text('ENTER')").first();
            if (await enterBtn.isVisible().catch(() => false)) {
                const isEnabled = await enterBtn.isEnabled().catch(() => false);
                if (isEnabled) {
                    await enterBtn.click().catch(() => {});
                }
            }

            // Wait for page to navigate away from /branch into dashboard
            console.log("[PLAYWRIGHT-SERVICE] Awaiting navigation away from /branch...");
            await page.waitForURL((url) => !url.toString().includes("/branch"), { timeout: 12000 }).catch(() => {});
            await page.waitForTimeout(1000);
            landedUrl = page.url();
            console.log(`[PLAYWRIGHT-SERVICE] Post-branch landing URL: ${landedUrl}`);
        } catch (branchErr) {
            console.warn("[PLAYWRIGHT-SERVICE] Branch selection notice:", branchErr.message);
        }
    }

    console.log(`[PLAYWRIGHT-SERVICE] ✅ ERP login & branch selection verified successfully. Landed on: ${landedUrl}`);
    return { success: true, landedUrl };
}

/**
 * Execute automated ERP login and file upload workflow using Playwright
 */
async function uploadExcelToErp(filePath, options = {}) {
    const config = await resolvePlaywrightConfig(options);

    if (!config.loginUrl || !config.companyCode || !config.username || !config.password) {
        const missing = [];
        if (!config.loginUrl) missing.push("ERP_LOGIN_URL");
        if (!config.uploadUrl) missing.push("ERP_UPLOAD_URL");
        if (!config.companyCode) missing.push("ERP_COMPANY_CODE");
        if (!config.username) missing.push("ERP_USERNAME");
        if (!config.password) missing.push("ERP_PASSWORD");
        throw new Error(`[PLAYWRIGHT-SERVICE] Incomplete ERP configuration. Missing: ${missing.join(", ")}. Please configure them in Database (dbo.RPA_Config) or .env.`);
    }

    if (!fs.existsSync(filePath)) {
        throw new Error(`[PLAYWRIGHT-SERVICE] Target upload file does not exist at: ${filePath}`);
    }

    const timeoutMs = options.timeoutMs || config.timeoutMs;
    let browser = null;
    let context = null;
    let page = null;

    try {
        console.log(`[PLAYWRIGHT-SERVICE] Launching browser (headless: ${config.headless})...`);
        browser = await launchBrowser({
            headless: config.headless,
        });

        context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            ignoreHTTPSErrors: false,
        });

        page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);

        // Step 1: Explicit login & verification with Company Code, Username, Password
        await loginToErp(page, config, { timeoutMs });

        // Step 2: Navigate to ERP Upload Page
        if (page.url() !== config.uploadUrl) {
            console.log(`[PLAYWRIGHT-SERVICE] Navigating to upload page: ${config.uploadUrl}`);
            await page.goto(config.uploadUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
        }

        // Verify session was not bounced back to login page
        const currentUrlClean = page.url().replace(/\/$/, "");
        const loginUrlClean = config.loginUrl.replace(/\/$/, "");
        if (currentUrlClean === loginUrlClean) {
            const screenshot = await captureFailureScreenshot(page, "upload_unauthorized");
            throw new Error(`[PLAYWRIGHT-SERVICE] Session unauthorized for target upload page. Redirected back to login page. Screenshot: ${screenshot}`);
        }

        // Step 3: Attach file
        console.log(`[PLAYWRIGHT-SERVICE] Attaching file: ${path.basename(filePath)}...`);
        await page.waitForSelector(config.uploadFileInputSelector, { timeout: timeoutMs });
        const fileInput = await page.$(config.uploadFileInputSelector);
        if (!fileInput) {
            throw new Error(`[PLAYWRIGHT-SERVICE] File input element not found using selector: ${config.uploadFileInputSelector}`);
        }
        await fileInput.setInputFiles(filePath);

        // Allow any immediate frontend validation or parsing to settle
        await page.waitForTimeout(1000);

        // Step 4: Submit Upload
        console.log("[PLAYWRIGHT-SERVICE] Clicking upload button...");
        await page.waitForSelector(config.uploadSubmitSelector, { timeout: timeoutMs });

        // Listen for the actual network response of the import call
        const apiResponsePromise = page.waitForResponse(
            (resp) => {
                const u = resp.url().toLowerCase();
                return (u.includes("excelimport") || u.includes("employeeimport") || u.includes("import")) && resp.request().method() === "POST";
            },
            { timeout: timeoutMs }
        ).catch(() => null);

        await page.click(config.uploadSubmitSelector);

        // Step 5: Wait for response (API network response + Toast alert)
        console.log("[PLAYWRIGHT-SERVICE] Awaiting upload outcome from ERP server...");
        let outcome = null;

        // If an API call was triggered, wait for the server's response
        const apiResp = await apiResponsePromise;
        let apiSummary = "";
        if (apiResp) {
            try {
                const status = apiResp.status();
                const json = await apiResp.json();
                console.log(`[PLAYWRIGHT-SERVICE] Server import API response status: ${status}. Message: ${json?.Message || ""}`);
                if (status >= 400) {
                    outcome = { success: false, message: json?.Message || `Server returned error status ${status}` };
                } else {
                    const imported = json?.CorrectData?.length || 0;
                    const updated = json?.UpdatedData?.length || 0;
                    const errors = json?.ErroredData?.length || 0;
                    apiSummary = `Imported: ${imported}, Updated: ${updated}, Non-Imported: ${errors}`;
                    console.log(`[PLAYWRIGHT-SERVICE] Import results: ${apiSummary}`);
                    if (imported === 0 && updated === 0 && errors > 0) {
                        outcome = { success: false, message: `All ${errors} rows failed validation. Server: ${json?.Message || "Validation Error"}` };
                    } else {
                        outcome = { success: true, message: `${json?.Message || "Upload succeeded"} (${apiSummary})`.trim() };
                    }
                }
            } catch (_) {}
        }

        if (!outcome) {
            try {
                const successOrErrorPromise = Promise.race([
                    page.waitForSelector(config.uploadSuccessSelector, { timeout: timeoutMs }).then(async (el) => {
                        const text = (await el.textContent()) || "Upload succeeded";
                        return { success: true, message: text.trim() };
                    }),
                    page.waitForSelector(config.uploadErrorSelector, { timeout: timeoutMs }).then(async (el) => {
                        const text = (await el.textContent()) || "Upload failed with error";
                        return { success: false, message: text.trim() };
                    }),
                ]);

                outcome = await successOrErrorPromise;
            } catch (waitErr) {
                const screenshotPath = await captureFailureScreenshot(page, "upload_timeout");
                throw new Error(`[PLAYWRIGHT-SERVICE] Timeout waiting for upload success/error response. Diagnostic screenshot saved: ${screenshotPath}`);
            }
        }

        // Brief delay so UI toast and table can be seen if running non-headless
        await page.waitForTimeout(2000);

        if (!outcome.success) {
            const screenshotPath = await captureFailureScreenshot(page, "upload_error");
            throw new Error(`[PLAYWRIGHT-SERVICE] ERP rejected upload: ${outcome.message}. Screenshot: ${screenshotPath}`);
        }

        console.log(`[PLAYWRIGHT-SERVICE] ✅ Upload verified successfully: ${outcome.message}`);
        return {
            success: true,
            message: outcome.message,
            timestamp: new Date().toISOString(),
        };
    } catch (err) {
        let screenshotPath = null;
        if (page) {
            try {
                screenshotPath = await captureFailureScreenshot(page, "general_failure");
            } catch (_) {}
        }
        const fullMessage = screenshotPath && !err.message.includes("Diagnostic screenshot")
            ? `${err.message} (Diagnostic screenshot: ${screenshotPath})`
            : err.message;
        throw new Error(fullMessage);
    } finally {
        if (context) {
            try { await context.close(); } catch (_) {}
        }
        if (browser) {
            try { await browser.close(); } catch (_) {}
        }
    }
}

/**
 * Capture diagnostic screenshot without revealing passwords or sensitive data in filenames
 */
async function captureFailureScreenshot(page, prefix = "error") {
    try {
        const dir = ensureScreenshotDir();
        const filename = `${prefix}_${Date.now()}.png`;
        const dest = path.join(dir, filename);
        await page.screenshot({ path: dest, fullPage: true });
        return dest;
    } catch (err) {
        console.error("[PLAYWRIGHT-SERVICE] Failed to capture failure screenshot:", err.message);
        return null;
    }
}

/**
 * Perform standalone test of ERP login automation
 */
async function verifyErpLogin(options = {}) {
    const config = await resolvePlaywrightConfig(options);

    if (!config.loginUrl || !config.companyCode || !config.username || !config.password) {
        const missing = [];
        if (!config.loginUrl) missing.push("ERP_LOGIN_URL");
        if (!config.companyCode) missing.push("ERP_COMPANY_CODE");
        if (!config.username) missing.push("ERP_USERNAME");
        if (!config.password) missing.push("ERP_PASSWORD");
        return {
            ok: false,
            error: `Incomplete ERP login credentials. Missing: ${missing.join(", ")}. Please configure in Database (dbo.RPA_Config).`,
        };
    }

    const timeoutMs = options.timeoutMs || config.timeoutMs;
    let browser = null;
    let context = null;
    let page = null;

    try {
        browser = await launchBrowser({
            headless: config.headless,
        });

        context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);

        const result = await loginToErp(page, config, { timeoutMs });
        return { ok: true, landedUrl: result.landedUrl };
    } catch (err) {
        return { ok: false, error: err.message };
    } finally {
        if (context) {
            try { await context.close(); } catch (_) {}
        }
        if (browser) {
            try { await browser.close(); } catch (_) {}
        }
    }
}

/**
 * Verify Playwright browser launch capability
 */
async function testPlaywrightAvailability() {
    let browser = null;
    try {
        browser = await launchBrowser({
            headless: true,
        });
        const version = browser.version();
        await browser.close();
        return { ok: true, version, configured: isConfigured() };
    } catch (err) {
        if (browser) {
            try { await browser.close(); } catch (_) {}
        }
        return { ok: false, error: err.message, configured: isConfigured() };
    }
}

/**
 * Automated download of Attendance Report (Single Line) from ERP
 * Target URL: https://devs.autovyn.com/autovyn/payroll/reports/Attendance_Report
 */
async function downloadAttendanceReport(options = {}) {
    const config = await resolvePlaywrightConfig(options);

    if (!config.loginUrl || !config.companyCode || !config.username || !config.password) {
        throw new Error("[PLAYWRIGHT-SERVICE] Incomplete ERP login credentials configured. Please configure in Database (dbo.RPA_Config).");
    }

    const attendanceUrl = options.reportUrl || process.env.ERP_ATTENDANCE_REPORT_URL || "https://devs.autovyn.com/autovyn/payroll/reports/Attendance_Report";
    const downloadDir = options.outputDir || require("./rpaPaths").resolveRpaDir("RPA_ATTENDANCE_DOWNLOAD_DIR", "downloads/attendance", path.join("D:\\ERP\\RPA\\downloads", "attendance"));
    const timeoutMs = options.timeoutMs || config.timeoutMs || 60000;
    const headless = options.headless !== undefined ? options.headless : config.headless;

    if (!fs.existsSync(downloadDir)) {
        fs.mkdirSync(downloadDir, { recursive: true });
    }

    let browser = null;
    let context = null;
    let page = null;
    let cdp = null;

    try {
        console.log(`[PLAYWRIGHT-SERVICE] Launching browser (headless: ${headless}) for Attendance Report download...`);
        browser = await launchBrowser({
            headless,
        });

        context = await browser.newContext({
            viewport: { width: 1400, height: 900 },
            acceptDownloads: true,
        });

        page = await context.newPage();
        page.setDefaultTimeout(timeoutMs);

        // Start live video screencast stream via Chrome DevTools Protocol
        if (typeof options.onFrame === "function") {
            try {
                cdp = await context.newCDPSession(page);
                cdp.on("Page.screencastFrame", async ({ data, sessionId }) => {
                    try {
                        await cdp.send("Page.screencastFrameAck", { sessionId });
                    } catch (_) {}
                    if (typeof options.onFrame === "function") {
                        options.onFrame(data);
                    }
                });
                await cdp.send("Page.startScreencast", {
                    format: "jpeg",
                    quality: 45,
                    maxWidth: 1024,
                    maxHeight: 640,
                    everyNthFrame: 1,
                });
            } catch (cdpErr) {
                console.warn("[PLAYWRIGHT-SERVICE] CDP screencast init warning:", cdpErr.message);
            }
        }

        const notify = async (step, title, detail) => {
            let screenshotBase64 = null;
            if (page) {
                try {
                    const buf = await page.screenshot({ type: "jpeg", quality: 50 });
                    screenshotBase64 = `data:image/jpeg;base64,${buf.toString("base64")}`;
                } catch (_) {}
            }
            if (typeof options.onProgress === "function") {
                try {
                    await options.onProgress({
                        step,
                        title,
                        detail,
                        currentUrl: page ? page.url() : "",
                        screenshot: screenshotBase64,
                        timestamp: new Date().toISOString(),
                    });
                } catch (_) {}
            }
        };

        await notify(1, "Browser Launched", "Automation session started in headless mode on server.");

        // Step 1: Login & Branch Selection
        await notify(2, "Opening Login Page", `Navigating to ${config.loginUrl}...`);
        await loginToErp(page, config, {
            timeoutMs,
            onStep: async (title, detail) => {
                await notify(3, title, detail);
            },
        });
        await notify(3, "Login & Branch Verified", `Authenticated as ${config.companyCode} / ${config.username}. Branch selected.`);

        // Step 2: Navigate to Attendance Report
        console.log(`[PLAYWRIGHT-SERVICE] Navigating to Attendance Report page: ${attendanceUrl}`);
        await page.goto(attendanceUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
        await page.waitForTimeout(3000);
        await notify(4, "Attendance Report Loaded", "Navigated to Attendance Reports dashboard with filters.");

        // Step 3: Set custom dates if requested
        if (options.dateFrom || options.dateTo) {
            const dateInputs = await page.$$("input[placeholder='DD/MM/YYYY']");
            if (dateInputs.length >= 2) {
                if (options.dateFrom) {
                    console.log(`[PLAYWRIGHT-SERVICE] Setting Date From: ${options.dateFrom}`);
                    await dateInputs[0].fill(options.dateFrom);
                }
                if (options.dateTo) {
                    console.log(`[PLAYWRIGHT-SERVICE] Setting Date To: ${options.dateTo}`);
                    await dateInputs[1].fill(options.dateTo);
                }
            }
            await notify(5, "Dates Applied", `Filtered date range: ${options.dateFrom || "Default"} to ${options.dateTo || "Default"}`);
        } else {
            await notify(5, "Date Filters Ready", "Using active period date filters.");
        }

        // Step 4: Click 'Download Attendance (Single Line)' and capture download
        const buttonSelector = options.buttonText
            ? `text='${options.buttonText}'`
            : "text='Download Attendance (Single Line)'";

        console.log(`[PLAYWRIGHT-SERVICE] Waiting for locator: ${buttonSelector}...`);
        const targetBtn = page.locator(buttonSelector).first();
        await targetBtn.waitFor({ state: "visible", timeout: timeoutMs });

        await notify(6, "Clicking Download", `Triggering '${options.buttonText || "Download Attendance (Single Line)"}'...`);

        console.log(`[PLAYWRIGHT-SERVICE] Clicking '${buttonSelector}'...`);
        const downloadPromise = page.waitForEvent("download", { timeout: timeoutMs });
        await targetBtn.click();

        const download = await downloadPromise;
        const suggestedName = download.suggestedFilename() || `Attendance_Report_${Date.now()}.xlsx`;
        const targetFilePath = path.join(downloadDir, suggestedName);

        console.log(`[PLAYWRIGHT-SERVICE] Download event intercepted: ${suggestedName}`);
        await download.saveAs(targetFilePath);

        const stats = fs.statSync(targetFilePath);
        console.log(`[PLAYWRIGHT-SERVICE] ✅ Attendance file saved: ${targetFilePath} (${stats.size} bytes)`);

        await notify(7, "Report Ready", `Excel report generated successfully (${(stats.size / 1024).toFixed(1)} KB).`);

        if (!headless) {
            console.log("[PLAYWRIGHT-SERVICE] Pausing for 3 seconds so you can view the completed screen...");
            await page.waitForTimeout(3000);
        }

        return {
            success: true,
            fileName: suggestedName,
            filePath: targetFilePath,
            fileSizeBytes: stats.size,
            downloadedAt: new Date().toISOString(),
        };
    } catch (err) {
        let screenshotPath = null;
        if (page) {
            try {
                screenshotPath = await captureFailureScreenshot(page, "attendance_download_error");
            } catch (_) {}
        }
        const msg = screenshotPath ? `${err.message} (Diagnostic screenshot: ${screenshotPath})` : err.message;
        throw new Error(msg);
    } finally {
        if (cdp) {
            try { await cdp.send("Page.stopScreencast"); } catch (_) {}
            try { await cdp.detach(); } catch (_) {}
        }
        if (context) {
            try { await context.close(); } catch (_) {}
        }
        if (browser) {
            try { await browser.close(); } catch (_) {}
        }
    }
}

module.exports = {
    getPlaywrightConfig,
    resolvePlaywrightConfig,
    isConfigured,
    loginToErp,
    uploadExcelToErp,
    downloadAttendanceReport,
    verifyErpLogin,
    testPlaywrightAvailability,
};
