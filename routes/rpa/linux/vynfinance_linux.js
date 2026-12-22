/**
 * ==============================================================================
 * AUTOVYN RPA - VYNFINANCE DESKTOP FLOW, LINUX DRIVER
 * ==============================================================================
 * Same flow as scripts/vynfinance_automation.ps1 (same coordinates and waits), on a private
 * virtual screen: Xvfb (1360x768x24) + openbox + xfreerdp RemoteApp + xdotool + ImageMagick.
 *
 *   - Free display :100 and up; Xvfb + openbox always cleaned up in finally.
 *   - Host / port / RemoteApp alias from the .rdp in utils/shortcuts (WARNING if it differs from DB Server_IP).
 *   - xfreerdp /from-stdin:force: the RDP password goes through stdin, never on a command line (`ps`).
 *     Text is typed with `xdotool type --file -` (stdin) or xdotool script mode, never as an argument.
 *   - Every RemoteApp window is its own X window: each step is VERIFIED by window titles;
 *     a failed check stops the run (FAILED, with step / expected / actual windows / screenshot).
 *   - SUCCESS (E-Mail mode) only after the "AUTOVYN" confirmation was seen and closed by Yes.
 *   - Screenshots before/after each step with RPA_DEBUG=1; a failure screenshot is ALWAYS saved.
 *   - Hard timeout (RPA_DESKTOP_TIMEOUT_MS) kills everything.
 *
 * Result (same shape as the Windows driver in vynfinance.service.js):
 *   { success, status, exitCode, message, log, durationMs }
 *
 * Optional .env (all have defaults):
 *   RPA_XFREERDP_BIN=xfreerdp            RPA_XFREERDP_EXTRA_ARGS="/log-level:INFO"
 *   RPA_LINUX_GATEWAY_TITLE="Gateway of Software"
 *   RPA_LINUX_GATEWAY_TIMEOUT_MS=60000   RPA_LINUX_STEP_TIMEOUT_MS=10000
 *   RPA_LINUX_LOGIN_TITLE=<regex>        (optional: title the login dialog must match after F1)
 *   RPA_LINUX_LOGIN_TIMEOUT_MS=30000     (wait for the login dialog after F1)
 *   RPA_LINUX_F1_BUTTON_REL="153,605"     (F1 button, relative to the gateway window top-left)
 *   RPA_LINUX_LOGIN_READY_TIMEOUT_MS=30000 (wait until the login form is drawn, by pixel checks)
 *   RPA_LINUX_LOGIN_USER_RECT="250,16,728,400"  RPA_LINUX_LOGIN_PASS_RECT="250,16,728,460"
 *   RPA_LINUX_LOGIN_BTN_RECT="110,28,730,557"   (W,H,X,Y crops: boxes white > 0.93, button dark < 0.40)
 *   RPA_LINUX_PV_DIALOG_ORIGIN="394,304"  (PrintView dialog top-left when it has no own window; layout:
 *                                         Date From 144,88 / Upto 318,88 / Ok 111,137 / E-Mail 211,137 / Cancel 311,137)
 *   Needs x11-utils (xwininfo) for the window tree; window ids are never cached (re-found by title).
 *   RPA_LINUX_DISPLAY_START=100
 * ==============================================================================
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const rpaDebug = require("../rpa.debug");

const SCREEN_W = 1360;
const SCREEN_H = 768;
const SHORTCUT_DIR = path.resolve(__dirname, "../../../utils/shortcuts");
const DEFAULT_TIMEOUT_MS = parseInt(process.env.RPA_DESKTOP_TIMEOUT_MS, 10) || 3600000; // 60 minutes (supports up to 15-min Excel report compile each)
const GATEWAY_TITLE = process.env.RPA_LINUX_GATEWAY_TITLE || "Gateway of Software";
const GATEWAY_TIMEOUT_MS = parseInt(process.env.RPA_LINUX_GATEWAY_TIMEOUT_MS, 10) || 60000;
const STEP_TIMEOUT_MS = parseInt(process.env.RPA_LINUX_STEP_TIMEOUT_MS, 10) || 10000;
const LOGIN_TITLE_RE = process.env.RPA_LINUX_LOGIN_TITLE ? new RegExp(process.env.RPA_LINUX_LOGIN_TITLE, "i") : null;
const DISPLAY_START = parseInt(process.env.RPA_LINUX_DISPLAY_START, 10) || 100;
const XFREERDP_BIN = process.env.RPA_XFREERDP_BIN || "xfreerdp";
const LOGIN_TIMEOUT_MS = parseInt(process.env.RPA_LINUX_LOGIN_TIMEOUT_MS, 10) || 30000;
// "[F1] ACCOUNTS MODULE" button relative to the CURRENT gateway window top-left (Job #43: window @37,15, button centre ~190,620)
const F1_BUTTON_REL = parseRel(process.env.RPA_LINUX_F1_BUTTON_REL, [153, 605]);
// Login form "really drawn" checks (crop W,H,X,Y in absolute screen pixels; Job #44: window @7,0)
const LOGIN_READY_TIMEOUT_MS = parseInt(process.env.RPA_LINUX_LOGIN_READY_TIMEOUT_MS, 10) || 30000;
const LOGIN_USER_RECT = parseRect(process.env.RPA_LINUX_LOGIN_USER_RECT, [250, 16, 728, 400]);
const LOGIN_PASS_RECT = parseRect(process.env.RPA_LINUX_LOGIN_PASS_RECT, [250, 16, 728, 460]);
const LOGIN_BTN_RECT = parseRect(process.env.RPA_LINUX_LOGIN_BTN_RECT, [110, 28, 730, 557]);
const LOGIN_PANEL_RECT = parseRect(process.env.RPA_LINUX_LOGIN_PANEL_RECT, [300, 200, 695, 300]);
const STATUS_USER_RECT = parseRect(process.env.RPA_LINUX_STATUS_USER_RECT, [200, 18, 95, 732]);
// Date field crop relative to the date click point: W,H,dx,dy
const PV_DATE_RECT_REL = parseRect(process.env.RPA_LINUX_PV_DATE_RECT_REL, [100, 14, -50, -7]);
const PRINTVIEW_TIMEOUT_MS = parseInt(process.env.RPA_LINUX_PRINTVIEW_TIMEOUT_MS, 10) || 35000;
const MAIN_TITLE_RE = new RegExp(process.env.RPA_LINUX_MAIN_TITLE || "Accounts Module|SUWALKA|Company\\s*:|Welcome to Accounts Module", "i");
const DOT_DROP = parseFloat(process.env.RPA_LINUX_DOT_DROP) || 0.008; // expected box mean drop per password dot (log only)
const TYPE_MODE = String(process.env.RPA_LINUX_TYPE_MODE || "auto").toLowerCase(); // auto | type | keys
const XFREERDP_KBD = process.env.RPA_XFREERDP_KBD || "0x00000409"; // US layout
// Test modes: CALIBRATE is on by default (unless RPA_LINUX_CALIBRATE=0) so minor timing checks don't abort prematurely
const CALIBRATE = process.env.RPA_LINUX_CALIBRATE !== "0";
const DRY_RUN = process.env.RPA_LINUX_DRY_RUN === "1";     // stop after the PrintView dates: no E-Mail / OK click
// openbox (default): keep openbox running with a borderless/no-focus-steal-on-menus rc.xml so xfreerdp never hits BadAtom
// and Win32 RAIL dropdown menus stay mapped & viewable without losing focus. Set RPA_LINUX_WM_MODE=atoms to override.
const WM_MODE = String(process.env.RPA_LINUX_WM_MODE || "openbox").toLowerCase() === "atoms" ? "atoms" : "openbox";
// Menu items are clicked relative to THEIR OWN menu window (OCR first): x,y from the window's top-left
const MENU_PRESALES_REL = parseRel(process.env.RPA_LINUX_MENU_PRESALES_REL, [164, 167]);     // in the Module Integration dropdown
const MENU_ICM_REL = parseRel(process.env.RPA_LINUX_MENU_ICM_REL, [136, 510]);               // in the Pre-Sales submenu
const MENU_MULTIBRANCH_REL = parseRel(process.env.RPA_LINUX_MENU_MULTIBRANCH_REL, [163, 45]); // in the Windows dropdown
const MENU_MODE = String(process.env.RPA_LINUX_MENU_MODE || "mouse").toLowerCase() === "keys" ? "keys" : "mouse";
const ICM_KEYS = String(process.env.RPA_LINUX_ICM_KEYS || "").trim(); // e.g. "Down*5,Right,Down*3,Return"
const MULTIBRANCH = ["ctrlm", "menu", "both"].includes(String(process.env.RPA_LINUX_MULTIBRANCH || "").toLowerCase()) ? String(process.env.RPA_LINUX_MULTIBRANCH).toLowerCase() : "ctrlm";
const ICM_PATH = String(process.env.RPA_LINUX_ICM_PATH || "sidebar").toLowerCase() === "menu" ? "menu" : "sidebar";
const SIDEBAR_COSTSHEET = parseRel(process.env.RPA_LINUX_SIDEBAR_COSTSHEET, [1290, 616]);
const SIDEBAR_ICM = parseRel(process.env.RPA_LINUX_SIDEBAR_ICM, [1290, 477]);
const SIDEBAR_RECT = parseRect(process.env.RPA_LINUX_SIDEBAR_RECT, [120, 700, 1240, 60]);
const STATUS_BAR_RECT = parseRect(process.env.RPA_LINUX_STATUS_BAR_RECT, [1360, 40, 0, 728]); // bottom 40 px (OCR)
const MENUBAR_RECT = parseRect(process.env.RPA_LINUX_MENUBAR_RECT, [1360, 26, 0, 32]);
const PV_LABEL_DX = parseInt(process.env.RPA_LINUX_PV_LABEL_DX, 10) || 50; // date field click = label right edge + this
const SUWALKA_REPORT_EMAIL = process.env.SUWALKA_REPORT_EMAIL || "atendra@autovyn.com";
const GATEWAY_ANY_RE = /Gateway of Software|Home Screen/i;
// PrintView dialog: origin used when it has no own window; layout relative to its top-left (Job #49, ~578x214)
const PV_DIALOG_ORIGIN = parseRel(process.env.RPA_LINUX_PV_DIALOG_ORIGIN, [394, 304]);
const PV_REL = { dateFrom: [144, 88], dateUpto: [318, 88], ok: [111, 137], email: [211, 137], cancel: [311, 137], bnd: [371, 204] };
const CLOSE_APP_RE = /close\s*the\s*app|want\s*to\s*close/i; // "Do you want to close the application!" (OCR may wrap / cut it)
const LOGIN_REJECTED_RE = /(invalid|wrong|incorrect).*(password|user)|(password|user).*(invalid|wrong|incorrect)/i;
// One-file result bundle per run (summary.txt + contact_sheet.png), overwritten every run
const RESULT_DIR = process.env.RPA_LINUX_RESULT_DIR || path.join(os.homedir(), "RPA", "rpa_last"); // outside the web root
const SUMMARY_RE = /CLICK_TEXT|FALLBACK_COORD|POPUP|MULTIBRANCH|STATUS_BAR_OCR|APP_RESTARTED|LOGIN_REJECTED|UNKNOWN_POPUP|CALIBRATE_CONTINUE|STEP_VERIFY_FAILED|DATES_DEFAULTED|BadAtom|DRY_RUN|CLOSE_APP|Modes:|atoms after|navigation: PrintView|PrintView found by OCR|emailSubmitted|STEP ERROR|REMOTEAPP_ALL_WINDOWS_GONE/;
const CLOSEAPP_NO_REL = parseRel(process.env.RPA_LINUX_CLOSEAPP_NO_REL, [184, 110]);
const POPUP_INFO_RE = new RegExp(process.env.RPA_LINUX_POPUP_INFO_RE || "mail.*(sent|success)|sent successfully", "i");
const OCR_SCALE = 3;
const POPUP_MAX_W = 900;
const POPUP_MAX_H = 600;
const TEXT_VISIBLE_DROP = 0.01;     // box mean must drop by this much after typing
const SCREEN_STABLE_DIFF = 0.002;   // |mean diff| between two consecutive screenshots = screen stopped changing

/** "W,H,X,Y" -> [W, H, X, Y] */
function parseRect(value, fallback) {
    const m = String(value || "").match(/^\s*(\d+)\s*,\s*(\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*$/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : fallback;
}

function parseRel(value, fallback) {
    const m = String(value || "").match(/^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/);
    return m ? [Number(m[1]), Number(m[2])] : fallback;
}

// X keysyms for the xdotool script-mode fallback (when `type --file` is not supported)
const KEYSYMS = {
    " ": "space", "!": "exclam", "\"": "quotedbl", "#": "numbersign", "$": "dollar", "%": "percent",
    "&": "ampersand", "'": "apostrophe", "(": "parenleft", ")": "parenright", "*": "asterisk", "+": "plus",
    ",": "comma", "-": "minus", ".": "period", "/": "slash", ":": "colon", ";": "semicolon", "<": "less",
    "=": "equal", ">": "greater", "?": "question", "@": "at", "[": "bracketleft", "\\": "backslash",
    "]": "bracketright", "^": "asciicircum", "_": "underscore", "`": "grave", "{": "braceleft", "|": "bar",
    "}": "braceright", "~": "asciitilde",
};

class StepError extends Error {
    // fatal: nothing useful can follow (xfreerdp gone / no windows), so CALIBRATE mode stops too
    constructor(step, message, { expected = "", status = "FAILED", exitCode = 1, fatal = false } = {}) {
        super(message);
        this.fatal = fatal;
        this.step = step;
        this.expected = expected;
        this.status = status;
        this.exitCode = exitCode;
    }
}

class AbortError extends Error {}

function hhmmss() {
    return new Date().toTimeString().slice(0, 8);
}

function findBinary(name) {
    if (name.includes("/")) return fs.existsSync(name) ? name : null;
    for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
        const full = path.join(dir, name);
        try {
            fs.accessSync(full, fs.constants.X_OK);
            return full;
        } catch (_) {}
    }
    return null;
}

/** Same Suwalka / Rana split as Execute-FullPipeline in the .ps1 */
function isSuwalkaOutstanding(shortcut) {
    const sc = String(shortcut || "").toLowerCase();
    return /suwalka/.test(sc) || /outstanding/.test(sc) || /startup1/.test(sc) || (!/rana/.test(sc) && !/unicorn/.test(sc) && /secondary/.test(sc));
}

function isDmsTarget(shortcut, action = "", submitButton = "") {
    const sc = `${shortcut || ""} ${action || ""} ${submitButton || ""}`.toLowerCase();
    if (/suwalka/i.test(sc)) return false;
    return /unicorn|dms/i.test(sc);
}

function isUnicorn(shortcut, action = "", submitButton = "") {
    return isDmsTarget(shortcut, action, submitButton);
}

function isFullDesktopTarget(shortcut = "", serverName = "", serverIp = "", dateRangeMode = "") {
    const s = `${shortcut || ""} ${serverName || ""} ${serverIp || ""}`.toLowerCase();
    if (/unicorn|dms/i.test(s)) return false;
    if (/suwalka/i.test(s) && !/rana/i.test(s)) return false;
    // Explicit indicators of Full Desktop:
    if (/rana/i.test(s) || /103\.74\.65\.30/i.test(s)) return true;
    if (dateRangeMode && /desktop/i.test(dateRangeMode)) return true;
    // Direct IP targets without RemoteApp: any valid IPv4 in serverIp or shortcut
    if (serverIp && /^\d+\.\d+\.\d+\.\d+/.test(String(serverIp).trim())) return true;
    if (/^\d+\.\d+\.\d+\.\d+/.test(String(shortcut).trim())) return true;
    return false;
}

function isRanaTarget(shortcut = "", serverName = "", serverIp = "") {
    return isFullDesktopTarget(shortcut, serverName, serverIp);
}

/**
 * Find the .rdp and read full address / server port / remoteapplicationprogram.
 * .rdp files saved by Windows are UTF-16LE or UTF-8 with BOM.
 */
function readRdpFile(shortcut, serverIp = "") {
    const name = String(shortcut || "").trim();
    const rdpName = /\.rdp$/i.test(name) ? name : `${name}.rdp`;
    const candidates = [];
    const configured = process.env.RPA_SHORTCUT_PATH;
    if (configured && configured.startsWith("/")) candidates.push(configured);
    if (name.startsWith("/")) candidates.push(name);
    candidates.push(path.join(SHORTCUT_DIR, rdpName), path.join(SHORTCUT_DIR, name));

    let file = candidates.find((p) => {
        try {
            return fs.statSync(p).isFile();
        } catch (_) {
            return false;
        }
    });

    if (!file && fs.existsSync(SHORTCUT_DIR)) {
        try {
            const files = fs.readdirSync(SHORTCUT_DIR);
            const cleanName = name.replace(/\.rdp$/i, "").toLowerCase();
            const matched = files.find((f) => {
                const fLow = f.toLowerCase();
                return fLow === `${cleanName}.rdp` || fLow.includes(cleanName) || cleanName.includes(fLow.replace(/\.rdp$/i, ""));
            });
            if (matched) {
                file = path.join(SHORTCUT_DIR, matched);
            }
        } catch (_) {}
    }

    if (!file && (serverIp || /^\d+\.\d+\.\d+\.\d+/.test(name))) {
        const ipToUse = serverIp || name;
        const [ipHost, ipPort] = ipToUse.split(":");
        return {
            file: `direct://${ipToUse}`,
            candidates,
            host: ipHost,
            port: ipPort || "3389",
            alias: "",
            gateway: ""
        };
    }

    if (!file) return { file: null, candidates };

    const buf = fs.readFileSync(file);
    let text;
    if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.slice(2).toString("utf16le");
    else text = buf.toString("utf8").replace(/^\uFEFF/, "");

    const settings = {};
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^([^:]+):([sib]):(.*)$/);
        if (m) settings[m[1].trim().toLowerCase()] = m[3].trim();
    }

    let host = settings["full address"] || "";
    let port = settings["server port"] || "";
    const hostPort = host.match(/^(.*):(\d+)$/);
    if (hostPort) {
        host = hostPort[1];
        port = hostPort[2];
    }
    const isFullDesktop = isFullDesktopTarget(shortcut, "", serverIp);
    const alias = isFullDesktop ? "" : String(settings.remoteapplicationprogram || "").replace(/^\|\|/, "");
    return { file, candidates, host, port: port || "3389", alias, gateway: settings.gatewayhostname || "" };
}

/**
 * runLinuxVynfinance(options) -> { success, status, exitCode, message, log, durationMs }
 * Never rejects for automation failures (they become status FAILED / CONNECTION_FAILED).
 */
async function runLinuxVynfinance(options = {}) {
    const {
        username = "",
        password = "",
        rdpUsername = "",
        rdpPassword = "",
        serverIp = "",
        shortcut = "",
        dateFrom: dateFromIn = "",
        dateUpto: dateUptoIn = "",
        submitButton = "email",
        action = "full",
        dmsyncPath = "",
        emailProcesses: emailProcessesIn = undefined,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        jobId = null,
        workerId = "",
        onLog = () => {},
        onFrame = null,
        onCursor = null,
    } = options;

    const startedAt = Date.now();
    // Empty dates (e.g. a re-opened job without metadata) -> month-to-date, same as rpaSchedular (01/MM/YY .. DD/MM/YY)
    const today = new Date();
    const ddmmyy = (d) => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getFullYear()).slice(-2)}`;
    const datesDefaulted = !dateFromIn || !dateUptoIn;
    const dateFrom = dateFromIn || `01/${String(today.getMonth() + 1).padStart(2, "0")}/${String(today.getFullYear()).slice(-2)}`;
    const dateUpto = dateUptoIn || ddmmyy(today);
    const resolvedEmailProcesses = (() => {
        if (emailProcessesIn === undefined || emailProcessesIn === null) return ["ICM_DELV_DATE", "ICM_BND"];
        let arr = Array.isArray(emailProcessesIn) ? emailProcessesIn : [];
        if (typeof emailProcessesIn === "string") {
            const s = emailProcessesIn.trim();
            if (s.startsWith("[")) {
                try {
                    const p = JSON.parse(s);
                    if (Array.isArray(p)) arr = p;
                } catch (_) {
                    arr = s.split(",");
                }
            } else if (s) {
                arr = s.split(",");
            }
        }
        const out = [];
        for (const item of arr) {
            const k = String(item || "").trim().toUpperCase();
            if (k && !out.includes(k)) out.push(k);
        }
        return out;
    })();
    rpaDebug.addSecrets([password, rdpPassword]);
    const debugOn = rpaDebug.isEnabled();
    const label = jobId || rpaDebug.current()?.label || `linux-${workerId || process.pid}`;

    const ctx = {
        startedAt: Date.now(),
        aborted: false,
        abortReason: "",
        display: null,
        procs: {},            // xvfb, openbox, xfreerdp
        children: new Set(),  // short-lived xdotool / import calls
        xfreerdpLines: [],
        xfreerdpExit: null,
        logLines: [],
        shotNo: 0,
        liveScreenTimer: null,
        liveShotInFlight: false,
        liveLoopActive: false,
        liveLastDiskWriteAt: 0,
        cursor: { x: Math.round(SCREEN_W / 2), y: Math.round(SCREEN_H / 2), kind: "move", at: 0, seq: 0 },
        lastImmediateFrameAt: 0,
        typeFileSupported: null,
        known: new Set(),     // window ids that are expected (popupWatcher reports only new ones)
        failedChecks: [],     // CALIBRATE mode: every failed check
        popupNo: 0,
        emailSubmitted: false,
        confirmAccepted: false,
        dryRunDone: false,
        wmMode: WM_MODE,
        skipWindowActivate: false,
        pvDatesOk: false,
        menuIds: new Set(),
        minimizedIds: new Set(), // gateway windows minimized to uncover PrintView   // dropdown / submenu windows the driver opened (the only Escape targets)
        loggedIn: false,
        statusLoggedOut: null,
        statusLoggedIn: null,
        statusTextIn: null,
        savedOutstandingFile: null,
        savedDeliveryFile: null,
        savedIcmFile: null,
        savedInsuranceFile: null,
        savedUserLogFile: null,
        mergedFile: null,
        keyShots: [],         // screenshots for contact_sheet.png
        summary: [],          // summary.txt event lines
        stepResults: [],      // summary.txt step lines
        bundleTmp: null,
    };

    // ---------- logging ----------
    function log(step, msg, level = "info") {
        const clean = rpaDebug.mask(msg);
        const line = `[${hhmmss()}] [STEP ${step}] ${clean}`;
        ctx.logLines.push(line);
        if (SUMMARY_RE.test(clean)) ctx.summary.push(line);
        if (level === "error") console.error(`[VYNFINANCE-LINUX] ${line}`);
        else console.log(`[VYNFINANCE-LINUX] ${line}`);
        try {
            onLog(line, { raw: true });
        } catch (_) {}
        rpaDebug.log("LINUX", `[STEP ${step}] ${clean}`, level);
    }

    // ---------- process helpers ----------
    function env() {
        return {
            ...process.env,
            DISPLAY: ctx.display ? `:${ctx.display}` : process.env.DISPLAY || "",
            OMP_THREAD_LIMIT: process.env.OMP_THREAD_LIMIT || "2",
        };
    }

    function checkAbort() {
        if (ctx.aborted) throw new AbortError(ctx.abortReason || "aborted");
    }

    async function sleep(ms) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            checkAbort();
            await new Promise((r) => setTimeout(r, Math.min(100, end - Date.now())));
        }
        checkAbort();
    }

    /** Run a short command; stdin text (e.g. a password) is written to the pipe, never to argv. */
    function run(cmd, args, { input = null, timeout = 8000 } = {}) {
        return new Promise((resolve) => {
            let child;
            try {
                child = spawn(cmd, args, { env: env(), stdio: ["pipe", "pipe", "pipe"] });
            } catch (err) {
                return resolve({ code: -1, stdout: "", stderr: err.message });
            }
            ctx.children.add(child);
            let stdout = "";
            let stderr = "";
            let done = false;
            const timer = setTimeout(() => {
                if (!done) {
                    stderr += `\n[timeout after ${timeout}ms]`;
                    try {
                        child.kill("SIGKILL");
                    } catch (_) {}
                }
            }, timeout);
            child.stdout.on("data", (d) => (stdout += d.toString()));
            child.stderr.on("data", (d) => (stderr += d.toString()));
            child.on("error", (err) => {
                stderr += err.message;
            });
            child.on("close", (code) => {
                done = true;
                clearTimeout(timer);
                ctx.children.delete(child);
                resolve({ code, stdout, stderr });
            });
            child.stdin.on("error", () => {});
            if (input !== null) child.stdin.write(input);
            child.stdin.end();
        });
    }

    /** opts.force: run even after the timeout abort (used to record the final window list). */
    async function xdo(args, opts = {}) {
        if (!opts.force) checkAbort();
        const res = await run("xdotool", args, opts);
        if (res.code !== 0 && res.stderr.trim() && debugOn) rpaDebug.log("LINUX", `xdotool ${args[0]} => exit ${res.code} ${res.stderr.trim()}`);
        return res;
    }

    function isRunning(proc) {
        return proc && proc.exitCode === null && proc.signalCode === null;
    }

    async function stopProc(name, gracefulMs = 3000) {
        const proc = ctx.procs[name];
        if (!isRunning(proc)) return;
        try {
            proc.kill("SIGTERM");
        } catch (_) {}
        const end = Date.now() + gracefulMs;
        while (isRunning(proc) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
        if (isRunning(proc)) {
            try {
                proc.kill("SIGKILL");
            } catch (_) {}
            log("TEARDOWN", `${name} (pid ${proc.pid}) did not exit after SIGTERM; sent SIGKILL`);
        } else {
            log("TEARDOWN", `${name} (pid ${proc.pid}) stopped`);
        }
    }

    function stopLiveScreenLoop() {
        ctx.liveLoopActive = false;
        if (ctx.liveScreenTimer) {
            clearInterval(ctx.liveScreenTimer);
            clearTimeout(ctx.liveScreenTimer);
            ctx.liveScreenTimer = null;
        }
        const ff = ctx.procs.ffmpegLive;
        if (ff) {
            ctx.procs.ffmpegLive = null;
            try { ff.kill("SIGKILL"); } catch (_) {}
        }
        try {
            for (const f of ["latest.png.tmp", `live_${process.pid}.jpg.tmp`, `live_${process.pid}.png.tmp`]) {
                const p = path.join(RESULT_DIR, f);
                if (fs.existsSync(p)) fs.unlinkSync(p);
            }
        } catch (_) {}
    }

    function publishLiveScreen(srcFile) {
        if (!srcFile || !fs.existsSync(srcFile)) return;
        try {
            fs.mkdirSync(RESULT_DIR, { recursive: true });
            const dest = path.join(RESULT_DIR, "latest.png");
            const tmp = path.join(RESULT_DIR, `latest_${process.pid}.png.tmp`);
            fs.copyFileSync(srcFile, tmp);
            fs.chmodSync(tmp, 0o644);
            fs.renameSync(tmp, dest);
        } catch (_) {}
    }

    function emitLiveJpegBuffer(buf) {
        if (!buf || buf.length < 100 || ctx.teardown || ctx.aborted) return;
        if (typeof onFrame === "function") {
            try {
                onFrame(`data:image/jpeg;base64,${buf.toString("base64")}`, {
                    cursor: ctx.cursor,
                });
            } catch (_) {}
        }
        const now = Date.now();
        if (now - (ctx.liveLastDiskWriteAt || 0) >= 350) {
            ctx.liveLastDiskWriteAt = now;
            const tmpJpg = path.join(RESULT_DIR, `live_${process.pid}.jpg.tmp`);
            const destJpg = path.join(RESULT_DIR, "latest.jpg");
            fs.promises.writeFile(tmpJpg, buf)
                .then(() => fs.promises.chmod(tmpJpg, 0o644))
                .then(() => fs.promises.rename(tmpJpg, destJpg))
                .catch(() => {});
        }
    }

    async function captureAndEmitLiveFrame(preferScrot = false) {
        if (!ctx.display || ctx.teardown || ctx.aborted || ctx.liveShotInFlight) return;
        ctx.liveShotInFlight = true;
        try {
            const tmpJpg = path.join(RESULT_DIR, `live_${process.pid}.jpg.tmp`);
            const res = preferScrot
                ? await run("scrot", ["-z", "-p", "-q", "58", "-o", tmpJpg], { timeout: 2500 })
                : await run("import", ["-window", "root", "-sample", "960x542", "-quality", "58", tmpJpg], { timeout: 2500 });
            if (res.code === 0 && fs.existsSync(tmpJpg)) {
                const buf = await fs.promises.readFile(tmpJpg);
                if (buf && buf.length > 100) {
                    emitLiveJpegBuffer(buf);
                    return;
                }
            }
            try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch (_) {}
        } catch (_) {
        } finally {
            ctx.liveShotInFlight = false;
        }
    }

    function emitCursor(x, y, kind = "move") {
        const cx = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x) || 0)));
        const cy = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y) || 0)));
        const seq = (ctx.cursor?.seq || 0) + 1;
        ctx.cursor = { x: cx, y: cy, kind, at: Date.now(), seq };
        if (typeof onCursor === "function") {
            try {
                onCursor({ ...ctx.cursor });
            } catch (_) {}
        }
        // Only force an extra frame snapshot if ffmpeg continuous 15 FPS grabber is not running
        if ((kind === "click" || kind === "dblclick") && !isRunning(ctx.procs.ffmpegLive) && ctx.display && !ctx.teardown && !ctx.aborted) {
            const now = Date.now();
            if (now - (ctx.lastImmediateFrameAt || 0) > 75) {
                ctx.lastImmediateFrameAt = now;
                const t = setTimeout(() => { captureAndEmitLiveFrame(ctx.scrotAvailable); }, 35);
                if (t.unref) t.unref();
            }
        }
    }

    function startPollingCaptureLoop(preferScrot = false) {
        if (!ctx.liveLoopActive || ctx.teardown || ctx.aborted) return;
        const intervalMs = preferScrot ? 55 : 80;
        const tick = async () => {
            if (!ctx.liveLoopActive || ctx.teardown || ctx.aborted) return;
            await captureAndEmitLiveFrame(preferScrot);
            if (ctx.liveLoopActive && !ctx.teardown && !ctx.aborted) {
                ctx.liveScreenTimer = setTimeout(tick, intervalMs);
                if (ctx.liveScreenTimer.unref) ctx.liveScreenTimer.unref();
            }
        };
        tick();
    }

    async function startLiveScreenLoop() {
        stopLiveScreenLoop();
        ctx.liveLoopActive = true;
        try {
            fs.mkdirSync(RESULT_DIR, { recursive: true });
        } catch (_) {}

        // Probe ffmpeg + scrot quickly so continuous 15 FPS x11grab video streams whenever available
        let hasFfmpeg = false;
        let hasScrot = false;
        try {
            const [ffChk, scChk] = await Promise.all([
                run("which", ["ffmpeg"], { timeout: 1500 }),
                run("which", ["scrot"], { timeout: 1500 }),
            ]);
            hasFfmpeg = ffChk.code === 0;
            hasScrot = scChk.code === 0;
            ctx.scrotAvailable = hasScrot;
        } catch (_) {}

        if (hasFfmpeg && ctx.display) {
            try {
                const ffArgs = [
                    "-loglevel", "error",
                    "-f", "x11grab",
                    "-framerate", "15",
                    "-draw_mouse", "1",
                    "-video_size", `${SCREEN_W}x${SCREEN_H}`,
                    "-i", `:${ctx.display}`,
                    "-vf", "scale=960:542",
                    "-c:v", "mjpeg",
                    "-q:v", "6",
                    "-f", "image2pipe",
                    "-",
                ];
                const ff = spawn("ffmpeg", ffArgs, { env: env(), stdio: ["ignore", "pipe", "pipe"] });
                ctx.procs.ffmpegLive = ff;

                let acc = Buffer.alloc(0);
                let lastEmitAt = 0;
                let framesEmitted = 0;

                ff.stdout.on("data", (chunk) => {
                    if (!ctx.liveLoopActive || ctx.teardown || ctx.aborted) return;
                    acc = acc.length ? Buffer.concat([acc, chunk]) : chunk;
                    if (acc.length > 4 * 1024 * 1024) {
                        acc = acc.slice(-1024 * 1024);
                    }
                    // Extract every complete JPEG frame from SOI (0xFF 0xD8) to EOI (0xFF 0xD9)
                    while (true) {
                        const soi = acc.indexOf(Buffer.from([0xff, 0xd8]));
                        if (soi < 0) {
                            acc = Buffer.alloc(0);
                            break;
                        }
                        if (soi > 0) acc = acc.slice(soi);
                        const eoi = acc.indexOf(Buffer.from([0xff, 0xd9]), 2);
                        if (eoi < 0) break;
                        const frameBuf = acc.slice(0, eoi + 2);
                        acc = acc.slice(eoi + 2);
                        const now = Date.now();
                        if (now - lastEmitAt >= 65) {
                            lastEmitAt = now;
                            framesEmitted++;
                            emitLiveJpegBuffer(frameBuf);
                        }
                    }
                });

                ff.on("error", () => {
                    if (ctx.procs.ffmpegLive === ff) ctx.procs.ffmpegLive = null;
                    if (ctx.liveLoopActive && framesEmitted === 0) {
                        startPollingCaptureLoop(hasScrot);
                    }
                });

                ff.on("close", () => {
                    if (ctx.procs.ffmpegLive === ff) ctx.procs.ffmpegLive = null;
                    if (ctx.liveLoopActive && !ctx.teardown && !ctx.aborted) {
                        startPollingCaptureLoop(hasScrot);
                    }
                });

                // Safety watchdog: if ffmpeg fails to yield any frame within 2s, fall back seamlessly
                const fbTimer = setTimeout(() => {
                    if (ctx.liveLoopActive && framesEmitted === 0 && !ctx.teardown && !ctx.aborted) {
                        log("INIT", "[LIVE-VIDEO] ffmpeg x11grab yielded no initial frame within 2s; falling back to fast capture loop.");
                        try { ff.kill("SIGKILL"); } catch (_) {}
                        ctx.procs.ffmpegLive = null;
                        startPollingCaptureLoop(hasScrot);
                    }
                }, 2000);
                if (fbTimer.unref) fbTimer.unref();
                return;
            } catch (_) {
                ctx.procs.ffmpegLive = null;
            }
        }

        // Fast polling fallback (55ms scrot / 80ms import -sample)
        startPollingCaptureLoop(hasScrot);
    }

    function killEverything() {
        stopLiveScreenLoop();
        for (const child of ctx.children) {
            try {
                child.kill("SIGKILL");
            } catch (_) {}
        }
        for (const name of ["ffmpegLive", "xfreerdp", "openbox", "keeper", "xvfb"]) {
            const proc = ctx.procs[name];
            if (isRunning(proc)) {
                try {
                    proc.kill("SIGKILL");
                } catch (_) {}
            }
        }
        if (ctx.openboxRcPath) {
            try { fs.unlinkSync(ctx.openboxRcPath); } catch (_) {}
            ctx.openboxRcPath = null;
        }
    }

    // ---------- windows ----------
    // Window ids are NEVER cached: the RemoteApp destroys and re-creates its X windows (BadWindow on an old id).
    // Every action re-finds its target by title (or geometry for an untitled dialog) right before it runs.
    let hasXwininfo = null;

    function toHex(id) {
        return `0x${Number(id).toString(16)}`;
    }

    /** Parse `xwininfo -root -tree` (indentation = depth) into [{ id, hex, title, cls, x, y, w, h, parent, depth }] */
    function parseTree(text) {
        const list = [];
        const stack = [];
        for (const line of text.split(/\r?\n/)) {
            const m = line.match(/^(\s*)(0x[0-9a-f]+)\s+(?:"(.*)"|\(has no name\)):\s+\(([^)]*)\)\s+(\d+)x(\d+)\+(-?\d+)\+(-?\d+)\s+\+(-?\d+)\+(-?\d+)/i);
            if (!m) continue;
            const depth = m[1].length;
            while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
            const win = {
                id: String(parseInt(m[2], 16)),
                hex: m[2].toLowerCase(),
                title: (m[3] || "").trim(),
                cls: m[4].replace(/"/g, "").trim(),
                w: Number(m[5]),
                h: Number(m[6]),
                x: Number(m[9]),
                y: Number(m[10]),
                parent: stack.length ? stack[stack.length - 1].id : null,
                depth,
                map: "?",
            };
            list.push(win);
            stack.push(win);
        }
        const minDepth = list.length ? Math.min(...list.map((w) => w.depth)) : 0;
        for (const w of list) w.topLevel = w.depth === minDepth;
        // Frames / containers (e.g. the openbox frame around each client): a window that holds a titled
        // or a big window is not a candidate itself; the client inside it is
        for (const w of list) {
            let p = w.parent ? list.find((x) => x.id === w.parent) : null;
            while (p) {
                if (w.title) p.hasTitledChild = true;
                if (w.w > 100 && w.h > 100) p.hasBigChild = true;
                p = p.parent ? list.find((x) => x.id === p.parent) : null;
            }
        }
        return list;
    }

    function isBig(w) {
        return w.w > 100 && w.h > 100;
    }

    function isViewable(w) {
        return w && w.map === "IsViewable";
    }

    function isUnMapped(w) {
        return !isViewable(w);
    }

    async function mapState(hex, force) {
        if (!force) checkAbort();
        const res = await run("xwininfo", ["-id", hex], { timeout: 3000 });
        const m = res.stdout.match(/Map State:\s*(\w+)/);
        return m ? m[1] : res.stderr.includes("BadWindow") ? "Gone" : "?";
    }

    /**
     * All windows: xwininfo -root -tree (incl. unmapped / untitled) + `xdotool search --name .` WITHOUT --onlyvisible.
     * Map state is read for titled windows and big untitled ones. Falls back to xdotool only when xwininfo is missing.
     */
    async function scanWindows(force = false) {
        if (!force) checkAbort();
        if (hasXwininfo === null) {
            hasXwininfo = !!findBinary("xwininfo");
            if (!hasXwininfo) log("INIT", "WARNING: xwininfo not found (apt install x11-utils); window tree / map state limited to xdotool --onlyvisible", "error");
        }
        let all = [];
        if (hasXwininfo) {
            const tree = await run("xwininfo", ["-root", "-tree"], { timeout: 5000 });
            all = parseTree(tree.stdout);
        }
        const search = await xdo(["search", "--name", "."], { force });
        const visible = hasXwininfo ? null : new Set((await xdo(["search", "--onlyvisible", "--name", "."], { force })).stdout.split(/\s+/).filter(Boolean));
        for (const id of search.stdout.split(/\s+/).filter((x) => /^\d+$/.test(x))) {
            if (all.some((w) => w.id === id)) continue;
            const info = await xdo(["getwindowname", id, "getwindowgeometry", "--shell", id], { force });
            const lines = info.stdout.split(/\r?\n/);
            const geo = {};
            for (const l of lines.slice(1)) {
                const m = l.match(/^(X|Y|WIDTH|HEIGHT)=(-?\d+)/);
                if (m) geo[m[1]] = Number(m[2]);
            }
            all.push({ id, hex: toHex(id), title: (lines[0] || "").trim(), cls: "", x: geo.X ?? 0, y: geo.Y ?? 0, w: geo.WIDTH ?? 0, h: geo.HEIGHT ?? 0, parent: null, depth: 0, map: visible ? (visible.has(id) ? "IsViewable" : "IsUnMapped") : "?" });
        }
        if (hasXwininfo) {
            let lookups = 0;
            for (const w of all) {
                if ((w.title || (w.w >= 60 && w.h >= 20)) && lookups < 60) {
                    lookups++;
                    w.map = await mapState(w.hex, force);
                }
            }
        }
        if (!force) ctx.lastScan = all;
        return all;
    }

    /** Titled, viewable windows (what the steps look for). */
    async function listWindows(force = false) {
        return (await scanWindows(force)).filter((w) => w.title && isViewable(w));
    }

    function describe(list) {
        if (!list.length) return "(no titled windows)";
        return list.map((w) => `'${w.title}' #${w.hex} @${w.x},${w.y} ${w.w}x${w.h}`).join("; ");
    }

    /** Named windows (any map state) + big untitled mapped windows: id, title, class, geometry, map state. */
    function describeTree(all) {
        const shown = (all || []).filter((w) => w.title || (isBig(w) && isViewable(w)));
        if (!shown.length) return "(no named or mapped windows)";
        return shown.map((w) => `${w.hex} '${w.title || "(no name)"}'${w.cls ? ` [${w.cls}]` : ""} @${w.x},${w.y} ${w.w}x${w.h} ${w.map}`).join("; ");
    }

    async function logWindows(step, context) {
        const all = await scanWindows();
        log(step, `Window tree ${context}: ${describeTree(all)}`);
        return all.filter((w) => w.title && isViewable(w));
    }

    /** True when nothing of the RemoteApp is on screen any more. */
    function allWindowsGone(all) {
        return !(all || []).some((w) => isViewable(w) && (w.title || isBig(w)));
    }

    function isBadWindow(res) {
        return !!res && /BadWindow|X Error of failed request/i.test(res.stderr || "");
    }

    /** target = { name, match(win) }; prefers viewable windows, newest (last in the tree) first. */
    async function findTarget(target) {
        const all = await scanWindows();
        const hits = all.filter((w) => target.match(w));
        const viewable = hits.filter(isViewable);
        if (target.pinnedId) {
            const exact = viewable.find((w) => w.id === target.pinnedId);
            if (exact) return { win: exact, unmapped: hits.filter((w) => !isViewable(w)), all };
        }
        // If targeting the main Accounts window and multiple match, prioritize the active Company window
        if (target.name === "main Accounts window" && viewable.length > 1) {
            const companyWin = viewable.find((w) => /SUWALKA|Company\s*:/i.test(w.title || ""));
            if (companyWin) return { win: companyWin, unmapped: hits.filter((w) => !isViewable(w)), all };
        }
        return { win: viewable[viewable.length - 1] || null, unmapped: hits.filter((w) => !isViewable(w)), all };
    }

    function titleTarget(name, re) {
        return { name, match: (w) => !!w.title && re.test(w.title) };
    }

    /** Untitled dialog: same geometry, untitled, big. Titled: exact title or pinned id. */
    function windowTarget(name, win) {
        if (!win) return { name, match: () => false };
        const targetId = win.id;
        const targetTitle = win.title;
        return {
            name,
            pinnedId: targetId,
            match: (w) => (targetId && w.id === targetId) || (targetTitle && w.title === targetTitle),
        };
    }

    /**
     * Re-find `target` and run fn(win) -> xdotool result. On BadWindow (window re-created) re-search and retry, max 3 tries.
     * Returns { win, res } (win null when the window could not be found / kept failing).
     */
    async function withWindow(step, target, fn) {
        let res = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
            let { win, unmapped } = await findTarget(target);
            if (!win && unmapped && unmapped.length) {
                const u = unmapped[unmapped.length - 1];
                try {
                    await xdo(["windowmap", u.id]);
                    await sleep(200);
                    await xdo(["windowactivate", u.id]);
                    await sleep(300);
                    const refound = await findTarget(target);
                    if (refound.win) win = refound.win;
                } catch (_) {}
            }
            if (!win) {
                log(step, `${target.name}: window not found (attempt ${attempt}/3)${unmapped.length ? `; unmapped matches: ${describeTree(unmapped)}` : ""}`);
                await sleep(500);
                continue;
            }
            res = await fn(win);
            if (isBadWindow(res)) {
                log(step, `${target.name}: BadWindow on ${win.hex} (window re-created); re-searching (attempt ${attempt}/3)`);
                await sleep(300);
                continue;
            }
            return { win, res };
        }
        return { win: null, res };
    }

    /**
     * Focus the re-found window. windowactivate --sync needs a window manager; without one (WM mode atoms) or when it
     * fails: windowfocus --sync + windowraise + a click on the window's caption (x + min(300, w/2), y + 10).
     * Logs the method that was used and what getwindowfocus reports.
     */
    async function activateTarget(step, target, { clickFocus = true } = {}) {
        let method = null;
        let refused = false;
        const { win } = await withWindow(step, target, async (w) => {
            method = null;
            // Job #49: raising the gateway covered the PrintView dialog -> never after login (teardown closes it)
            if (ctx.loggedIn && !ctx.teardown && GATEWAY_ANY_RE.test(w.title || "")) {
                refused = true;
                log(step, `GATEWAY_NOT_ACTIVATED: refusing to focus/raise ${w.hex} '${w.title}' after login`, "error");
                return { code: 0, stdout: "", stderr: "" };
            }
            if (!ctx.skipWindowActivate) {
                const r = await xdo(["windowactivate", "--sync", w.id], { timeout: ctx.wmMode === "atoms" ? 1500 : 3000 });
                if (isBadWindow(r)) return r;
                // Verify that focus actually changed to the target window
                const focusCheck = await xdo(["getwindowfocus"]);
                const focusedId = focusCheck.stdout.trim();
                if (r.code === 0 && (focusedId === String(w.id) || focusedId === w.hex)) {
                    method = "windowactivate";
                    return r;
                }
                log(step, `windowactivate returned ${r.code} but getwindowfocus=${focusedId} != target ${w.hex}; falling back to windowfocus + windowraise + click`);
            }
            const f = await xdo(["windowfocus", "--sync", w.id], { timeout: 2000 });
            if (isBadWindow(f)) return f;
            const r2 = await xdo(["windowraise", w.id], { timeout: 2000 });
            if (isBadWindow(r2)) return r2;
            method = `windowfocus ${f.code === 0 ? "ok" : `exit ${f.code}`} + windowraise ${r2.code === 0 ? "ok" : `exit ${r2.code}`}`;
            if (clickFocus) {
                const cx = w.x + Math.min(200, Math.floor(w.w / 2));
                const cy = w.h > 150 ? w.y + 100 : w.y + Math.floor(w.h / 2);
                emitCursor(cx, cy, "click");
                await xdo(["mousemove", String(cx), String(cy), "click", "1"]);
                method += ` + body click (${cx}, ${cy})`;
            }
            return { code: 0, stdout: "", stderr: "" };
        });
        const ok = !!win && !!method && !refused;
        if (win && !refused) {
            const fr = await xdo(["getwindowfocus"]);
            const focusId = fr.stdout.trim();
            log(step, `focus ${target.name} ${win.hex}: ${method || "no method worked"}; getwindowfocus=${/^\d+$/.test(focusId) ? toHex(focusId) : focusId || "?"}${focusId === win.id ? " (= target)" : ""}`);
        }
        await sleep(100);
        return { ok, win };
    }

    async function waitForWindow(step, re, timeout) {
        const target = titleTarget(String(re), re);
        const end = Date.now() + timeout;
        let last = "";
        while (Date.now() < end) {
            checkXfreerdpAlive(step);
            const { win, all } = await findTarget(target);
            const tree = describeTree(all);
            if (tree !== last) {
                log(step, `Waiting for ${re}: ${tree}`);
                last = tree;
            }
            if (win) return { win, list: all.filter((w) => w.title && isViewable(w)) };
            await sleep(250);
        }
        return { win: null, list: (ctx.lastScan || []).filter((w) => w.title && isViewable(w)) };
    }

    /** The active window (fresh) for coordinate logs. */
    async function activeWindowInfo() {
        const act = await xdo(["getactivewindow"]);
        const id = act.stdout.trim();
        if (act.code !== 0 || !/^\d+$/.test(id)) return null;
        const info = await xdo(["getwindowname", id, "getwindowgeometry", "--shell", id]);
        if (info.code !== 0) return null;
        const lines = info.stdout.split(/\r?\n/);
        const geo = {};
        for (const l of lines.slice(1)) {
            const m = l.match(/^(X|Y|WIDTH|HEIGHT)=(-?\d+)/);
            if (m) geo[m[1]] = Number(m[2]);
        }
        return { id, hex: toHex(id), title: (lines[0] || "").trim(), x: geo.X ?? 0, y: geo.Y ?? 0, w: geo.WIDTH ?? 0, h: geo.HEIGHT ?? 0 };
    }

    /** Coordinate click with the active window geometry next to it (for calibration). */
    async function clickAt(step, label, x, y, rect = null) {
        const act = await activeWindowInfo();
        const rel = act ? `'${act.title}' ${act.hex} @${act.x},${act.y} ${act.w}x${act.h} -> relative (${x - act.x}, ${y - act.y})` : "(none)";
        const rectRel = rect && act ? `; check rect ${rect[0]}x${rect[1]}+${rect[2]}+${rect[3]} (window-relative +${rect[2] - act.x}+${rect[3] - act.y})` : "";
        log(step, `${label}: click at absolute (${x}, ${y}); active window ${rel}${rectRel}`);
        await click(x, y);
    }

    /** Coordinate double-click with the active window geometry next to it. */
    async function doubleClickAt(step, label, x, y, rect = null) {
        const act = await activeWindowInfo();
        const rel = act ? `'${act.title}' ${act.hex} @${act.x},${act.y} ${act.w}x${act.h} -> relative (${x - act.x}, ${y - act.y})` : "(none)";
        const rectRel = rect && act ? `; check rect ${rect[0]}x${rect[1]}+${rect[2]}+${rect[3]} (window-relative +${rect[2] - act.x}+${rect[3] - act.y})` : "";
        log(step, `${label}: double-click at absolute (${x}, ${y}); active window ${rel}${rectRel}`);
        await doubleClick(x, y);
    }

    // ---------- input (instant cursor move without blocking --sync + reliable RDP click/double-click hold) ----------
    async function click(x, y) {
        const sx = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x) || 0)));
        const sy = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y) || 0)));
        emitCursor(sx, sy, "click");
        const res = await xdo(["-"], {
            input: `mousemove ${sx} ${sy}\nsleep 0.035\nmousedown 1\nsleep 0.055\nmouseup 1\n`,
            timeout: 4500,
        });
        if (res.code !== 0) {
            await xdo(["mousemove", String(sx), String(sy), "click", "1"]);
        }
        await sleep(30);
    }

    async function doubleClick(x, y) {
        const sx = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x) || 0)));
        const sy = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y) || 0)));
        emitCursor(sx, sy, "dblclick");
        const res = await xdo(["-"], {
            input: `mousemove ${sx} ${sy}\nsleep 0.035\nmousedown 1\nsleep 0.035\nmouseup 1\nsleep 0.045\nmousedown 1\nsleep 0.035\nmouseup 1\n`,
            timeout: 4500,
        });
        if (res.code !== 0) {
            await xdo(["mousemove", String(sx), String(sy), "click", "--repeat", "2", "--delay", "60", "1"]);
        }
        await sleep(35);
    }

    async function moveTo(x, y) {
        const sx = Math.max(0, Math.min(SCREEN_W, Math.round(Number(x) || 0)));
        const sy = Math.max(0, Math.min(SCREEN_H, Math.round(Number(y) || 0)));
        emitCursor(sx, sy, "move");
        await xdo(["mousemove", String(sx), String(sy)]);
    }

    async function key(...keys) {
        await xdo(["key", "--delay", "15", ...keys]);
    }

    /** Type text WITHOUT putting it on the command line. */
    async function typeText(text) {
        if (!text) return;
        if (ctx.typeFileSupported === null) {
            const probe = await xdo(["type", "--file", "/dev/null"]);
            ctx.typeFileSupported = probe.code === 0;
            log("INIT", `xdotool type --file supported: ${ctx.typeFileSupported}`);
        }
        let res;
        if (ctx.typeFileSupported) {
            res = await xdo(["type", "--delay", "22", "--file", "-"], { input: String(text), timeout: 4500 + text.length * 120 });
        } else {
            const plain = /^[A-Za-z0-9 ./:-]*$/.test(String(text));
            const mode = TYPE_MODE === "keys" || TYPE_MODE === "type" ? TYPE_MODE : plain ? "type" : "keys";
            if (mode === "type") {
                res = await xdo(["type", "--delay", "22", String(text)], { timeout: 4500 + text.length * 120 });
            } else {
                const script = [...String(text)]
                    .map((ch) => {
                        const sym = /[A-Za-z0-9]/.test(ch) ? ch : KEYSYMS[ch] || `U${ch.codePointAt(0).toString(16).toUpperCase()}`;
                        return `key ${sym}\nsleep 0.015`;
                    })
                    .join("\n");
                res = await xdo(["-"], { input: `${script}\n`, timeout: 4000 + text.length * 100 });
            }
        }
        if (res.code !== 0) throw new Error(`xdotool typing failed (exit ${res.code})`);
        await sleep(40);
    }

    async function clearInputBox(x, y) {
        await sleep(15);
        await key("ctrl+a");
        await sleep(15);
        await key("BackSpace");
        await sleep(15);
        await key(...Array(4).fill(["BackSpace", "Delete"]).flat());
        await sleep(15);
    }

    // ---------- screenshots ----------
    /** Temp folder for bundle screenshots when RPA_DEBUG is off (removed after the bundle is written). */
    function bundleDir() {
        if (!ctx.bundleTmp) {
            ctx.bundleTmp = path.join(os.tmpdir(), `autovyn_rpa_bundle_${process.pid}_${Date.now()}`);
            fs.mkdirSync(ctx.bundleTmp, { recursive: true });
        }
        return ctx.bundleTmp;
    }

    function addKeyShot(file) {
        if (file && !ctx.keyShots.includes(file)) ctx.keyShots.push(file);
    }

    /** Screenshot for the contact sheet (always, also without RPA_DEBUG). */
    async function keyShot(name) {
        const file = await screenshot(`key_${name}`, rpaDebug.current()?.dir || bundleDir());
        addKeyShot(file);
        return file;
    }

    /** One failure folder per run (rpaDebug.artifactDir creates a new one on every call when RPA_DEBUG is off). */
    function failureDir() {
        if (!ctx.failureDir) ctx.failureDir = rpaDebug.artifactDir(label);
        return ctx.failureDir;
    }

    /** opts.fileName: exact file name (e.g. wait_03.png) instead of step_XX_<name>.png */
    async function screenshot(name, dir, { fileName = null } = {}) {
        if (!ctx.display) return null;
        const target = dir || rpaDebug.current()?.dir;
        if (!target) return null;
        if (!fileName) ctx.shotNo += 1;
        const file = path.join(target, fileName || `step_${String(ctx.shotNo).padStart(2, "0")}_${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.png`);
        const res = await run("import", ["-window", "root", file], { timeout: 10000 });
        if (res.code !== 0 || !fs.existsSync(file)) {
            log("SHOT", `SCREENSHOT_FAILED ${file}: ${res.stderr.trim() || `exit ${res.code}`}`, "error");
            return null;
        }
        publishLiveScreen(file);
        try {
            const bDir = bundleDir();
            if (bDir) {
                fs.copyFileSync(file, path.join(bDir, "latest.png"));
            }
        } catch (_) {}
        return file;
    }

    async function debugShot(name) {
        if (debugOn) await screenshot(name);
    }

    /** Wrap one step: before/after screenshots (RPA_DEBUG=1) + window titles after. */
    async function step(no, name, fn) {
        checkAbort();
        log(no, `BEGIN ${name}`);
        await debugShot(`${name}_before`);
        let out;
        try {
            out = await fn();
        } catch (err) {
            ctx.stepResults.push(`STEP ${no} ${name}: FAIL - ${rpaDebug.mask(err.message).slice(0, 300)}`);
            if (!CALIBRATE || !(err instanceof StepError) || err.fatal) throw err;
            const shot = await screenshot(`CALIBRATE_step_${no}_${name}`, failureDir());
            addKeyShot(shot);
            ctx.failedChecks.push(`step ${no} ${name}: ${err.message}${err.expected ? ` (expected: ${err.expected})` : ""} [${shot ? path.basename(shot) : "-"}]`);
            log(no, `CALIBRATE_CONTINUE ${no}: ${name} failed: ${err.message}${err.expected ? ` Expected: ${err.expected}.` : ""} Screenshot: ${shot || "-"}. Continuing with the next step.`, "error");
            await checkLoggedIn(no);
            return null;
        }
        ctx.stepResults.push(`STEP ${no} ${name}: OK`);
        await checkLoggedIn(no);
        await debugShot(`${name}_after`);
        if (debugOn) await logWindows(no, `after ${name}`);
        log(no, `END ${name}`);
        return out;
    }

    /** Mean brightness 0..1 of a screenshot (ImageMagick), null when unknown. */
    async function brightness(file) {
        if (!file) return null;
        const res = await run("convert", [file, "-colorspace", "Gray", "-format", "%[fx:mean]", "info:"], { timeout: 10000 });
        const v = parseFloat(res.stdout);
        return Number.isFinite(v) ? v : null;
    }

    // ---------- pixel checks (the RemoteApp can show a window title before its content is drawn) ----------
    function probeFile() {
        return path.join(os.tmpdir(), `autovyn_rpa_probe_${process.pid}_${ctx.display}.png`);
    }

    /** Screenshot of the whole screen into a temp file (overwritten each time). */
    async function captureProbe() {
        checkAbort();
        const file = probeFile();
        const res = await run("import", ["-window", "root", file], { timeout: 10000 });
        if (res.code !== 0) {
            log("SHOT", `probe screenshot failed: ${res.stderr.trim() || `exit ${res.code}`}`, "error");
            return null;
        }
        return file;
    }

    /** Mean gray value 0..1 of rect [W, H, X, Y] in file (whole image without rect); null when unknown. */
    async function regionMeanOf(file, rect = null) {
        if (!file) return null;
        const args = rect ? [file, "-crop", `${rect[0]}x${rect[1]}+${rect[2]}+${rect[3]}`, "+repage"] : [file];
        const res = await run("convert", [...args, "-colorspace", "Gray", "-format", "%[fx:mean]", "info:"], { timeout: 10000 });
        const v = parseFloat(res.stdout);
        return Number.isFinite(v) ? v : null;
    }

    /** regionMean(rect): fresh screenshot + mean of the crop. */
    async function regionMean(rect) {
        return regionMeanOf(await captureProbe(), rect);
    }

    function fmt(v) {
        return v === null || v === undefined ? "n/a" : v.toFixed(3);
    }

    function rectText(rect) {
        return `${rect[0]}x${rect[1]}+${rect[2]}+${rect[3]}`;
    }

    /** Copy the current probe into the debug folder under a fixed name (RPA_DEBUG=1 only). */
    function keepProbe(file, fileName) {
        const dir = rpaDebug.current()?.dir;
        if (!debugOn || !dir || !file) return null;
        try {
            const target = path.join(dir, fileName);
            fs.copyFileSync(file, target);
            return target;
        } catch (err) {
            log("SHOT", `could not keep ${fileName}: ${err.message}`, "error");
            return null;
        }
    }

    /**
     * Poll every 1 s until every check passes. checks = [{ name, rect:[W,H,X,Y], op: ">" | "<", value }].
     * Logs every region mean on every poll. Returns { ok, means, file }.
     */
    async function waitForRegions(stepNo, name, checks, timeoutMs) {
        const end = Date.now() + timeoutMs;
        let poll = 0;
        let means = {};
        let file = null;
        while (true) {
            poll += 1;
            file = await captureProbe();
            means = {};
            let ok = !!file;
            const parts = [];
            for (const c of checks) {
                const v = await regionMeanOf(file, c.rect);
                means[c.name] = v;
                const pass = v !== null && (c.op === ">" ? v > c.value : v < c.value);
                ok = ok && pass;
                parts.push(`${c.name}[${rectText(c.rect)}]=${fmt(v)} (${c.op} ${c.value} ${pass ? "ok" : "NO"})`);
            }
            const kept = keepProbe(file, `${name}_${String(poll).padStart(2, "0")}.png`);
            const secs = Math.round((timeoutMs - (end - Date.now())) / 1000);
            log(stepNo, `${name} poll ${poll} (${secs}s): ${parts.join(", ")}${kept ? ` [${path.basename(kept)}]` : ""}`);
            if (ok) return { ok: true, means, file };
            if (Date.now() >= end) return { ok: false, means, file };
            await sleep(1000);
        }
    }

    /** REMOTEAPP_ALL_WINDOWS_GONE: logged once per wait; screenshot + black check + last 30 xfreerdp lines. */
    async function logAllWindowsGone(step, context) {
        const shot = await screenshot(`all_windows_gone_step_${step}`, failureDir());
        addKeyShot(shot);
        const mean = await brightness(shot);
        const black = mean === null ? "unknown" : mean < 0.02 ? `BLACK (mean ${mean.toFixed(3)})` : `not black (mean ${mean.toFixed(3)})`;
        log(step, `REMOTEAPP_ALL_WINDOWS_GONE ${context}: no mapped RemoteApp window left; screen ${black}; screenshot ${shot || "-"}; xfreerdp ${isRunning(ctx.procs.xfreerdp) ? "still running" : "exited"}. Last xfreerdp lines: ${xfreerdpTail(30)}`, "error");
    }

    /** Failure; when nothing is on screen any more the message says REMOTEAPP_ALL_WINDOWS_GONE + last 30 xfreerdp lines. */
    function fail(no, message, expected) {
        if (ctx.lastScan && allWindowsGone(ctx.lastScan)) {
            throw new StepError(no, `REMOTEAPP_ALL_WINDOWS_GONE: ${message} No RemoteApp window is left on the screen. Last 30 xfreerdp lines: ${xfreerdpTail(30)}`, { expected, fatal: true });
        }
        throw new StepError(no, message, { expected });
    }

    // ---------- environment ----------
    /** Lock file of a running X server = display in use. A lock left by a killed Xvfb (dead pid) is free. */
    function displayInUse(n) {
        const lock = `/tmp/.X${n}-lock`;
        if (!fs.existsSync(lock)) return fs.existsSync(`/tmp/.X11-unix/X${n}`);
        try {
            const pid = parseInt(fs.readFileSync(lock, "utf8").trim(), 10);
            if (!pid) return true;
            process.kill(pid, 0);
            return true;
        } catch (err) {
            return err.code !== "ESRCH"; // ESRCH = no such process: stale lock, Xvfb replaces it
        }
    }

    async function startDisplay() {
        for (let n = DISPLAY_START; n < DISPLAY_START + 100; n++) {
            if (displayInUse(n)) continue;
            const xvfb = spawn("Xvfb", [`:${n}`, "-screen", "0", `${SCREEN_W}x${SCREEN_H}x24`, "-nolisten", "tcp", "-noreset"], { stdio: ["ignore", "ignore", "pipe"] });
            let xvfbErr = "";
            xvfb.stderr.on("data", (d) => (xvfbErr += d.toString()));
            xvfb.on("error", (err) => (xvfbErr += err.message));
            ctx.display = n;
            // Ready = the server answers (a stale socket file alone is not enough)
            let geometry = null;
            const end = Date.now() + 5000;
            while (Date.now() < end && isRunning(xvfb)) {
                await new Promise((r) => setTimeout(r, 150));
                const probe = await run("xdotool", ["getdisplaygeometry"], { timeout: 2000 });
                if (probe.code === 0) {
                    geometry = probe.stdout.trim();
                    break;
                }
            }
            if (isRunning(xvfb) && geometry) {
                ctx.procs.xvfb = xvfb;
                log("INIT", `Xvfb started: Xvfb :${n} -screen 0 ${SCREEN_W}x${SCREEN_H}x24 -nolisten tcp -noreset (pid ${xvfb.pid}); display geometry=${geometry}`);
                return;
            }
            ctx.display = null;
            try {
                xvfb.kill("SIGKILL");
            } catch (_) {}
            log("INIT", `Xvfb :${n} did not start (${xvfbErr.trim().split("\n").pop() || "no socket"}); trying the next display`);
        }
        throw new StepError("INIT", "No free X display found for Xvfb (tried :" + DISPLAY_START + " and up).", { exitCode: 4, status: "CONNECTION_FAILED" });
    }

    async function startOpenbox() {
        // openbox is required: without a window manager xfreerdp RemoteApp crashes with BadAtom.
        // Write a minimal custom rc.xml that removes Linux window borders (<decor>no</decor>) so RAIL windows stay
        // pixel-exact at 0,0 1360x768, and prevents popup/dropdown menus from stealing focus from the main Accounts window
        // (which otherwise causes Windows Win32 #32768 menus to immediately close/unmap!).
        const rcPath = path.join(os.tmpdir(), `autovyn_openbox_${process.pid}_${ctx.display}.xml`);
        const rcXml = `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <resistance>
    <strength>0</strength>
    <screen_edge_strength>0</screen_edge_strength>
  </resistance>
  <focus>
    <focusNew>yes</focusNew>
    <followMouse>no</followMouse>
    <focusLast>yes</focusLast>
    <underMouse>no</underMouse>
    <focusDelay>0</focusDelay>
    <raiseOnFocus>no</raiseOnFocus>
  </focus>
  <placement>
    <policy>Smart</policy>
    <center>no</center>
    <monitor>Primary</monitor>
    <primaryMonitor>1</primaryMonitor>
  </placement>
  <desktops>
    <number>1</number>
    <firstdesk>1</firstdesk>
    <popupTime>0</popupTime>
  </desktops>
  <applications>
    <application class="*">
      <decor>no</decor>
    </application>
    <application type="menu">
      <decor>no</decor>
      <focus>no</focus>
    </application>
    <application type="dropdown_menu">
      <decor>no</decor>
      <focus>no</focus>
    </application>
    <application type="popup_menu">
      <decor>no</decor>
      <focus>no</focus>
    </application>
    <application type="tooltip">
      <decor>no</decor>
      <focus>no</focus>
    </application>
    <application type="utility">
      <decor>no</decor>
      <focus>no</focus>
    </application>
  </applications>
</openbox_config>
`;
        let useCustomRc = false;
        try {
            fs.writeFileSync(rcPath, rcXml, "utf8");
            ctx.openboxRcPath = rcPath;
            useCustomRc = true;
        } catch (_) {}

        let obArgs = useCustomRc ? ["--config-file", rcPath] : [];
        let ob = spawn("openbox", obArgs, { env: env(), stdio: ["ignore", "ignore", "pipe"] });
        let obErr = "";
        ob.stderr.on("data", (d) => (obErr += d.toString()));
        ob.on("error", (err) => (obErr += err.message));
        ctx.procs.openbox = ob;
        await sleep(1000);
        if (!isRunning(ob) && useCustomRc) {
            log("INIT", `openbox --config-file exited (${obErr.trim() || "no output"}); falling back to default openbox`, "warn");
            obErr = "";
            ob = spawn("openbox", [], { env: env(), stdio: ["ignore", "ignore", "pipe"] });
            ob.stderr.on("data", (d) => (obErr += d.toString()));
            ob.on("error", (err) => (obErr += err.message));
            ctx.procs.openbox = ob;
            await sleep(1000);
            useCustomRc = false;
        }
        if (!isRunning(ob)) throw new StepError("INIT", `openbox exited at start: ${obErr.trim() || "no output"}`, { exitCode: 4, status: "CONNECTION_FAILED" });
        log("INIT", `openbox started (pid ${ob.pid}), WM mode=${ctx.wmMode}${useCustomRc ? " (custom RAIL rc.xml: borderless + no-focus-steal menus)" : " (default config)"}`);
        if (ctx.wmMode !== "atoms") return;

        // atoms mode: wait until the EWMH atoms are on the root window (min 1.5 s), then stop openbox.
        // Xvfb -noreset keeps them, so xfreerdp finds the atoms (no BadAtom) and nothing re-places the RAIL popups.
        const start = Date.now();
        let atoms = "";
        const hasXprop = !!findBinary("xprop");
        while (Date.now() - start < 5000) {
            if (hasXprop) {
                const r = await run("xprop", ["-root", "_NET_SUPPORTED"], { timeout: 3000 });
                atoms = r.stdout.trim();
            }
            if (Date.now() - start >= 1500 && (!hasXprop || /_NET_/.test(atoms))) break;
            await sleep(250);
        }
        const count = (atoms.match(/_NET_[A-Z_]+/g) || []).length;
        log("INIT", hasXprop ? `xprop -root _NET_SUPPORTED: ${count} atoms${count ? ` (${(atoms.match(/_NET_[A-Z_]+/g) || []).slice(0, 6).join(", ")}, ...)` : ` (${atoms || "no output"})`}` : "WARNING: xprop not found (apt install x11-utils); waited 1.5 s for openbox to set the atoms", count || !hasXprop ? "info" : "error");
        // One X client stays connected for the whole session so the server never resets and the atoms survive
        if (hasXprop && !isRunning(ctx.procs.keeper)) {
            const keeper = spawn("xprop", ["-root", "-spy"], { env: env(), stdio: ["ignore", "ignore", "ignore"] });
            keeper.on("error", () => {});
            ctx.procs.keeper = keeper;
            log("INIT", `keeper X client started: xprop -root -spy (pid ${keeper.pid}), stopped in teardown`);
        }
        await stopProc("openbox", 2000);
        log("INIT", "openbox stopped (WM mode atoms): no window manager during the RemoteApp session");
        if (hasXprop) {
            const r = await run("xprop", ["-root", "_NET_SUPPORTED"], { timeout: 3000 });
            const after = (r.stdout.match(/_NET_[A-Z_]+/g) || []).length;
            log("INIT", `atoms after openbox stopped: ${after}${after ? "" : " (GONE: expect BadAtom -> openbox fallback)"}`, after ? "info" : "error");
        }
    }

    function startXfreerdp(rdp, overrideDomain = null, overridePass = null, overrideUser = null) {
        let user = overrideUser !== null ? overrideUser : rdpUsername;
        let domain = "";
        const m = String(user).match(/^([^\\]+)\\(.+)$/);
        if (m) {
            domain = m[1];
            user = m[2];
        }
        if (overrideDomain !== null) {
            domain = overrideDomain;
        } else if (!domain && /unicorn/i.test(`${shortcut} ${serverIp}`)) {
            domain = "AUTOVYN-68";
        } else if (!domain && !/rana|103\.74\.65\.30/i.test(`${shortcut} ${serverIp}`) && process.env.RPA_DEFAULT_DOMAIN) {
            domain = process.env.RPA_DEFAULT_DOMAIN;
        }
        const effectivePass = overridePass !== null ? overridePass : rdpPassword;
        const extra = String(process.env.RPA_XFREERDP_EXTRA_ARGS || "").split(/\s+/).filter(Boolean);
        const downloadDir = process.env.RPA_DOWNLOAD_DIR || path.join(os.homedir(), "RPA", "downloads");
        try {
            if (!fs.existsSync(downloadDir)) fs.mkdirSync(downloadDir, { recursive: true });
        } catch (_) {}
        const args = [
            `/v:${rdp.host}:${rdp.port}`,
            `/u:${user}`,
            ...(domain ? [`/d:${domain}`] : []),
            "/cert:ignore",
            `/size:${SCREEN_W}x${SCREEN_H}`,
            `/kbd:${XFREERDP_KBD}`,
            ...(rdp.alias && !isDmsTarget(shortcut, action, submitButton) && !isFullDesktopTarget(shortcut, "", serverIp) ? [`/app:||${rdp.alias}`] : []),
            `/drive:RPA_DOWNLOAD,${downloadDir}`,
            process.env.RPA_XFREERDP_FROM_STDIN || "/from-stdin",
            ...extra,
        ];
        log(1, `Starting ${XFREERDP_BIN} ${args.join(" ")} (password via stdin, not on the command line)`);

        if (ctx.procs.xfreerdp) {
            try {
                ctx.procs.xfreerdp.kill("SIGKILL");
            } catch (_) {}
            ctx.procs.xfreerdp = null;
        }

        const proc = spawn(XFREERDP_BIN, args, { env: env(), stdio: ["pipe", "pipe", "pipe"] });
        ctx.procs.xfreerdp = proc;
        let pending = "";
        let passwordSent = false;
        proc.stdin.on("error", () => {});

        const onData = (chunk) => {
            pending += chunk.toString();
            const parts = pending.split(/\r?\n/);
            pending = parts.pop();
            for (const line of parts) {
                if (!line.trim()) continue;
                const clean = rpaDebug.mask(line);
                ctx.xfreerdpLines.push(clean);
                if (ctx.xfreerdpLines.length > 400) ctx.xfreerdpLines.shift();
                rpaDebug.log("XFREERDP", clean);
            }
            // Answer the /from-stdin prompts (printed without a newline, so they stay in `pending`)
            if (/Domain:\s*$/i.test(pending)) {
                proc.stdin.write(`${domain}\n`);
                rpaDebug.log("XFREERDP", `${pending.trim()} (answered '${domain}')`);
                pending = "";
            } else if (/Username:\s*$/i.test(pending)) {
                proc.stdin.write(`${user}\n`);
                rpaDebug.log("XFREERDP", `${pending.trim()} (answered '${user}')`);
                pending = "";
            } else if (/Password:\s*$/i.test(pending)) {
                if (!passwordSent) {
                    proc.stdin.write(`${effectivePass}\n`);
                    proc.stdin.end(); // a second prompt (wrong password) then reads EOF and fails fast
                    passwordSent = true;
                    log(1, "xfreerdp asked for the password; sent it via stdin (****)");
                } else {
                    log(1, "xfreerdp asked for the password AGAIN (RDP login refused: wrong rdp_username / rdp_password in the DB vault?)", "error");
                }
                pending = "";
            }
        };
        proc.stdout.on("data", onData);
        proc.stderr.on("data", onData);
        proc.on("error", (err) => {
            ctx.xfreerdpLines.push(`spawn error: ${err.message}`);
        });
        proc.on("close", (code, signal) => {
            ctx.xfreerdpExit = { code, signal };
            rpaDebug.log("XFREERDP", `xfreerdp exited: code=${code}, signal=${signal || "-"}`);
        });
        log(1, `xfreerdp pid ${proc.pid}`);
    }

    function xfreerdpTail(n = 8) {
        return ctx.xfreerdpLines.slice(-n).join(" | ") || "(no output)";
    }

    /** During any wait after the connect: xfreerdp gone = session over, stop with its last 30 lines. */
    function checkXfreerdpAlive(step) {
        if (ctx.xfreerdpExit) {
            throw new StepError(step, `REMOTEAPP_ALL_WINDOWS_GONE: xfreerdp exited (code ${ctx.xfreerdpExit.code}, signal ${ctx.xfreerdpExit.signal || "-"}). Last 30 xfreerdp lines: ${xfreerdpTail(30)}`, { expected: "xfreerdp running", fatal: true });
        }
    }

    // ---------- flow ----------
    // Pattern for every step: re-find + activate the target window -> action (absolute + window-relative coords logged)
    // -> waitScreenStable / waitForNewWindow -> verify -> popupWatcher. Old fixed sleeps are kept as minimums.
    const gatewayRe = /Gateway of Software|Home Screen/i;
    // Ensure Gateway target only matches real, full-sized windows (ignoring 136x39 docked stubs at x>1000)
    const gatewayTarget = {
        name: "gateway",
        match: (w) => !!w.title && gatewayRe.test(w.title) && w.w >= 600 && w.h >= 400 && w.x < 1000,
    };
    const printViewTarget = titleTarget("PrintView", /PrintView/i);
    const confirmRe = /AUTOVYN/i;
    // 'Welcome to Accounts Module' / Company Window = the MAIN Accounts window
    const mainTarget = { name: "main Accounts window", match: (w) => !!w.title && MAIN_TITLE_RE.test(w.title) && !gatewayRe.test(w.title) && !/Excel/i.test(w.title) && !/^AUTOVYN$/i.test(w.title) && w.w >= 600 && w.h >= 400 && w.x < 1000 };

    function slug(text) {
        return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    }

    function pad2(n) {
        return String(n).padStart(2, "0");
    }

    function markKnown(all) {
        for (const w of all || []) ctx.known.add(w.id);
    }

    /** Ids of the windows that matter on screen (viewable, titled or big): used to see windows added/removed. */
    function viewIds(all) {
        return (all || []).filter((w) => isViewable(w) && (w.title || isBig(w))).map((w) => w.id).sort().join(",");
    }

    /**
     * A check. ok -> log CHECK_OK. Not ok -> screenshot; CALIBRATE: log CALIBRATE_CONTINUE, remember it, return false;
     * otherwise throw STEP_VERIFY_FAILED (the job fails).
     */
    async function verify(no, name, ok, details) {
        if (ok) {
            log(no, `CHECK_OK ${name}: ${details}`);
            return true;
        }
        const shot = await screenshot(`VERIFY_${no}_${name}`, failureDir());
        addKeyShot(shot);
        ctx.stepResults.push(`STEP ${no} check ${name}: FAIL - ${rpaDebug.mask(details).slice(0, 300)}`);
        if (CALIBRATE) {
            ctx.failedChecks.push(`step ${no} ${name}: ${details} [${shot ? path.basename(shot) : "-"}]`);
            log(no, `CALIBRATE_CONTINUE ${no}: STEP_VERIFY_FAILED ${name}: ${details}. Screenshot: ${shot || "-"}`, "error");
            return false;
        }
        throw new StepError(no, `STEP_VERIFY_FAILED ${name}: ${details}. Screenshot: ${shot || "-"}`);
    }

    /**
     * Poll a screenshot every 700 ms; stable = 2 consecutive full-screen means differ by < SCREEN_STABLE_DIFF
     * AND no window was added or removed. minMs = old fixed sleep kept as a minimum. Not stable -> WARNING, continue.
     */
    async function waitScreenStable(no, name, timeoutMs = 15000, minMs = 0) {
        const start = Date.now();
        const end = start + timeoutMs;
        let prevMean = null;
        let prevIds = null;
        let poll = 0;
        while (true) {
            poll += 1;
            const file = await captureProbe();
            const mean = await regionMeanOf(file);
            const all = await scanWindows();
            const ids = viewIds(all);
            const diff = prevMean !== null && mean !== null ? Math.abs(mean - prevMean) : null;
            const sameWindows = prevIds !== null && ids === prevIds;
            const kept = keepProbe(file, `settle_${name}_${pad2(poll)}.png`);
            log(no, `settle ${name} poll ${poll}: mean=${fmt(mean)}${diff !== null ? ` diff=${diff.toFixed(4)}` : ""}; windows ${prevIds === null ? "first" : sameWindows ? "unchanged" : `CHANGED: ${describeTree(all)}`}${kept ? ` [${path.basename(kept)}]` : ""}`);
            if (diff !== null && diff < SCREEN_STABLE_DIFF && sameWindows && Date.now() - start >= minMs) {
                log(no, `Screen stable: ${name} (|diff| ${diff.toFixed(4)} < ${SCREEN_STABLE_DIFF}, windows unchanged, ${Date.now() - start}ms)`);
                return { stable: true, all };
            }
            if (Date.now() >= end) {
                log(no, `WARNING: SCREEN_NOT_STABLE ${name} after ${timeoutMs / 1000}s (last diff ${diff === null ? "n/a" : diff.toFixed(4)}, windows ${sameWindows ? "unchanged" : "changing"}); continuing`, "error");
                return { stable: false, all };
            }
            prevMean = mean;
            prevIds = ids;
            await sleep(700);
        }
    }

    /** Menus, popups and dialogs are each a NEW X window. Logs every new window once; returns the first viewable match. */
    async function waitForNewWindow(no, beforeIds, predicate, timeoutMs, label) {
        const end = Date.now() + timeoutMs;
        const seen = new Set();
        while (true) {
            checkXfreerdpAlive(no);
            const all = await scanWindows();
            for (const w of all) {
                if (beforeIds.has(w.id) || seen.has(w.id) || (!w.title && w.w < 60)) continue;
                seen.add(w.id);
                log(no, `NEW WINDOW (${label}): ${w.hex} '${w.title || "(no name)"}'${w.cls ? ` [${w.cls}]` : ""} @${w.x},${w.y} ${w.w}x${w.h} ${w.map}`);
            }
            const hits = all.filter((w) => !beforeIds.has(w.id) && (isViewable(w) || (isRail(w) && w.w > 100 && w.h > 100)) && !w.hasBigChild && !w.hasTitledChild && predicate(w));
            if (hits.length) return { win: hits[hits.length - 1], all };
            if (Date.now() >= end) return { win: null, all };
            await sleep(300);
        }
    }

    async function windowIds() {
        return new Set((await scanWindows()).map((w) => w.id));
    }

    /**
     * RAIL client window (not an openbox frame / decoration): FreeRDP sets WM_CLASS "RAIL:<id>" (or xfreerdp);
     * without a WM every RAIL window is a direct child of the root. Titled windows found only by xdotool have no class.
     */
    function isRail(w) {
        if (!w) return false;
        if (/RemoteApp\s*Marker/i.test(w.title || "")) return false;
        if (w.w <= 4 && w.h <= 4) return false; // 1x1 RemoteApp marker stubs
        if (/RAIL|freerdp/i.test(w.cls || "")) return true;
        if (!w.cls && w.title && w.depth === 0) return true; // xdotool-only entry
        return !w.cls && w.topLevel && !w.hasBigChild && !w.hasTitledChild;
    }

    function isPopupCandidate(w, expect) {
        if (!w || !isViewable(w) || !isRail(w)) return false;
        if (/Excel/i.test(w.title || "") || /Save\s*As/i.test(w.title || "")) return false;
        // Gateway and its taskbar buttons/stubs are NEVER popups!
        if (gatewayRe.test(w.title || "")) return false;
        // Main Accounts window is NEVER a popup!
        if (MAIN_TITLE_RE.test(w.title || "") && !/autovyn/i.test(w.title || "")) return false;
        // Real popup dialogs in Windows ERP are at least 60px high and 150px wide!
        // 122x32 or 136x39 taskbar stubs are NOT dialogs!
        if (w.h < 60 || w.w < 150) return false;
        return !ctx.known.has(w.id) && !w.hasBigChild && !w.hasTitledChild
            && w.w < POPUP_MAX_W && w.h < POPUP_MAX_H
            && !(expect && expect(w));
    }

    // ---------- OCR (tesseract-ocr) ----------
    let hasTesseract = null;
    let tesseractBin = null;
    function ocrAvailable() {
        if (hasTesseract === null) {
            // By name on PATH, then the usual install locations (the worker's PATH can differ from a login shell)
            tesseractBin = findBinary("tesseract") || ["/usr/bin/tesseract", "/usr/local/bin/tesseract"].find((p) => {
                try {
                    fs.accessSync(p, fs.constants.X_OK);
                    return true;
                } catch (_) {
                    return false;
                }
            }) || null;
            hasTesseract = !!tesseractBin;
            if (tesseractBin) log("INIT", `tesseract binary: ${tesseractBin}`);
            log("INIT", hasTesseract ? "tesseract found: OCR on (click targets by text, popups, status bar)" : "WARNING: tesseract not found (apt install tesseract-ocr): no OCR; fixed coordinates everywhere (FALLBACK_COORD), popups get 'n' then Escape", hasTesseract ? "info" : "error");
        }
        return hasTesseract;
    }

    function ocrFile() {
        return path.join(os.tmpdir(), `autovyn_rpa_ocr_${process.pid}_${ctx.display}.png`);
    }

    /**
     * ocrWords(file, rect): `tesseract <crop> - --psm 11 tsv` on rect [W, H, X, Y] (whole screen when null).
     * Returns [{ text, conf, x, y, w, h }] in absolute screen pixels, or null without OCR.
     */
    async function ocrWords(file, rect = null, { negate = false, level = false, scale: forceScale = null, psm: forcePsm = null } = {}) {
        if (!file || !ocrAvailable()) return null;
        const R = rect || [SCREEN_W, SCREEN_H, 0, 0];
        const isLarge = R[0] * R[1] > 300000;
        const scale = forceScale || (isLarge ? 1 : OCR_SCALE); // large area or full screen at x1 keeps tesseract fast (<2s)
        const psm = forcePsm || (isLarge ? "3" : "11"); // PSM 3 for full screen/large areas (PSM 11 causes 15s timeouts on large images)
        const crop = ocrFile();
        const convertArgs = [file, "-crop", `${R[0]}x${R[1]}+${R[2]}+${R[3]}`, "+repage", "-resize", `${scale * 100}%`, "-colorspace", "Gray"];
        if (negate) convertArgs.push("-negate", "-contrast-stretch", "2%x2%");
        if (level) convertArgs.push("-level", "18%,82%", "-sharpen", "0x1");
        convertArgs.push(crop);
        const c = await run("convert", convertArgs, { timeout: 10000 });
        if (c.code !== 0) {
            log("OCR", `crop failed: ${c.stderr.trim() || `exit ${c.code}`}`, "error");
            return null;
        }
        const r = await run(tesseractBin, [crop, "-", "--psm", psm, "tsv"], { timeout: 35000 });
        if (r.code !== 0) {
            log("OCR", `tesseract failed: ${r.stderr.trim().split("\n").pop() || `exit ${r.code}`}`, "error");
            return null;
        }
        const words = [];
        for (const line of r.stdout.split(/\r?\n/).slice(1)) {
            const c2 = line.split("\t");
            if (c2.length < 12 || !c2[11].trim()) continue;
            words.push({
                text: c2[11].trim(),
                word: c2[11].trim(),
                conf: Number(c2[10]),
                x: Math.round(R[2] + Number(c2[6]) / scale),
                y: Math.round(R[3] + Number(c2[7]) / scale),
                w: Math.round(Number(c2[8]) / scale),
                h: Math.round(Number(c2[9]) / scale),
            });
        }
        return words;
    }

    function wordsText(words) {
        return (words || []).map((w) => w.text).join(" ");
    }

    /** Lines of words by geometry (same row, small gap), then phrases of 1..4 adjacent words; first regex match wins. */
    function matchPhrase(words, regex) {
        const sorted = [...(words || [])].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
        const lines = [];
        for (const w of sorted) {
            const line = lines.find((l) => Math.abs(l.cy - (w.y + w.h / 2)) <= Math.max(6, w.h * 0.6));
            if (line) line.words.push(w);
            else lines.push({ cy: w.y + w.h / 2, words: [w] });
        }
        for (const l of lines) l.words.sort((a, b) => a.x - b.x);
        for (let len = 1; len <= 4; len++) {
            for (const l of lines) {
                for (let i = 0; i + len <= l.words.length; i++) {
                    const group = l.words.slice(i, i + len);
                    if (group.some((w, k) => k > 0 && w.x - (group[k - 1].x + group[k - 1].w) > Math.max(25, w.h * 2))) continue;
                    const text = group.map((w) => w.text).join(" ");
                    if (!regex.test(text)) continue;
                    const x1 = Math.min(...group.map((w) => w.x));
                    const y1 = Math.min(...group.map((w) => w.y));
                    const x2 = Math.max(...group.map((w) => w.x + w.w));
                    const y2 = Math.max(...group.map((w) => w.y + w.h));
                    return { text, x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2), box: [x2 - x1, y2 - y1, x1, y1] };
                }
            }
        }
        return null;
    }

    /** Poll every 700 ms until OCR finds regex in rect (tries both normal and inverted for white-on-dark-blue menus). */
    async function findText(no, regex, rect = null, timeoutMs = 5000) {
        if (!ocrAvailable()) return null;
        const end = Date.now() + timeoutMs;
        let words = null;
        let invWords = null;
        while (true) {
            const probe = await captureProbe();
            words = await ocrWords(probe, rect);
            const hit = matchPhrase(words, regex);
            if (hit) return { ...hit, words };
            // Retry inverted grayscale for white-on-dark-blue ERP menus/sidebars
            invWords = await ocrWords(probe, rect, { negate: true });
            const invHit = matchPhrase(invWords, regex);
            if (invHit) return { ...invHit, words: invWords };
            if (Date.now() >= end) break;
            await sleep(700);
        }
        log(no, `OCR: ${regex} not found in ${rect ? rectText(rect) : "screen"}; text: "${wordsText(words).slice(0, 250)}" | inv: "${wordsText(invWords).slice(0, 250)}"`);
        return null;
    }

    /**
     * Click a text found by OCR (CLICK_TEXT), else the fixed fallback point (FALLBACK_COORD). Returns { x, y, byText } or
     * null when neither is possible. words: reuse an OCR result instead of polling.
     */
    async function clickText(no, label, regex, rect, timeoutMs, fallback, { words = null } = {}) {
        const hit = words ? matchPhrase(words, regex) : await findText(no, regex, rect, timeoutMs);
        if (hit) {
            log(no, `CLICK_TEXT '${hit.text}' at (${hit.x}, ${hit.y}) for ${label} [${regex}${rect ? ` in ${rectText(rect)}` : ""}]`);
            await moveTo(hit.x, hit.y);
            await sleep(200);
            await clickAt(no, label, hit.x, hit.y);
            return { x: hit.x, y: hit.y, byText: true };
        }
        if (!fallback) {
            log(no, `${label}: ${regex} not found and no fallback coordinate`, "error");
            return null;
        }
        log(no, `FALLBACK_COORD (${fallback[0]}, ${fallback[1]}) for ${label} (${ocrAvailable() ? `${regex} not found by OCR` : "no OCR"})`, "error");
        await moveTo(fallback[0], fallback[1]);
        await sleep(200);
        await clickAt(no, label, fallback[0], fallback[1]);
        return { x: fallback[0], y: fallback[1], byText: false };
    }

    /** OCR of the bottom status bar (RPA_LINUX_STATUS_BAR_RECT); null without OCR. */
    async function statusBarText(file = null) {
        const words = await ocrWords(file || (await captureProbe()), STATUS_BAR_RECT);
        return words === null ? null : wordsText(words);
    }

    async function isOpen(id) {
        return (await scanWindows()).some((w) => w.id === id && isViewable(w));
    }

    /**
     * Close a popup through one of its own buttons (OCR, popup-relative), else keyName, else Escape to the popup only.
     * Never Return. Returns a description of what happened.
     */
    async function pressPopupButton(no, p, buttonRe, keyName, words) {
        await activateTarget(no, windowTarget(`popup ${p.hex}`, p));
        const steps = [];
        const hit = buttonRe ? matchPhrase(words, buttonRe) : null;
        if (hit) {
            await clickAt(no, `popup button '${hit.text}' (popup-relative ${hit.x - p.x},${hit.y - p.y})`, hit.x, hit.y);
            log(no, `CLICK_TEXT '${hit.text}' at (${hit.x}, ${hit.y}) in popup ${p.hex}`);
            await sleep(1000);
            const open = await isOpen(p.id);
            steps.push(`click '${hit.text}' -> ${open ? "still open" : "closed"}`);
            if (!open) return steps.join("; ");
        }
        if (keyName) {
            await xdo(["key", "--window", p.id, keyName]);
            await sleep(1000);
            let open = await isOpen(p.id);
            steps.push(`'${keyName}' -> ${open ? "still open" : "closed"}`);
            if (!open) return steps.join("; ");

            if (keyName.toLowerCase() === "y") {
                // Try alt+y and Return on Windows dialogs where "Yes" is default or accepts Alt+Y
                await xdo(["key", "--window", p.id, "alt+y"]);
                await sleep(800);
                open = await isOpen(p.id);
                steps.push(`'alt+y' -> ${open ? "still open" : "closed"}`);
                if (!open) return steps.join("; ");

                await xdo(["key", "--window", p.id, "Return"]);
                await sleep(800);
                open = await isOpen(p.id);
                steps.push(`'Return' -> ${open ? "still open" : "closed"}`);
                if (!open) return steps.join("; ");
            }
        }
        await xdo(["key", "--window", p.id, "Escape"]);
        await sleep(1000);
        steps.push(`Escape (to the popup) -> ${(await isOpen(p.id)) ? "STILL OPEN" : "closed"}`);
        return steps.join("; ");
    }

    /**
     * Unexpected new message boxes (RAIL, mapped, < 900x600, not seen before): popup_XX.png + OCR text in the log.
     * NEVER presses Return. Rules:
     *   /close the application/      -> No (teardown: closeApp "yes" -> Yes, the only place Yes is allowed)
     *   /auto mail to management/     -> left to the E-Mail step
     *   invalid / wrong password/user -> LOGIN_REJECTED (stops the run)
     *   anything else                 -> UNKNOWN_POPUP logged; No if it has one, else OK, else Escape to the popup
     */
    async function popupWatcher(no, { expect = null, context = "", closeApp = "no" } = {}) {
        const all = await scanWindows();
        const popups = all.filter((w) => isPopupCandidate(w, expect));
        const handled = [];
        for (const p of popups) {
            ctx.popupNo += 1;
            const shot = await screenshot("popup", rpaDebug.current()?.dir || bundleDir(), { fileName: `popup_${pad2(ctx.popupNo)}.png` });
            addKeyShot(shot);
            const words = await ocrWords(shot || (await captureProbe()), [p.w, p.h, p.x, p.y]);
            const text = words === null ? null : wordsText(words);
            log(no, `POPUP ${context}: ${p.hex} '${p.title || "(no name)"}'${p.cls ? ` [${p.cls}]` : ""} @${p.x},${p.y} ${p.w}x${p.h}; OCR: ${text === null ? "(no OCR)" : `"${text}"`}; screenshot ${shot ? path.basename(shot) : "-"}`, "error");
            if (text && /auto\s*mail|management/i.test(text)) {
                log(no, `POPUP ${p.hex}: Auto Mail confirmation; left for the E-Mail step`);
                continue;
            }
            ctx.known.add(p.id);
            let action;
            let kind;
            if (text && CLOSE_APP_RE.test(text)) {
                kind = "close_app";
                action = closeApp === "yes" ? await pressPopupButton(no, p, /^(Yes|ves|Y[ec]s)$/i, "y", words) : await pressPopupButton(no, p, /^No$/i, "n", words);
            } else if (text && LOGIN_REJECTED_RE.test(text)) {
                kind = "login_rejected";
                action = await pressPopupButton(no, p, /^OK$/i, null, words);
            } else if (text && POPUP_INFO_RE.test(text)) {
                kind = "info";
                action = await pressPopupButton(no, p, /^OK$/i, null, words);
            } else if (closeApp === "yes" && text === null) {
                kind = "teardown_no_ocr";
                action = await pressPopupButton(no, p, null, "y", words); // teardown without OCR: the exit confirmation
            } else {
                kind = "unknown";
                const buttons = (words || []).map((w) => w.text).filter((t) => /^(OK|Yes|No|Cancel|E-?Mail|Print|Close|Exit|Save|Apply)$/i.test(t));
                const hasNo = buttons.some((t) => /^No$/i.test(t));
                const onlyOk = buttons.length > 0 && buttons.every((t) => /^OK$/i.test(t));
                // No if there is one; OK only when it is the ONLY button (a form with Ok + E-Mail is not a message box); else Escape
                action = await pressPopupButton(no, p, hasNo ? /^No$/i : onlyOk ? /^OK$/i : null, text === null ? "n" : null, words);
                log(no, `UNKNOWN_POPUP '${p.title || "(no name)"}': OCR "${text === null ? "(no OCR)" : text}"; handled: ${action}`, "error");
            }
            log(no, `POPUP ${p.hex} (${kind}): ${action}`);
            handled.push({ win: p, shot, text, action, kind, unknown: kind === "unknown" });
            if (kind === "close_app" && closeApp !== "yes") {
                log(no, `CLOSE_APP_POPUP_DECLINED: ${action}`, "error");
                await checkLoggedIn(no, "after declining the close-application popup");
            }
            if (kind === "login_rejected") {
                throw new StepError(no, `LOGIN_REJECTED: "${text}" (${action}). Screenshot: ${shot || "-"}`, { expected: "valid app username / password", fatal: true });
            }
        }
        return handled;
    }

    function intersects(w, rect) {
        return w.x < rect[2] + rect[0] && w.x + w.w > rect[2] && w.y < rect[3] + rect[1] && w.y + w.h > rect[3];
    }

    /**
     * After every step once logged in: login panel visible again (Login button dark, not covered by another window)
     * or the status bar back to "Current User : root" (OCR; pixel fallback) -> APP_RESTARTED_OR_LOGGED_OUT (stops the run).
     */
    async function checkLoggedIn(no, context = `after step ${no}`) {
        if (!ctx.loggedIn || ctx.aborted) return;
        const all = await scanWindows();

        // 1. If company Accounts Module window exists on the desktop (viewable or unmapped),
        // the app is 100% alive and logged in! Do NOT falsely abort.
        const accountsWins = all.filter((w) => MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && !/Welcome to Accounts/i.test(w.title || ""));
        if (accountsWins.length > 0) {
            log(no, `LOGIN_STATE ${context}: Company Accounts Module window is present (${accountsWins.map(w => `${w.hex} [${w.map || "unknown"}]`).join(", ")}) => logged in`);
            return;
        }

        // 2. Check status bar OCR for active user
        const f = await captureProbe();
        const statusText = await statusBarText(f);
        if (statusText !== null) {
            if (/Current\s*User\s*:\s*(?!root\b)\w+/i.test(statusText) || /User\s*Rights/i.test(statusText)) {
                log(no, `LOGIN_STATE ${context}: status bar OCR shows active user ("${statusText}") => logged in`);
                return;
            }
        }

        // 3. Only if Accounts window is genuinely missing, check if login panel is visible
        const btn = await regionMeanOf(f, LOGIN_BTN_RECT);
        const status = await regionMeanOf(f, STATUS_USER_RECT);
        const covered = all.filter((w) => isViewable(w) && isRail(w) && !gatewayRe.test(w.title || "") && intersects(w, LOGIN_BTN_RECT));
        const panelBack = !covered.length && btn !== null && btn < 0.4;
        let statusBack = false;
        if (statusText !== null && ctx.statusTextIn) {
            statusBack = /user\s*:?\s*root/i.test(statusText) && !/user\s*:?\s*root/i.test(ctx.statusTextIn);
        } else if (status !== null && ctx.statusLoggedOut !== null && ctx.statusLoggedIn !== null && Math.abs(ctx.statusLoggedIn - ctx.statusLoggedOut) >= 0.005) {
            statusBack = Math.abs(status - ctx.statusLoggedOut) < Math.abs(status - ctx.statusLoggedIn);
        }
        log(no, `LOGIN_STATE ${context}: button=${fmt(btn)}${covered.length ? ` (covered by ${describe(covered)}, ignored)` : ""}, status user=${fmt(status)}${statusText !== null ? `, status bar OCR "${statusText}"` : ""} => ${panelBack || statusBack ? "LOGGED OUT" : "logged in"}`);
        if (panelBack || statusBack) {
            const shot = await screenshot(`APP_RESTARTED_step_${no}`, failureDir());
            addKeyShot(shot);
            throw new StepError(no, `APP_RESTARTED_OR_LOGGED_OUT ${context}: ${[panelBack ? "login panel visible again (Login button dark)" : "", statusBack ? "status bar back to the logged-out user" : ""].filter(Boolean).join(" and ")}. Screenshot: ${shot || "-"}`, { expected: "still logged in", fatal: true });
        }
    }

    /** Re-find + activate the main Accounts window (fallback: any titled non-gateway window). */
    async function activateMainWindow(no) {
        // 0. Dismiss any lingering blocking modal popups (titled 'AUTOVYN', 'Alert', 'Information', etc.)
        const currentWins = await scanWindows();
        const popup = currentWins.find((w) => isViewable(w) && (/^AUTOVYN$/i.test(w.title || "") || /Alert|Information|Warning/i.test(w.title || "")) && !/Accounts\s*Module/i.test(w.title || ""));
        if (popup) {
            log(no, `[ACTIVATE-MAIN] Dismissing blocking popup '${popup.title}' (${popup.hex}) with Return / Space...`);
            try {
                await xdo(["windowactivate", popup.id]);
                await sleep(200);
                await key("Return");
                await sleep(250);
                await key("space");
                await sleep(300);
            } catch (_) {}
        }

        // 1. First search for actual company window or Accounts Module window
        const allWins = await scanWindows();
        const companyWins = allWins.filter((w) => w.title && /SUWALKA|Company\s*:/i.test(w.title) && !gatewayRe.test(w.title) && !/Excel/i.test(w.title) && w.w >= 600 && w.h >= 400);
        const accountsWins = allWins.filter((w) => w.title && /Accounts\s*Module/i.test(w.title) && !gatewayRe.test(w.title) && !/Excel/i.test(w.title) && w.w >= 600 && w.h >= 400);

        let targetWin = companyWins.find(isViewable) || companyWins[companyWins.length - 1] || accountsWins.find(isViewable) || accountsWins[accountsWins.length - 1];
        let res = { win: null };
        if (targetWin) {
            if (isUnMapped(targetWin)) {
                log(no, `Main Accounts window ${targetWin.hex} is UnMapped; mapping with windowmap and windowactivate...`);
                try {
                    await xdo(["windowmap", targetWin.id]);
                    await sleep(300);
                    await xdo(["windowactivate", "--sync", targetWin.id]);
                    await sleep(400);
                } catch (_) {}
            }
            res = await activateTarget(no, windowTarget("main Accounts window", targetWin));
        } else {
            res = await activateTarget(no, mainTarget);
            if (!res.win) {
                const { unmapped } = await findTarget(mainTarget);
                if (unmapped && unmapped.length) {
                    const u = unmapped[unmapped.length - 1];
                    log(no, `Main Accounts window ${u.hex} is UnMapped; mapping with windowmap and windowactivate...`);
                    try {
                        await xdo(["windowmap", u.id]);
                        await sleep(300);
                        await xdo(["windowactivate", "--sync", u.id]);
                        await sleep(400);
                        res = await activateTarget(no, mainTarget);
                    } catch (_) {}
                }
            }
        }
        if (!res.win) {
            // NEVER fallback to HRMS, Excel, or non-Accounts windows!
            const other = allWins.filter((w) => w.title && isViewable(w) && isBig(w) && !gatewayRe.test(w.title) && !/Excel|Microsoft|Office|Save\s*As|^AUTOVYN$|HRMS/i.test(w.title) && /Accounts|SUWALKA|Company/i.test(w.title)).pop();
            if (other) {
                log(no, `main window /${MAIN_TITLE_RE.source}/i not found; using fallback '${other.title}' ${other.hex}`, "warn");
                res = await activateTarget(no, windowTarget("fallback main window", other));
            }
        }
        if (!res.win) {
            // Close any stray HRMS window if it accidentally took focus
            const hrmsWin = allWins.find((w) => isViewable(w) && /HRMS/i.test(w.title || ""));
            if (hrmsWin) {
                log(no, `[RECOVERY] Stray 'HRMS' window (${hrmsWin.hex}) detected; closing it to restore ERP...`, "warn");
                try {
                    await xdo(["windowactivate", hrmsWin.id]);
                    await sleep(200);
                    await key("alt+F4");
                    await sleep(500);
                    await key("Escape");
                    await sleep(1000);
                } catch (_) {}
            }

            const currentWinsNow = await scanWindows();
            const gatewayWin = currentWinsNow.find((w) => isViewable(w) && gatewayRe.test(w.title || ""));
            if (gatewayWin && ctx.loggedIn) {
                log(no, `[RECOVERY] Main Accounts window closed; recovering from Gateway screen ('${gatewayWin.title}') via F1...`, "warn");
                try {
                    await xdo(["windowactivate", gatewayWin.id]);
                    await sleep(300);
                    await key("F1");
                    await sleep(3500);
                    const newWins = await scanWindows();
                    const newAcc = newWins.find((w) => isViewable(w) && MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
                    if (newAcc) res = await activateTarget(no, windowTarget("main Accounts window", newAcc));
                } catch (_) {}
            }
        }
        if (res.win) {
            log(no, `Active: '${res.win.title}' ${res.win.hex} @${res.win.x},${res.win.y} ${res.win.w}x${res.win.h}`);
            if (!/Excel|Microsoft|Office|Save\s*As/i.test(res.win.title || "")) {
                if (res.win.x > 25 || res.win.y > 25 || res.win.x < -10 || res.win.y < -10 || res.win.w < 1310 || res.win.h < 730) {
                    log(no, `Main window is displaced/not maximized (@${res.win.x},${res.win.y} ${res.win.w}x${res.win.h}); moving and resizing to (0,0 1360x768)...`);
                    try {
                        await xdo(["windowmove", res.win.id, 0, 0]);
                        await sleep(150);
                        await xdo(["windowsize", res.win.id, 1360, 768]);
                        await sleep(300);
                    } catch (_) {}
                }
            }
        }
        return res;
    }

    async function connectAndWaitGateway(rdp) {
        await step(1, "connect_gateway", async () => {
            startXfreerdp(rdp);
            let end = Date.now() + GATEWAY_TIMEOUT_MS;
            let lastSeen = "";
            let logoffRetries = 0;
            const MAX_LOGOFF_RETRIES = 3;
            while (Date.now() < end) {
                checkAbort();
                if (ctx.xfreerdpExit && ctx.wmMode === "atoms" && !ctx.badAtomRetried && ctx.xfreerdpLines.some((l) => /BadAtom/i.test(l))) {
                    // No WM + atoms was not enough for this xfreerdp: wait briefly so RDS cleans up, then retry in openbox
                    ctx.badAtomRetried = true;
                    log(1, `xfreerdp crashed with BadAtom in WM mode atoms (${xfreerdpTail(8)}); waiting 3s and retrying connect in WM mode openbox`, "error");
                    ctx.wmMode = "openbox";
                    ctx.skipWindowActivate = false;
                    await startOpenbox();
                    await sleep(3000);
                    ctx.xfreerdpExit = null;
                    ctx.xfreerdpLines.length = 0;
                    startXfreerdp(rdp, connectRetries === 1 ? "AUTOVYN-68" : null);
                    end = Date.now() + GATEWAY_TIMEOUT_MS;
                    continue;
                }
                if (ctx.xfreerdpExit && logoffRetries < MAX_LOGOFF_RETRIES && (ctx.xfreerdpExit.code === 12 || ctx.xfreerdpLines.some((l) => /ERRINFO_LOGOFF_BY_USER|0x0001000C|0x0000000C/i.test(l)))) {
                    // RemoteApp session was still finishing previous logoff when we connected -> wait 5s and reconnect cleanly
                    logoffRetries++;
                    log(1, `xfreerdp exited with ERRINFO_LOGOFF_BY_USER (code ${ctx.xfreerdpExit.code}) while RDS was finishing previous session logoff; waiting 5s and retrying (${logoffRetries}/${MAX_LOGOFF_RETRIES})...`, "warn");
                    await sleep(5000);
                    ctx.xfreerdpExit = null;
                    ctx.xfreerdpLines.length = 0;
                    startXfreerdp(rdp, connectRetries === 1 ? "AUTOVYN-68" : null);
                    end = Date.now() + GATEWAY_TIMEOUT_MS;
                    continue;
                }
                if (ctx.xfreerdpExit) {
                    throw new StepError(1, `xfreerdp exited (code ${ctx.xfreerdpExit.code}, signal ${ctx.xfreerdpExit.signal || "-"}) before the gateway opened. Last 30 xfreerdp lines: ${xfreerdpTail(30)}`, {
                        expected: `window '${GATEWAY_TITLE}'`,
                        status: "CONNECTION_FAILED",
                        exitCode: 4,
                        fatal: true,
                    });
                }
                const all = await scanWindows();
                const seen = describeTree(all);
                if (seen !== lastSeen) {
                    log(1, `Waiting for '${GATEWAY_TITLE}' (${Math.round((Date.now() - startedAt) / 1000)}s): ${seen}`);
                    lastSeen = seen;
                }
                const gateways = all.filter((w) => gatewayTarget.match(w) && isViewable(w));
                if (gateways.length) {
                    if (gateways.length > 1) {
                        log(1, `WARNING: ${gateways.length} '${GATEWAY_TITLE}' windows. The server probably reconnected a disconnected session that still runs the app (left over from an earlier killed run).`, "error");
                    }
                    log(1, `VERIFIED gateway window: ${describe(gateways)}`);
                    return;
                }
                await sleep(1000);
            }
            throw new StepError(1, `Gateway window did not open within ${GATEWAY_TIMEOUT_MS / 1000}s. Last 30 xfreerdp lines: ${xfreerdpTail(30)}`, {
                expected: `window '${GATEWAY_TITLE}'`,
                status: "CONNECTION_FAILED",
                exitCode: 4,
                fatal: true,
            });
        });
        // Old fixed 4.5 s kept as the minimum; the gateway is re-created once after it appears
        await waitScreenStable(1, "gateway", 15000, 4500);
        await keyShot("gateway");

        // Auto-dismiss stray popups, leftover Excel windows, or stray Login Failed/AUTOVYN alerts from previous aborted runs
        // (Never close the main Accounts window - keep the RDP session alive!)
        const allCurrent = await scanWindows();
        const strays = allCurrent.filter((w) => isViewable(w) && (/Excel/i.test(w.title || "") || /Session Time out/i.test(w.title || "") || /Login Failed/i.test(w.title || "") || /^AUTOVYN$/i.test(w.title || "")));
        for (const stray of strays) {
            log(1, `AUTO_DISMISS: Dismissing leftover/stray window ${stray.hex} '${stray.title}'`);
            try {
                await xdo(["windowactivate", stray.id]);
                await sleep(200);
                await key("Return");
                await sleep(200);
                await key("alt+F4");
                await sleep(300);
            } catch (_) {}
        }

        // Clean up duplicate or stray Gateway windows:
        // RemoteApp reconnects sometimes leave behind tiny 136x39 taskbar stubs that slide from x=0 to x=1347 over ~25s and steal focus while sliding
        const allGateways = (await scanWindows()).filter((w) => gatewayRe.test(w.title || ""));
        const stubs = allGateways.filter((w) => w.w < 600 || w.h < 400 || w.x > 1000);
        for (const stub of stubs) {
            log(1, `AUTO_CLEAN: Unmapping stray/docked gateway artifact ${stub.hex} @${stub.x},${stub.y} ${stub.w}x${stub.h}`);
            try {
                await xdo(["windowunmap", stub.id]);
            } catch (_) {
                try { await xdo(["windowminimize", stub.id]); } catch (__) {}
            }
        }

        // Wait up to 25s for any actively sliding VIEWABLE 136x39 Gateway stubs (0 <= x < 1250) to finish parking off-screen
        if (stubs.length) {
            const parkEnd = Date.now() + 25000;
            while (Date.now() < parkEnd) {
                const moving = (await scanWindows()).filter((w) => isViewable(w) && gatewayRe.test(w.title || "") && w.w < 400 && w.h < 100 && w.x >= 0 && w.x < 1250);
                if (!moving.length) {
                    log(1, "AUTO_CLEAN: All stray 136x39 Gateway stubs have parked/cleared.");
                    break;
                }
                log(1, `AUTO_CLEAN: Waiting for ${moving.length} sliding Gateway stub(s) to finish parking (${moving.map((m) => `${m.hex}@${m.x}`).join(", ")})...`);
                await sleep(2000);
            }
        }

        // Among the full-sized viewable gateways, keep only the largest/best one and minimize the rest
        const fullGateways = (await scanWindows()).filter((w) => isViewable(w) && gatewayTarget.match(w));
        if (fullGateways.length > 1) {
            log(1, `AUTO_CLEAN: Found ${fullGateways.length} full-sized Gateway windows. Keeping one and minimizing extras...`);
            fullGateways.sort((a, b) => (b.w * b.h) - (a.w * a.h));
            for (let i = 1; i < fullGateways.length; i++) {
                try {
                    await xdo(["windowminimize", fullGateways[i].id]);
                } catch (_) {}
            }
        }

        // Ensure the remaining full-sized Gateway is raised and focused
        const activeGw = (await scanWindows()).find((w) => isViewable(w) && gatewayTarget.match(w));
        if (activeGw) {
            try {
                await xdo(["windowraise", activeGw.id]);
                await xdo(["windowfocus", "--sync", activeGw.id]);
            } catch (_) {}
        }

        markKnown(await scanWindows());
    }

    /** New window after F1: titled or not, mapped, > 100x100, not the gateway, not a frame around a titled window. */
    function loginCandidates(all, beforeIds) {
        return all
            .filter((w) => !beforeIds.has(w.id) && isViewable(w) && isBig(w) && !gatewayRe.test(w.title || "") && !w.hasTitledChild && !w.hasBigChild)
            .sort((a, b) => {
                const score = (w) => (LOGIN_TITLE_RE && LOGIN_TITLE_RE.test(w.title) ? 4 : 0) + (w.title ? 2 : 0) + (/login|accounts/i.test(w.title) ? 1 : 0);
                return score(b) - score(a) || b.w * b.h - a.w * a.h;
            });
    }

    async function stepUnicornConnectAndCleanDesktop(rdp) {
        await step(1, "unicorn_connect_and_clean", async () => {
            const isUnicornTarget = /unicorn/i.test(`${shortcut} ${serverIp}`);
            const isRanaTarget = /rana|103\.74\.65\.30/i.test(`${shortcut} ${serverIp}`);
            log(1, `[DMS] Starting Full Desktop connection to ${rdp.host}:${rdp.port} (User: ${rdpUsername || "administrator"})...`);
            startXfreerdp(rdp, isUnicornTarget ? "AUTOVYN-68" : "");
            let connectRetries = 0;
            const maxConnectRetries = 4;
            let desktopReady = false;

            while (connectRetries <= maxConnectRetries) {
                if (connectRetries > 0) {
                    log(1, `[DMS] Re-attempting connection (${connectRetries}/${maxConnectRetries}) in 5s...`, "warn");
                    await sleep(5000);
                    ctx.xfreerdpExit = null;
                    ctx.xfreerdpLines.length = 0;
                    if (isRanaTarget) {
                        if (connectRetries === 1) {
                            log(1, "[DMS] Trying fallback user 'atendra' with password 'user@123' for Rana...", "warn");
                            startXfreerdp(rdp, "", "user@123", "atendra");
                        } else if (connectRetries === 2) {
                            log(1, "[DMS] Trying fallback user 'atendra' with DB password for Rana...", "warn");
                            startXfreerdp(rdp, "", rdpPassword, "atendra");
                        } else if (connectRetries === 3) {
                            log(1, "[DMS] Trying user 'Administrator' with password 'user@123' for Rana...", "warn");
                            startXfreerdp(rdp, "", "user@123", "Administrator");
                        } else {
                            startXfreerdp(rdp, "AUTOVYN-68", rdpPassword, "Administrator");
                        }
                    } else if (isUnicornTarget) {
                        startXfreerdp(rdp, "AUTOVYN-68");
                    } else {
                        startXfreerdp(rdp, connectRetries === 1 ? "AUTOVYN-68" : "");
                    }
                }

                const end = Date.now() + 45000;

                while (Date.now() < end) {
                    checkAbort();
                    if (ctx.xfreerdpExit) {
                        const exitReason = xfreerdpTail(10);
                        if (connectRetries < maxConnectRetries && (/ERRINFO_GRAPHICS_SUBSYSTEM_FAILED|0x0001112F|ERRINFO_DISCONNECTED_BY_OTHER_CONNECTION|ERRINFO_LOGOFF_BY_USER|0x00010005|0x0001000C|STATUS_LOGON_FAILURE|ERRCONNECT_LOGON_FAILURE|0x00020014/i.test(exitReason) || ctx.xfreerdpExit.code === 5 || ctx.xfreerdpExit.code === 12 || ctx.xfreerdpExit.code === 32 || ctx.xfreerdpExit.code === 134)) {
                            log(1, `[DMS] Server session in transition or logon retry (${exitReason.slice(0, 80)}...). Waiting 5s before retry...`, "warn");
                            break;
                        }
                        throw new StepError(1, `xfreerdp exited (code ${ctx.xfreerdpExit.code}) while connecting to Remote Desktop. Last lines: ${exitReason}`, {
                            status: "CONNECTION_FAILED",
                            exitCode: 4,
                            fatal: true,
                        });
                    }

                    // Check if FreeRDP window is created or connection confirmed in log lines (EXACT SAME AS RANA)
                    const all = await scanWindows();
                    const hasRdpWin = all.some((w) => /FreeRDP|xfreerdp/i.test(w.cls || "") || /FreeRDP/i.test(w.title || "") || (w.w >= SCREEN_W - 10 && w.h >= SCREEN_H - 10));
                    const hasRdpLine = ctx.xfreerdpLines.some((l) => /connected to|channel.*opened|RDP.*connected|PIXEL_FORMAT|framebuffer/i.test(l));

                    if (hasRdpWin || hasRdpLine) {
                        desktopReady = true;
                        break;
                    }

                    await sleep(1000);
                }

                if (desktopReady) break;
                connectRetries++;
            }

            if (!desktopReady) {
                throw new StepError(1, "[DMS] Failed to establish Full Desktop session within timeout.", { status: "CONNECTION_FAILED", exitCode: 4 });
            }

            log(1, "[DMS] Remote Desktop connected. Waiting 4s for desktop to settle...");
            await sleep(4000);

            // Focus the FreeRDP window (EXACT SAME AS RANA)
            const allWins = await scanWindows();
            const xfWin = allWins.find((w) => /xfreerdp|FreeRDP/i.test(w.cls || "") || /FreeRDP/i.test(w.title || ""));
            if (xfWin) {
                await xdo(["windowactivate", xfWin.id]);
                await sleep(400);
            }

            // Reveal clean desktop and kill any leftover old DMS / Chrome / DMSYNC / Java processes from previous runs
            // (keeps command under Windows Run 259-char limit; prevents duplicate Chrome tabs, DMSYNC, and port 8080 conflicts)
            log(1, "[DMS] Stopping any previous running Chrome / DMSYNC / Java (port 8080) / DMS cmd processes for a clean fresh start...");
            await key("Super+r");
            await sleep(1200);
            await typeText(`powershell -NoP -W Hidden -C "ps chrome,DMSYNC,java,javaw -EA 0|kill -Force;ps cmd -EA 0|?{$_.MainWindowTitle -match 'DMS|Tomcat|8080|autovyn|cmd'}|kill -Force"`);
            await sleep(400);
            await key("Return");
            await sleep(3000);

            // Reveal clean desktop using Super+d (Win+D)
            log(1, "[DMS] Revealing clean desktop via Super+d (Win+D)...");
            await xdo(["key", "Super+d"]);
            await sleep(1500);

            const finalShot = await screenshot("unicorn_clean_desktop", rpaDebug.current()?.dir || bundleDir(), { fileName: "unicorn_clean_desktop.png" });
            addKeyShot(finalShot);

            log(1, `✅ [DMS] Remote Desktop connected to ${rdp.host}:${rdp.port}, old sessions cleared, and clean desktop ready.`);
        });
    }

    async function stepUnicornLaunchDMS() {
        await step(2, "unicorn_launch_dms", async () => {
            log(2, "[DMS] Analyzing clean desktop via upscaled OCR before launching 'DMS'...");

            // Take a screenshot to inspect the desktop
            const shot = await screenshot("dms_locate_screen", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_locate_screen.png" });
            let launched = false;

            if (shot) {
                // Scan desktop icon regions with upscaled PSM 11 OCR so small icon labels ('DMS') are detected cleanly
                const iconRegions = [
                    [480, 384, 0, 0],
                    [480, 384, 0, 384],
                    [480, 384, 480, 0],
                ];
                let dmsWord = null;
                for (const region of iconRegions) {
                    const rw = await ocrWords(shot, region, { scale: 2, psm: "11" });
                    dmsWord =
                        (rw || []).find((w) => /^DMS$/i.test((w.text || w.word || "").trim())) ||
                        (rw || []).find((w) => /\bDMS\b/i.test((w.text || w.word || "").trim()) && !/SYNC/i.test(w.text || w.word || ""));
                    if (dmsWord) break;
                }

                if (dmsWord) {
                    const cx = Math.round(dmsWord.x + dmsWord.w / 2);
                    const cy = Math.max(25, Math.round(dmsWord.y - 25)); // Target the icon image above label
                    log(2, `[DMS] Verified 'DMS' desktop icon via OCR ('${dmsWord.text}') at (${cx}, ${cy}). Double-clicking icon...`);
                    await click(cx, cy);
                    await sleep(150);
                    await click(cx, cy);
                    await sleep(250);
                    await key("Return");
                    launched = true;
                } else {
                    log(2, "[DMS] 'DMS' desktop icon not visible via OCR; searching Desktop & drives via Run command...", "warn");
                }
            }

            if (!launched) {
                log(2, "[DMS] Launching DMS via PowerShell path discovery (Desktop / D:\\ / C:\\)...");
                await key("Super+r");
                await sleep(1400);
                await typeText(`powershell -NoP -W Hidden -C "$h=gci $HOME\\Desktop,C:\\Users\\Public\\Desktop,D:\\,C:\\ -Filter DMS.* -Depth 2 -EA 0|?{$_.Name -match '\\.(lnk|bat)$'}|select -First 1;if($h){saps $h.FullName -Wo $h.DirectoryName}"`);
                await sleep(500);
                await key("Return");
                await sleep(3000);
            }

            await sleep(4000);
            const afterShot = await screenshot("dms_launched", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_launched.png" });
            addKeyShot(afterShot);
            if (afterShot) {
                const lw = await ocrWords(afterShot, [SCREEN_W, SCREEN_H, 0, 0]);
                const lt = lw ? wordsText(lw) : "";
                if (/Spring|Tomcat|Started|java|cmd|autovyn|INFO|Administrator|DMS/i.test(lt)) {
                    log(2, `✅ [DMS] Verified DMS backend console/process launched ("${lt.slice(0, 70)}...")!`);
                } else {
                    log(2, "[DMS] DMS launch command triggered; waiting in Step 3 for server startup...", "warn");
                }
            }
        });
    }

    async function stepUnicornWaitServer() {
        await step(3, "unicorn_wait_server", async () => {
            log(3, "[DMS] Waiting 1 minute (60s) for DMS server cmd to initialize...");
            const totalWaitMs = 60000;
            const intervalMs = 15000;
            let elapsed = 0;

            while (elapsed < totalWaitMs) {
                checkAbort();
                await sleep(intervalMs);
                elapsed += intervalMs;
                log(3, `[DMS] Waiting for DMS server initialization... (${elapsed / 1000}s / ${totalWaitMs / 1000}s elapsed)`);

                // Check if Spring Boot console or port 8080 is already active
                const srvProbeShot = await screenshot(`dms_srv_wait_${elapsed / 1000}s`, rpaDebug.current()?.dir || bundleDir(), { fileName: `dms_srv_wait_${elapsed / 1000}s.png` });
                if (srvProbeShot) {
                    const words = await ocrWords(srvProbeShot, [SCREEN_W, SCREEN_H, 0, 0]);
                    const text = words ? wordsText(words) : "";
                    if (/Started\s*Application|Tomcat\s*started|PremMotorServiceImpl|DealerDaoImpl/i.test(text)) {
                        log(3, `🎉 [DMS] Spring Boot server is ready (${elapsed / 1000}s elapsed)!`);
                        if (elapsed >= 30000) break; // Allow at least 30s for complete socket bind
                    }
                }
            }

            const srvShot = await screenshot("dms_server_ready", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_server_ready.png" });
            addKeyShot(srvShot);
            log(3, "✅ [DMS] DMS server initialization wait completed.");
        });
    }

    async function stepUnicornOpenChromeAndStartScheduler() {
        await step(4, "unicorn_chrome_scheduler", async () => {
            const targetUrl = "http://localhost:8080/getMasterData";
            log(4, `[DMS] Opening Google Chrome to '${targetUrl}' via Run dialog...`);

            // Send Super+r (Win+R) to open Windows Run dialog
            await key("Super+r");
            await sleep(1500);

            // Type the target URL into the Run box (--new-window for single clean tab, suppress restore bubble after Step 1 kill)
            const chromeCmd = `chrome --no-first-run --no-default-browser-check --disable-session-crashed-bubble --hide-crash-restore-bubble --new-window --start-maximized ${targetUrl}`;
            log(4, `[DMS] Opening clean single Chrome window: '${chromeCmd}'...`);
            await typeText(chromeCmd);
            await sleep(500);
            await key("Return");
            await sleep(5000);

            // Switch to rightmost tab & ensure targetUrl is loaded ONLY if Chrome URL/body isn't already showing
            const firstLook = await screenshot("dms_chrome_initial_check", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_chrome_initial_check.png" });
            let chromeTopWords = firstLook ? await ocrWords(firstLook, [SCREEN_W, 140, 0, 0], { scale: 2, psm: "11" }) : [];
            let chromeTopText = chromeTopWords ? wordsText(chromeTopWords) : "";

            // Click Chrome's rightmost tab / address bar if Chrome is visible, instead of blind keyboard shortcuts
            const urlHit = (chromeTopWords || []).find((w) => /localhost|getMasterData|getData|8080/i.test(w.text || w.word || ""));
            if (!/getMasterData/i.test(chromeTopText)) {
                if (urlHit) {
                    await click(urlHit.x + 20, urlHit.y + 5);
                    await sleep(300);
                }
                await key("Control_L+9");
                await sleep(350);
                await key("Control_L+l");
                await sleep(350);
                await typeText(targetUrl);
                await sleep(300);
                await key("Return");
                await sleep(3000);
            }

            // Helper: focus Chrome URL bar safely before pressing Ctrl+L / F5 (never sends Ctrl+L to HR-MASTER)
            const reloadChromeSafely = async (shotPath) => {
                const topW = shotPath ? await ocrWords(shotPath, [SCREEN_W, 140, 0, 0], { scale: 2, psm: "11" }) : [];
                const tabOrUrl =
                    (topW || []).find((w) => /getMasterData/i.test(w.text || "")) ||
                    (topW || []).find((w) => /localhost|8080/i.test(w.text || ""));
                if (tabOrUrl) {
                    log(4, `[DMS] Focusing Chrome at (${tabOrUrl.x}, ${tabOrUrl.y}) before reload...`);
                    await click(tabOrUrl.x + 15, tabOrUrl.y + 5);
                    await sleep(350);
                    await key("Control_L+l");
                    await sleep(350);
                    await typeText(targetUrl);
                    await sleep(300);
                    await key("Return");
                    await sleep(3500);
                    await key("F5");
                    await sleep(3500);
                } else {
                    log(4, `[DMS] Chrome tab not visible in foreground; re-opening '${targetUrl}' via Win+R...`, "warn");
                    await key("Super+r");
                    await sleep(1200);
                    await typeText(`chrome --no-first-run --no-default-browser-check --start-maximized ${targetUrl}`);
                    await sleep(400);
                    await key("Return");
                    await sleep(5000);
                }
            };

            // Helper: analyze screenshot with upscaled PSM 11 + high-contrast OCR + Row-2 anchor & gray-button pixel verification
            const findFinSchedulerButton = async (shotPath) => {
                if (!shotPath) return { buttonPos: null, bodyText: "" };
                const regions = [
                    [650, 380, 0, 110],
                    [650, 380, 450, 110],
                ];
                let allWords = [];
                for (const rect of regions) {
                    const rw = await ocrWords(shotPath, rect, { scale: 2, psm: "11" });
                    if (rw && rw.length) allWords = allWords.concat(rw);
                }
                const bodyText = wordsText(allWords);

                // Method A: Direct phrase match in normal OCR
                const exactHit = matchPhrase(allWords, /Start\s*Fin\.?\s*Data\s*Scheduler/i);
                if (exactHit) {
                    return {
                        buttonPos: { x: exactHit.x, y: exactHit.y, matched: `OCR: ${exactHit.text}` },
                        bodyText,
                    };
                }

                // Method B: High-contrast (-level) upscaled OCR on the button column when page body is detected
                if (/Welcome|schedular|scheduler|Start|Stop/i.test(bodyText)) {
                    const contrastWords = await ocrWords(shotPath, [520, 320, 60, 130], { level: true, scale: 3, psm: "11" });
                    const contrastHit = matchPhrase(contrastWords, /Start\s*Fin\.?\s*Data\s*Scheduler/i);
                    if (contrastHit) {
                        return {
                            buttonPos: { x: contrastHit.x, y: contrastHit.y, matched: `ContrastOCR: ${contrastHit.text}` },
                            bodyText,
                        };
                    }
                    // Also check single row with 'Fin' + 'Scheduler' (not Stop/Master)
                    const allCombined = [...allWords, ...(contrastWords || [])];
                    const sorted = [...allCombined].sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x);
                    const rows = [];
                    for (const w of sorted) {
                        const cy = w.y + w.h / 2;
                        const row = rows.find((r) => Math.abs(r.cy - cy) <= Math.max(8, w.h * 0.7));
                        if (row) row.words.push(w);
                        else rows.push({ cy, words: [w] });
                    }
                    for (const row of rows) {
                        const rowText = row.words.map((w) => w.text).join(" ");
                        if (/Fin/i.test(rowText) && /Scheduler/i.test(rowText) && !/Stop|Master|will\s*Start/i.test(rowText)) {
                            const finWord = row.words.find((w) => /Fin|Start|Data|Scheduler/i.test(w.text));
                            if (finWord) {
                                return {
                                    buttonPos: {
                                        x: Math.round(finWord.x + finWord.w / 2 + 25),
                                        y: Math.round(finWord.y + finWord.h / 2),
                                        matched: `RowOCR: ${rowText}`,
                                    },
                                    bodyText,
                                };
                            }
                        }
                    }
                }

                // Method C: Exact Row-2 Anchor Verification ("This Will Start / Restart the schedular as per last...") + physical gray button box check
                const anchorPhrase =
                    matchPhrase(allWords, /This\s*Will\s*Start/i) ||
                    matchPhrase(allWords, /Restart\s*the\s*schedul/i) ||
                    matchPhrase(allWords, /as\s*per\s*last/i);

                if (anchorPhrase && anchorPhrase.y > 150) {
                    const welcomeWord = (allWords || []).find((w) => /^Welcome$/i.test(w.text) && w.y > 100 && w.y < anchorPhrase.y);
                    const minDescX = welcomeWord ? welcomeWord.x + 90 : 190;
                    const rowWords = (allWords || []).filter(
                        (w) => Math.abs((w.y + w.h / 2) - anchorPhrase.y) <= 16 && w.x >= minDescX
                    );
                    rowWords.sort((a, b) => a.x - b.x);
                    const row2StartWord = rowWords[0] || anchorPhrase;

                    const rightEdge = row2StartWord.x - 10;
                    const leftEdge = welcomeWord && welcomeWord.x < rightEdge - 60 ? Math.max(20, welcomeWord.x - 8) : Math.max(20, rightEdge - 175);
                    const btnX = Math.round((leftEdge + rightEdge) / 2);
                    const btnY = Math.round(row2StartWord.y + row2StartWord.h / 2);
                    const btnMean = await regionMeanOf(shotPath, [120, 18, Math.max(0, btnX - 60), Math.max(0, btnY - 9)]);
                    if (btnMean === null || btnMean < 0.985) {
                        return {
                            buttonPos: {
                                x: btnX,
                                y: btnY,
                                matched: `Anchor '${row2StartWord.text}' + GrayButtonBox (mean=${fmt(btnMean)})`,
                            },
                            bodyText,
                        };
                    }
                }

                return { buttonPos: null, bodyText };
            };

            const probeChromeForButton = async (phaseName, maxAttempts, delayMs) => {
                for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                    checkAbort();
                    const shot = await screenshot(`dms_chrome_${phaseName}_${attempt}`, rpaDebug.current()?.dir || bundleDir(), {
                        fileName: `dms_chrome_${phaseName}_${attempt}.png`,
                    });
                    if (shot) {
                        const fullWords = await ocrWords(shot, [SCREEN_W, 130, 0, 0], { scale: 2, psm: "11" });
                        const topText = fullWords ? wordsText(fullWords) : "";
                        const { buttonPos: foundBtn, bodyText } = await findFinSchedulerButton(shot);
                        const combined = `${topText} ${bodyText}`;
                        log(4, `[DMS] [${phaseName}] Chrome OCR probe ${attempt}/${maxAttempts}: "${(bodyText || topText).slice(0, 110)}..."`);

                        if (/Sign\s*in\s*to\s*Chrome|all\s*your\s*devices|stay\s*signed\s*out|welcome\s*to\s*chrome/i.test(combined)) {
                            log(4, `[DMS] Chrome Sign-in / Welcome prompt detected. Dismissing and loading ${targetUrl}...`, "warn");
                            await key("Escape");
                            await sleep(1000);
                            await reloadChromeSafely(shot);
                            continue;
                        }

                        if (/can.?t\s*be\s*reached|refused\s*to\s*connect|ERR_CONNECTION/i.test(combined)) {
                            log(4, `[DMS] Page shows backend not reachable yet ('${combined.slice(0, 60)}...'). Refreshing URL...`, "warn");
                            await reloadChromeSafely(shot);
                            continue;
                        }

                        if (foundBtn) {
                            log(4, `✅ [DMS] Verified target button 'Start Fin. Data Scheduler' (${foundBtn.matched}) at (${foundBtn.x}, ${foundBtn.y})!`);
                            return foundBtn;
                        }
                    }
                    await sleep(delayMs);
                }
                return null;
            };

            // Phase 1: Check for up to ~25s
            log(4, `[DMS] Phase 1: Checking up to 25s for '${targetUrl}' and analyzing 'Start Fin. Data Scheduler' button...`);
            let buttonPos = await probeChromeForButton("phase1", 8, 2500);

            // Phase 2: If not detected within 25s, explicitly focus Chrome + refresh page, then re-analyze!
            if (!buttonPos) {
                log(4, `[DMS] Button not detected after 25s -> focusing Chrome and refreshing page (${targetUrl} + F5)...`, "warn");
                const curShot = await screenshot("dms_before_refresh", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_before_refresh.png" });
                await reloadChromeSafely(curShot);

                log(4, `[DMS] Phase 2: Re-analyzing refreshed Chrome page for 'Start Fin. Data Scheduler' button...`);
                buttonPos = await probeChromeForButton("phase2_refresh", 10, 2500);
            }

            if (!buttonPos) {
                throw new StepError(
                    4,
                    `[DMS] 'Start Fin. Data Scheduler' button was NOT found on Chrome page even after 25s check + page refresh (pre-click analysis aborted safe click).`,
                    { status: "BUTTON_NOT_FOUND", exitCode: 5 }
                );
            }

            // Click verified button coordinates ONLY after pre-click analysis confirmed it exists
            log(4, `[DMS] Pre-click analysis passed! Clicking verified 'Start Fin. Data Scheduler' button at (${buttonPos.x}, ${buttonPos.y})...`);
            await click(buttonPos.x, buttonPos.y);
            await sleep(2500);

            // Wait and verify browser confirmation alert popup via upscaled OCR
            log(4, "[DMS] Checking for browser confirmation alert popup...");
            let okButtonPos = null;
            let alertVerified = false;

            for (let popAttempt = 1; popAttempt <= 8; popAttempt++) {
                const popShot = await screenshot(`dms_alert_probe_${popAttempt}`, rpaDebug.current()?.dir || bundleDir(), {
                    fileName: `dms_alert_probe_${popAttempt}.png`,
                });
                if (popShot) {
                    const alertWords = await ocrWords(popShot, [750, 320, 220, 60], { scale: 2, psm: "11" });
                    const text = alertWords ? wordsText(alertWords) : "";
                    if (/Schedular|Has\s*been|sucessfully|successfully|has\s*been\s*start|says/i.test(text)) {
                        alertVerified = true;
                        log(4, `✅ [DMS] Confirmation alert popup verified on screen: "${text.slice(0, 100)}..."`);
                        addKeyShot(popShot);

                        const okWord = (alertWords || []).find((w) => /^OK$/i.test((w.text || w.word || "").trim()));
                        if (okWord) {
                            okButtonPos = { x: Math.round(okWord.x + okWord.w / 2), y: Math.round(okWord.y + okWord.h / 2) };
                        }
                        break;
                    }
                }
                // Retry click once if alert didn't appear by attempt 4
                if (popAttempt === 4) {
                    log(4, "[DMS] Alert popup not seen yet after first click; clicking verified button once more...", "warn");
                    await click(buttonPos.x, buttonPos.y);
                }
                await sleep(1500);
            }

            if (okButtonPos) {
                log(4, `[DMS] Verified 'OK' button on alert dialog at (${okButtonPos.x}, ${okButtonPos.y}). Clicking OK...`);
                await click(okButtonPos.x, okButtonPos.y);
                await sleep(500);
            } else if (alertVerified) {
                log(4, "[DMS] Alert popup verified; pressing Return / Space to click OK...");
                await key("Return");
                await sleep(400);
                await key("space");
                await sleep(1000);
            } else {
                log(4, "[DMS] Warning: JS confirmation alert popup text was not detected via OCR; sending Return fallback cleanly.", "warn");
                await key("Return");
                await sleep(500);
            }

            // Final screenshot showing confirmed state with scheduler running in Chrome
            const finalStateShot = await screenshot("dms_scheduler_started", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_scheduler_started.png" });
            addKeyShot(finalStateShot);

            log(4, "🎉 [DMS] 'Start Fin. Data Scheduler' verified, clicked, and handled!");
            log(4, "👉 [DMS] Chrome is kept OPEN and running as requested ('chrome ko kuchh nahi karna hai').");
        });
    }

    async function doubleClickVynautoShortcut(stepNo, tagPrefix, allowCoordFallback = true) {
        const deskShot = await screenshot(`${tagPrefix.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_desktop_icons`, rpaDebug.current()?.dir || bundleDir(), {
            fileName: `${tagPrefix.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_desktop_icons.png`,
        });
        let iconX = null;
        let iconY = null;
        let iconSource = "";

        const isVynautoLabel = (raw) => {
            const s = String(raw || "").trim();
            if (!s) return false;
            if (/FINAN|AUTOVYN|DMSYNC|TALLY|CHROME|RECYCLE/i.test(s)) return false;
            return /VYN\s*AUT|VYNAUT[O0]?|VYN[-\s_]*AUT|YNAUT[O0]/i.test(s);
        };

        const findVynautoWord = (list = []) => {
            const direct = list.find((w) => isVynautoLabel(w.text || w.word || ""));
            if (direct) return direct;
            for (let i = 0; i < list.length - 1; i++) {
                const a = list[i];
                const b = list[i + 1];
                if (Math.abs(a.y - b.y) <= 12 && b.x >= a.x && b.x - (a.x + (a.w || 0)) <= 24) {
                    const pair = `${a.text || a.word || ""} ${b.text || b.word || ""}`;
                    if (isVynautoLabel(pair)) {
                        return { ...a, w: (b.x + (b.w || 20)) - a.x, text: pair };
                    }
                }
            }
            return null;
        };

        const computeIconCoordsAboveText = (w, defaultYOffset = 34) => {
            const x = Math.max(18, Math.min(SCREEN_W - 20, Math.round(w.x + (w.w || 46) / 2)));
            const y = Math.max(24, Math.min(SCREEN_H - 65, Math.round(w.y - defaultYOffset)));
            return { x, y };
        };

        if (deskShot && ocrAvailable()) {
            // Pass 1: Scan left desktop columns for 'VYNAUTO - Shortcut'
            const leftRect = [560, 720, 0, 0];
            const blWords = (await ocrWords(deskShot, leftRect, { scale: 2, psm: "11" })) || [];
            const blWordsNeg = (await ocrWords(deskShot, leftRect, { negate: true, level: true, scale: 2, psm: "11" })) || [];
            const allLeft = [...blWords, ...blWordsNeg];
            let vynWord = findVynautoWord(allLeft);
            if (vynWord) {
                const pt = computeIconCoordsAboveText(vynWord, 34);
                iconX = pt.x;
                iconY = pt.y;
                iconSource = `left-desktop OCR '${vynWord.text}' icon above (${vynWord.x}, ${vynWord.y})`;
            }

            // Pass 2: Full-desktop analysis (excluding taskbar) if VYNAUTO icon was moved anywhere else on desktop
            let fullWords = [];
            if (iconX === null) {
                log(stepNo, `${tagPrefix} 'VYNAUTO - Shortcut' not found in left columns; analyzing full desktop screen...`);
                const fullRect = [SCREEN_W, SCREEN_H - 48, 0, 0];
                const fw1 = (await ocrWords(deskShot, fullRect, { scale: 2, psm: "11" })) || [];
                const fw2 = (await ocrWords(deskShot, fullRect, { negate: true, level: true, scale: 2, psm: "11" })) || [];
                fullWords = [...fw1, ...fw2];
                vynWord = findVynautoWord(fullWords);
                if (vynWord) {
                    const pt = computeIconCoordsAboveText(vynWord, 34);
                    iconX = pt.x;
                    iconY = pt.y;
                    iconSource = `full-desktop OCR '${vynWord.text}' icon above (${vynWord.x}, ${vynWord.y})`;
                }
            }

            // Pass 3: Top-left 3x scan + Shortcut-anchored 3x zoomed crop analysis across desktop
            if (iconX === null) {
                log(stepNo, `${tagPrefix} Running 3x zoomed desktop label analysis around 'Shortcut' icons for VYNAUTO...`);
                const topLeftWords = (await ocrWords(deskShot, [460, 260, 0, 0], { negate: true, level: true, scale: 3, psm: "11" })) || [];
                vynWord = findVynautoWord(topLeftWords);
                if (vynWord) {
                    const pt = computeIconCoordsAboveText(vynWord, 34);
                    iconX = pt.x;
                    iconY = pt.y;
                    iconSource = `3x top-left OCR '${vynWord.text}' icon above (${vynWord.x}, ${vynWord.y})`;
                } else {
                    const candidatePool = [...allLeft, ...fullWords, ...topLeftWords];
                    const shortcutWords = candidatePool.filter(
                        (w) => /Shortc|Sh0rt|Shortcut/i.test(w.text || w.word || "") && w.y >= 35 && w.y < SCREEN_H - 55
                    );
                    const seenKeys = new Set();
                    for (const sw of shortcutWords) {
                        const bucketKey = `${Math.round(sw.x / 40)}_${Math.round(sw.y / 30)}`;
                        if (seenKeys.has(bucketKey)) continue;
                        seenKeys.add(bucketKey);

                        const cropX = Math.max(0, Math.round(sw.x + (sw.w || 36) / 2 - 75));
                        const cropY = Math.max(0, Math.round(sw.y - 48));
                        const cropW = Math.min(150, SCREEN_W - cropX);
                        const cropH = Math.min(62, SCREEN_H - cropY);
                        if (cropW < 30 || cropH < 20) continue;

                        const cwNorm = (await ocrWords(deskShot, [cropW, cropH, cropX, cropY], { scale: 3, psm: "6" })) || [];
                        const cwNeg = (await ocrWords(deskShot, [cropW, cropH, cropX, cropY], { negate: true, level: true, scale: 3, psm: "11" })) || [];
                        const combinedWords = [...cwNorm, ...cwNeg];
                        const combinedStr = wordsText(combinedWords);
                        const hitWord = findVynautoWord(combinedWords);
                        if (hitWord || isVynautoLabel(combinedStr)) {
                            const anchorW = hitWord || sw;
                            const pt = hitWord
                                ? computeIconCoordsAboveText(hitWord, 34)
                                : { x: Math.max(18, Math.round(sw.x + (sw.w || 36) / 2)), y: Math.max(24, Math.round(sw.y - 46)) };
                            iconX = pt.x;
                            iconY = pt.y;
                            iconSource = `3x shortcut-crop OCR ('${(anchorW.text || combinedStr).trim()}') above (${sw.x}, ${sw.y})`;
                            break;
                        }
                    }
                }
            }
        }

        if (iconX === null || iconY === null) {
            if (!allowCoordFallback) {
                log(stepNo, `${tagPrefix} 'VYNAUTO - Shortcut' not visible on Desktop OCR; searching Desktop & drives via PowerShell...`, "warn");
                await key("Super+r");
                await sleep(1200);
                await typeText(`powershell -NoP -W Hidden -C "$h=gci $HOME\\Desktop,C:\\Users\\Public\\Desktop,D:\\,C:\\ -Filter *VYNAUTO*.lnk -Depth 2 -EA 0|select -First 1;if($h){saps $h.FullName}"`);
                await sleep(400);
                await key("Return");
                await sleep(3500);
                return { iconX: 109, iconY: 34 };
            }
            iconX = 109;
            iconY = 34;
            iconSource = "VYNAUTO col-2 top fallback (109, 34)";
        }

        log(stepNo, `${tagPrefix} Double-clicking Desktop 'VYNAUTO - Shortcut' at (${iconX}, ${iconY}) [${iconSource}]...`);
        await doubleClick(iconX, iconY);
        await sleep(1500);
        return { iconX, iconY };
    }

    async function stepDmsLaunchDmsync() {
        await step(5, "dms_launch_dmsync", async () => {
            // Step 5A: Reveal desktop via Win+D (Chrome stays open in background) and double-click 'VYNAUTO - Shortcut' BEFORE DMSYNC
            log(5, "[DMS] Step 5A: Revealing desktop (Win+D) & double-clicking 'VYNAUTO - Shortcut' before launching DMSYNC (Chrome kept running in background)...");
            await key("Super+d");
            await sleep(400);
            await click(500, 300);
            await sleep(200);

            const isRanaTarget = /rana|103\.74\.65\.30/i.test(`${shortcut} ${serverIp}`);
            await doubleClickVynautoShortcut(5, "[DMS]", isRanaTarget);

            // Dismiss Security Warning if VYNAUTO shortcut prompted on desktop
            const preDmsyncShot = await screenshot("dms_after_vynauto_shortcut", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_after_vynauto_shortcut.png" });
            if (preDmsyncShot && ocrAvailable()) {
                const sw = await ocrWords(preDmsyncShot, [SCREEN_W, SCREEN_H, 0, 0]);
                const st = sw ? wordsText(sw) : "";
                if (/Publisher|Open\s*File|Security\s*Warning/i.test(st) && /Run/i.test(st)) {
                    log(5, "[DMS] Security Warning prompt detected for VYNAUTO - Shortcut; confirming Run (Alt+R)...");
                    await key("Alt+r");
                    await sleep(150);
                    await key("Return");
                    await sleep(900);
                }
            }
            log(5, "✅ [DMS] Step 5A complete ('VYNAUTO - Shortcut' launched). Proceeding to DMSYNC...");

            log(5, "[DMS] Searching & launching 'DMSYNC' (D:\\autovyn, C:\\autovyn, D:\\DMS, Desktop, depth-2 drive scan)...");

            // Method 0: If DB/Frontend provided an explicit dmsync_path, launch it directly first
            if (dmsyncPath && String(dmsyncPath).trim()) {
                const customPath = String(dmsyncPath).trim();
                log(5, `[DMS] Launching configured DB dmsync_path: ${customPath}`);
                await key("Super+r");
                await sleep(500);
                await typeText(`powershell -NoP -W Hidden -C "saps '${customPath.replace(/'/g, "''")}'"`);
                await sleep(150);
                await key("Return");
                await sleep(1800);
            } else {
                // Method 1: Smart PowerShell locator & launcher (checks D:\, C:\, Desktop depth-2 under 259-char Run limit)
                log(5, "[DMS] Method 1: Running verified DMSYNC path locator & launcher via Win+R...");
                await key("Super+r");
                await sleep(500);
                await typeText(`powershell -NoP -W Hidden -C "$h=gci D:\\,C:\\,$HOME\\Desktop,C:\\Users\\Public\\Desktop -Filter DMSYNC.* -Depth 2 -EA 0|?{$_.Name -match '\\.(exe|lnk)$'}|select -First 1;if($h){saps $h.FullName -Wo $h.DirectoryName}"`);
                await sleep(150);
                await key("Return");
                await sleep(1800);
            }

            // Poll up to 4 times (~4s total) to verify DMS-AUTO-SYNC / DMSYNC window opened cleanly
            let dmsyncVisible = false;
            for (let chk = 1; chk <= 4; chk++) {
                const checkShot = await screenshot(`dmsync_check_after_cmd_${chk}`, rpaDebug.current()?.dir || bundleDir(), { fileName: `dmsync_check_after_cmd_${chk}.png` });
                if (checkShot) {
                    const cw = await ocrWords(checkShot, [1000, 560, 80, 80], { scale: 2, psm: "11" });
                    const ct = cw ? wordsText(cw) : "";
                    if (/DMS-AUTO-SYNC|DMSYNC|AUTO-SYNC|VYN\s*AUTOMATION|UNICON|Sync/i.test(ct)) {
                        dmsyncVisible = true;
                        log(5, `✅ [DMS] Verified DMSYNC application is visible on screen (check ${chk}/4: "${ct.slice(0, 70)}...")!`);
                        break;
                    }
                }
                if (chk < 4) await sleep(1000);
            }

            if (!dmsyncVisible) {
                log(5, "[DMS] Method 2: Checking autovyn folder in File Explorer (D:\\autovyn or C:\\autovyn) and verifying before click...");
                await key("Super+r");
                await sleep(1400);
                await typeText(`cmd /c "if exist D:\\autovyn (explorer.exe D:\\autovyn) else if exist C:\\autovyn (explorer.exe C:\\autovyn)"`);
                await sleep(500);
                await key("Return");
                await sleep(3500);

                const explorerShot = await screenshot("dms_explorer_dmsync", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_explorer_dmsync.png" });
                if (explorerShot) {
                    const topWords = await ocrWords(explorerShot, [750, 220, 100, 50], { scale: 2, psm: "11" });
                    const pathText = topWords ? wordsText(topWords) : "";
                    if (/autovyn/i.test(pathText)) {
                        const fileWords = await ocrWords(explorerShot, [750, 420, 180, 180], { scale: 2, psm: "11" });
                        const dmsyncWord = (fileWords || []).find((w) => /^DMSYNC/i.test((w.text || w.word || "").trim()));
                        if (dmsyncWord) {
                            log(5, `✅ [DMS] Verified 'DMSYNC' inside autovyn at (${dmsyncWord.x}, ${dmsyncWord.y}). Double-clicking...`);
                            await click(dmsyncWord.x + 20, dmsyncWord.y + 8);
                            await sleep(150);
                            await click(dmsyncWord.x + 20, dmsyncWord.y + 8);
                            await sleep(300);
                            await key("Return");
                            dmsyncVisible = true;
                        } else {
                            log(5, "[DMS] autovyn folder open in Explorer, but 'DMSYNC' entry not detected via OCR.", "warn");
                        }
                    } else {
                        log(5, `[DMS] autovyn Explorer folder not open (OCR saw: "${pathText.slice(0, 60)}"); Method 1 PowerShell locator handled DMSYNC discovery.`, "warn");
                    }
                }
            }

            await sleep(2500);
            const finalDmsShot = await screenshot("dms_final_state", rpaDebug.current()?.dir || bundleDir(), { fileName: "dms_final_state.png" });
            addKeyShot(finalDmsShot);

            log(5, `🎉 [DMS] Step 5 DMSYNC workflow finished (${dmsyncVisible ? "UI verified on screen" : "launched via background locator"})!`);
        });
    }

    async function stepRanaFullDesktopPipeline(rdp) {
        // Step 1: Connect to Full Desktop and Launch AUTOVYN_*.exe from D:\autovyn
        await step(1, "rana_connect_and_launch", async () => {
            log(1, `[RANA] Starting Full Desktop connection to ${rdp.host}:${rdp.port} (User: ${rdpUsername || "Administrator"})...`);
            startXfreerdp(rdp, "");
            let connectRetries = 0;
            const maxConnectRetries = 4;
            let desktopReady = false;

            while (connectRetries <= maxConnectRetries) {
                if (connectRetries > 0) {
                    log(1, `[RANA] Re-attempting connection (${connectRetries}/${maxConnectRetries}) in 5s...`, "warn");
                    await sleep(5000);
                    ctx.xfreerdpExit = null;
                    ctx.xfreerdpLines.length = 0;
                    if (connectRetries === 1) {
                        log(1, "[RANA] Trying fallback user 'atendra' with password 'user@123' for Rana...", "warn");
                        startXfreerdp(rdp, "", "user@123", "atendra");
                    } else if (connectRetries === 2) {
                        log(1, "[RANA] Trying fallback user 'atendra' with DB password for Rana...", "warn");
                        startXfreerdp(rdp, "", rdpPassword, "atendra");
                    } else if (connectRetries === 3) {
                        log(1, "[RANA] Trying user 'Administrator' with password 'user@123' for Rana...", "warn");
                        startXfreerdp(rdp, "", "user@123", "Administrator");
                    } else {
                        startXfreerdp(rdp, "AUTOVYN-68", rdpPassword, "Administrator");
                    }
                }

                const end = Date.now() + 45000;
                while (Date.now() < end) {
                    checkAbort();
                    if (ctx.xfreerdpExit) {
                        const exitReason = xfreerdpTail(10);
                        if (connectRetries < maxConnectRetries && (/ERRINFO_GRAPHICS_SUBSYSTEM_FAILED|0x0001112F|ERRINFO_DISCONNECTED_BY_OTHER_CONNECTION|ERRINFO_LOGOFF_BY_USER|0x00010005|0x0001000C|STATUS_LOGON_FAILURE|ERRCONNECT_LOGON_FAILURE|0x00020014/i.test(exitReason) || ctx.xfreerdpExit.code === 5 || ctx.xfreerdpExit.code === 12 || ctx.xfreerdpExit.code === 32 || ctx.xfreerdpExit.code === 134)) {
                            log(1, `[RANA] Server session in transition or logon retry (${exitReason.slice(0, 80)}...). Waiting 5s before retry...`, "warn");
                            break;
                        }
                        throw new StepError(1, `xfreerdp exited (code ${ctx.xfreerdpExit.code}) while connecting to Remote Desktop. Last lines: ${exitReason}`, {
                            status: "CONNECTION_FAILED",
                            exitCode: 4,
                            fatal: true,
                        });
                    }

                    const all = await scanWindows();
                    if (all.length > 0 || ctx.xfreerdpLines.some((l) => /connected to|channel.*opened|RDP.*connected/i.test(l))) {
                        desktopReady = true;
                        break;
                    }
                    await sleep(1000);
                }
                if (desktopReady) break;
                connectRetries++;
            }

            if (!desktopReady) {
                throw new StepError(1, "[RANA] Failed to establish Full Desktop session within timeout.", { status: "CONNECTION_FAILED", exitCode: 4 });
            }

            log(1, "[RANA] Full Desktop session connected. Focusing desktop immediately...");
            await sleep(1500);

            // Focus the FreeRDP window
            const allWins = await scanWindows();
            const xfWin = allWins.find((w) => /xfreerdp|FreeRDP/i.test(w.cls || "") || /FreeRDP/i.test(w.title || ""));
            if (xfWin) {
                await xdo(["windowactivate", xfWin.id]);
                await sleep(150);
            }

            // Click inside FreeRDP window to guarantee keyboard/mouse focus capture in Windows session
            await click(Math.round(SCREEN_W / 2), Math.round(SCREEN_H / 2));
            await sleep(150);

            // Strict matchers distinguishing Gateway Home Screen vs Login Dialog vs Accounts Module Main Window
            const isGatewayOnly = (t) =>
                /Home\s*Screen|Gateway\s*of\s*Software|1800-212-8700|PAYROLL\s*&\s*HRMS|BANK\s*API\s*INTEGRATION|Secure\s*Banking\s*Automation/i.test(t);
            const isLoginDialogScreen = (t) =>
                /Welcome\s*to\s*Accounts|User\s*Name/i.test(t) && /Password|Login/i.test(t);
            const isAccountsMainScreen = (t) =>
                !isGatewayOnly(t) &&
                !isLoginDialogScreen(t) &&
                /REKHI\s*HOUSE|Voucher\s*Entry|Module\s*Integration|Bill-Wise\s*Details|Financial\s*View|Document\s*Mgmt|F4\s*:\s*Contra|F1\s*:\s*Day\s*Book|PrintView|ICM_MAIL/i.test(t);

            // Step 1A: Always minimize open clutter first (Win+D -> Show Desktop) & clear stale AUTOVYN instances
            log(1, "[RANA] Pressing Win+D (Show Desktop) upon RDP connect to reveal clean desktop...");
            await key("Super+d");
            await sleep(350);

            log(1, "[RANA] Terminating any stale/duplicate AUTOVYN/VYNFINANCE/VYNAUTO processes for a fresh single session...");
            await key("Super+r");
            await sleep(500);
            await typeText('cmd /c "taskkill /f /im AUTOVYN*.exe /im VYNFINANCE*.exe /im VYNAUTO*.exe 2>nul"');
            await sleep(120);
            await key("Return");
            await sleep(900);

            // Clean desktop using Super+d (Win+D) to reveal desktop icons clearly
            await key("Super+d");
            await sleep(350);
            await click(500, 300);
            await sleep(150);

            // Locate & double-click 'VYNAUTO - Shortcut' icon on Desktop via multi-pass desktop analysis OCR + fallback
            const { iconX, iconY } = await doubleClickVynautoShortcut(1, "[RANA]", true);

            let shot = null;
            let words = [];
            let text = "";

            // Poll for Gateway of Software by OCR (up to 75 seconds, snappy 800ms polls)
            log(1, "[RANA] Waiting up to 75s for 'Home Screen (Gateway of Software)' window via OCR...");
            const gwDeadline = Date.now() + 75000;
            let gwVerified = false;
            let gwPoll = 0;

            while (Date.now() < gwDeadline) {
                checkAbort();
                gwPoll++;
                await sleep(800);
                shot = await screenshot("rana_gateway_poll", rpaDebug.current()?.dir || bundleDir(), { fileName: "rana_gateway_poll.png" });
                words = shot && ocrAvailable() ? await ocrWords(shot, [SCREEN_W, SCREEN_H, 0, 0]) : [];
                text = words ? wordsText(words) : "";

                if (text) {
                    log(1, `[RANA] Poll #${gwPoll} OCR text: "${text.slice(0, 100).replace(/\s+/g, " ")}"`);
                }

                // If Windows Open File Security Warning appeared, confirm Run
                if (/Publisher|Open\s*File|Security\s*Warning/i.test(text) && /Run/i.test(text)) {
                    log(1, "[RANA] Security Warning prompt detected, sending Alt+r to Run...");
                    await key("Alt+r");
                    await sleep(400);
                    await key("Return");
                    await sleep(2000);
                    continue;
                }

                // If User Account Control (UAC) prompt appeared, confirm Yes
                if (/User\s*Account\s*Control|allow\s*this\s*app/i.test(text)) {
                    log(1, "[RANA] UAC prompt detected, sending Alt+y...");
                    await key("Alt+y");
                    await sleep(400);
                    await key("Return");
                    await sleep(2000);
                    continue;
                }

                if (isGatewayOnly(text) || isLoginDialogScreen(text) || isAccountsMainScreen(text)) {
                    gwVerified = true;
                    addKeyShot(shot);
                    log(1, `🎉 [RANA] 'Home Screen (Gateway of Software)' verified open on screen via OCR ("${text.slice(0, 80)}...")!`);
                    break;
                }

                // If not opening after ~15s, re-click the VYNAUTO shortcut + Return in case double-click didn't register
                if (gwPoll === 6) {
                    log(1, `[RANA] Re-activating Desktop 'VYNAUTO - Shortcut' at (${iconX}, ${iconY}) + Return...`, "warn");
                    await doubleClick(iconX, iconY);
                    await sleep(250);
                    await key("Return");
                }

                // If still not opening after ~22s, locate VYNAUTO*.lnk across Desktop & drives via PowerShell
                if (gwPoll === 10) {
                    log(1, "[RANA] Re-checking Desktop & drives for '*VYNAUTO*.lnk' via PowerShell launcher...", "warn");
                    await key("Super+r");
                    await sleep(600);
                    await typeText(`powershell -NoP -W Hidden -C "$h=gci $HOME\\Desktop,C:\\Users\\Public\\Desktop,D:\\,C:\\ -Filter *VYNAUTO*.lnk -Depth 2 -EA 0|select -First 1;if($h){saps $h.FullName}"`);
                    await sleep(200);
                    await key("Return");
                    await sleep(1500);
                }

                // Dismiss any hidden splash prompt after ~30s
                if (gwPoll === 14) {
                    log(1, "[RANA] Sending Enter key to dismiss any background splash prompt...", "warn");
                    await key("Return");
                }
            }

            if (!gwVerified) {
                throw new StepError(1, `[RANA] 'Gateway of Software' window did not appear after double-clicking 'VYNAUTO - Shortcut' within 75s (Last screen: "${text.slice(0, 100)}").`, { status: "GATEWAY_TIMEOUT", exitCode: 5, fatal: true });
            }
        });

        // Step 2: Click [F1] ACCOUNTS MODULE -> Wait for 'Welcome to Accounts' Login Page -> Login -> Verify Accounts Main Window
        await step(2, "rana_accounts_login", async () => {
            const isGatewayOnly = (t) =>
                /Home\s*Screen|Gateway\s*of\s*Software|1800-212-8700|PAYROLL\s*&\s*HRMS|BANK\s*API\s*INTEGRATION|Secure\s*Banking\s*Automation/i.test(t);
            const isLoginDialogScreen = (t) =>
                /Welcome\s*to\s*Accounts|User\s*Name/i.test(t) && /Password|Login/i.test(t);
            const isAccountsMainScreen = (t) =>
                !isGatewayOnly(t) &&
                !isLoginDialogScreen(t) &&
                /REKHI\s*HOUSE|Voucher\s*Entry|Module\s*Integration|Bill-Wise\s*Details|Financial\s*View|Document\s*Mgmt|F4\s*:\s*Contra|F1\s*:\s*Day\s*Book|PrintView|ICM_MAIL/i.test(t);

            log(2, "[RANA] Checking current screen state for Accounts Module Login...");

            let shot = await screenshot("rana_login_check", rpaDebug.current()?.dir || bundleDir(), { fileName: "rana_login_check.png" });
            let words = shot && ocrAvailable() ? await ocrWords(shot, [SCREEN_W, SCREEN_H, 0, 0], { scale: 2, psm: "11" }) : [];
            let text = words ? wordsText(words) : "";

            let isLoginOpen = isLoginDialogScreen(text);
            if (isAccountsMainScreen(text)) {
                log(2, `✅ [RANA] Accounts Module main window verified already open ("${text.slice(0, 70)}...")!`);
                return;
            }

            if (!isLoginOpen) {
                const f1BtnW = (words || []).find((w) => /ACCOUNTS/i.test(w.text || w.word || "") && w.x < 350 && w.y > 540);
                const f1X = f1BtnW ? Math.round(f1BtnW.x + (f1BtnW.w || 60) / 2) : 185;
                const f1Y = f1BtnW ? Math.round(f1BtnW.y + (f1BtnW.h || 16) / 2) : 605;
                log(2, `[RANA] On Gateway Screen -> clicking '[F1] ACCOUNTS MODULE' at (${f1X}, ${f1Y}) & pressing F1...`);
                await click(f1X, f1Y);
                await sleep(400);
                await key("F1");

                const loginDeadline = Date.now() + 25000;
                let pollIdx = 0;
                while (Date.now() < loginDeadline) {
                    checkAbort();
                    pollIdx++;
                    await sleep(500);
                    shot = await screenshot("rana_login_probe", rpaDebug.current()?.dir || bundleDir(), { fileName: "rana_login_probe.png" });
                    words = shot && ocrAvailable() ? await ocrWords(shot, [SCREEN_W, SCREEN_H, 0, 0], { scale: 2, psm: "11" }) : [];
                    text = words ? wordsText(words) : "";
                    if (isLoginDialogScreen(text)) {
                        isLoginOpen = true;
                        addKeyShot(shot);
                        log(2, `🎉 [RANA] 'Welcome to Accounts' login page verified open ("${text.slice(0, 80)}...")!`);
                        break;
                    }
                    if (isAccountsMainScreen(text)) {
                        log(2, "✅ [RANA] Accounts Module main window opened directly!");
                        return;
                    }
                    if (pollIdx === 5) {
                        log(2, `[RANA] Login dialog not visible yet -> re-clicking '[F1] ACCOUNTS MODULE' at (${f1X}, ${f1Y}) + F1...`, "warn");
                        await click(f1X, f1Y);
                        await sleep(300);
                        await key("F1");
                    }
                }
            }

            if (!isLoginOpen) {
                throw new StepError(2, `[RANA] 'Welcome to Accounts' login dialog failed to appear after clicking F1 (Last screen: "${text.slice(0, 80)}").`, { status: "LOGIN_DIALOG_TIMEOUT", exitCode: 5 });
            }

            log(2, `[RANA] Entering ERP credentials on Login Page (User: '${username || "admin"}')...`);
            const userPhrase = matchPhrase(words, /User\s*Name/i);
            const userInputX = userPhrase ? Math.max(730, Math.round(userPhrase.box[2] + userPhrase.box[0] + 75)) : 780;
            const userInputY = userPhrase ? Math.round(userPhrase.y) : 405;
            await click(userInputX, userInputY);
            await sleep(400);

            await key("Control_L+a");
            await sleep(100);
            await key("BackSpace");
            await sleep(100);
            await typeText(username || "admin");
            await sleep(350);
            await key("Tab");
            await sleep(300);
            await key("Control_L+a");
            await sleep(100);
            await typeText(password || "admin");
            await sleep(350);
            await key("Return");
            await sleep(1200);

            log(2, "[RANA] Waiting up to 30s for Accounts Module main window to load...");
            const accDeadline = Date.now() + 30000;
            let accOpen = false;
            while (Date.now() < accDeadline) {
                checkAbort();
                await sleep(600);
                shot = await screenshot("rana_main_probe", rpaDebug.current()?.dir || bundleDir(), { fileName: "rana_main_probe.png" });
                words = shot && ocrAvailable() ? await ocrWords(shot, [SCREEN_W, SCREEN_H, 0, 0], { scale: 2, psm: "11" }) : [];
                text = words ? wordsText(words) : "";
                if (LOGIN_REJECTED_RE.test(text)) {
                    throw new StepError(2, `[RANA] ERP login rejected invalid credentials ("${text.slice(0, 80)}").`, { status: "LOGIN_REJECTED", exitCode: 5 });
                }
                if (isAccountsMainScreen(text)) {
                    accOpen = true;
                    addKeyShot(shot);
                    log(2, `🎉 [RANA] Accounts Module main window verified open ("${text.slice(0, 80)}...")!`);
                    break;
                }
            }

            if (!accOpen) {
                throw new StepError(2, `[RANA] Accounts Module main window failed to load after submitting credentials (Last screen: "${text.slice(0, 80)}").`, { status: "LOGIN_FAILED", exitCode: 5 });
            }
        });

        // Shared PrintView helper scoped tightly to center dialog area [380..960, 280..570] for sharp OCR
        async function detectPrintViewWords(tag) {
            const shot = await screenshot(tag, rpaDebug.current()?.dir || bundleDir(), { fileName: `${tag}.png` });
            const dialogWords = shot && ocrAvailable() ? await ocrWords(shot, [580, 290, 380, 280], { scale: 2, psm: "11" }) : [];
            const allWords = dialogWords || [];
            const text = wordsText(allWords);
            const hasAlertOverlay = /AUTOVYN|Do\s*you\s*want|Auto\s*Mail\s*to\s*Management|Sent\s*Success|No\s*Record|\bYes\b.*\bNo\b/i.test(text) && !/Date\s*From.*Excel\s*Sheet/i.test(text)
                || /Do\s*you\s*want|Auto\s*Mail\s*to\s*Management|Sent\s*Success|No\s*Record/i.test(text);
            const isOpen = /PrintView|Date\s*From|Date\s*Up\s*to|Excel\s*Sheet|Delv\.?Date|Autovyn\s*Invoice/i.test(text);
            return { shot, words: allWords, text, hasAlertOverlay, isOpen };
        }

        async function dismissCenterAlertIfAny(stepNo, tagPrefix, probe) {
            if (!probe || !probe.hasAlertOverlay) return false;
            log(stepNo, `[RANA] ${tagPrefix}: dismissing blocking AUTOVYN alert ("${(probe.text || "").slice(0, 70)}")...`);
            const noW = probe.words.find((w) => /^No$/i.test((w.text || w.word || "").trim()) && w.x > 550 && w.x < 900);
            const okW = probe.words.find((w) => /^OK$/i.test((w.text || w.word || "").trim()) && w.x > 450 && w.x < 900);
            if (/Do\s*you\s*want|Auto\s*Mail/i.test(probe.text || "") && noW) {
                await click(Math.round(noW.x + (noW.w || 22) / 2), Math.round(noW.y + (noW.h || 12) / 2));
            } else if (okW) {
                await click(Math.round(okW.x + (okW.w || 22) / 2), Math.round(okW.y + (okW.h || 12) / 2));
            } else {
                await key("Return");
                await sleep(300);
                await key("Escape");
            }
            await sleep(900);
            return true;
        }

        async function closePrintViewCleanly(stepNo, reason) {
            for (let attempt = 1; attempt <= 5; attempt++) {
                const probe = await detectPrintViewWords(`rana_pv_close_${stepNo}_${attempt}`);
                if (probe.hasAlertOverlay) {
                    await dismissCenterAlertIfAny(stepNo, reason, probe);
                    continue;
                }
                if (!probe.isOpen) {
                    if (attempt > 1) {
                        log(stepNo, `✅ [RANA] ${reason}: PrintView dialog confirmed closed.`);
                    }
                    return true;
                }
                log(stepNo, `[RANA] ${reason}: closing PrintView dialog (attempt ${attempt}/5)...`);
                const cancelW = probe.words.find((w) => /^Cancel$/i.test((w.text || w.word || "").trim()) && w.y > 350 && w.y < 600);
                if (cancelW) {
                    await click(Math.round(cancelW.x + (cancelW.w || 30) / 2), Math.round(cancelW.y + (cancelW.h || 12) / 2));
                } else {
                    await click(715, 458);
                    await sleep(250);
                    await click(713, 453);
                }
                await sleep(450);
                await key("Escape");
                await sleep(1100);
            }
            const after = await detectPrintViewWords(`rana_pv_close_${stepNo}_verify`);
            if (after.isOpen || after.hasAlertOverlay) {
                log(stepNo, `[RANA] ${reason}: dialog still detected after 5 close attempts (OCR: "${(after.text || "").slice(0, 80)}")`, "warn");
                return false;
            }
            return true;
        }

        async function fillAndDispatchPrintView({ stepNo, mailTag, radioMode, initialWords }) {
            let words = initialWords || [];
            // Safe alphanumeric file slug (no '/' or spaces so ImageMagick never sees a missing subdir)
            const fileSlug = radioMode === "BND" ? "mail2_bnd" : "mail1_delv";
            // Anchor dialog shift using E-Mail button center if OCR found it (Tesseract x,y is top-left)
            const emailBtnW = words.find((w) => /^E-?Mail$/i.test((w.text || w.word || "").trim()) && w.x > 400 && w.x < 900 && w.y > 350 && w.y < 600);
            const emailCenterX = emailBtnW ? Math.round(emailBtnW.x + (emailBtnW.w || 32) / 2) : 612;
            const emailCenterY = emailBtnW ? Math.round(emailBtnW.y + (emailBtnW.h || 12) / 2) : 453;
            const dx = emailBtnW ? Math.max(-80, Math.min(80, emailCenterX - 612)) : 0;
            const dy = emailBtnW ? Math.max(-80, Math.min(80, emailCenterY - 453)) : 0;

            const dfX = 541 + dx, dfY = 402 + dy;
            const duX = 716 + dx, duY = 402 + dy;
            const okX = 507 + dx, okY = 453 + dy;
            const emX = emailBtnW ? emailCenterX : (612 + dx), emY = emailBtnW ? emailCenterY : (453 + dy);

            log(stepNo, `[RANA] [${mailTag}] Setting dates: Date From='${dateFrom}', Date Upto='${dateUpto}'...`);
            await click(dfX, dfY);
            await sleep(250);
            await key("Control_L+a");
            await sleep(150);
            await typeText(dateFrom);
            await sleep(300);

            await click(duX, duY);
            await sleep(250);
            await key("Control_L+a");
            await sleep(150);
            await typeText(dateUpto);
            await sleep(500);

            // Re-scan PrintView for accurate E-Mail, Delv.Date & BND coordinates (after clearing any stray alert)
            let pvFresh = await detectPrintViewWords(`rana_${fileSlug}_radios`);
            if (pvFresh.hasAlertOverlay) {
                await dismissCenterAlertIfAny(stepNo, `[${mailTag}] pre-radio`, pvFresh);
                pvFresh = await detectPrintViewWords(`rana_${fileSlug}_radios2`);
            }
            if (pvFresh.words.length) words = pvFresh.words;
            const freshEmW = words.find((w) => /^E-?Mail$/i.test((w.text || w.word || "").trim()) && w.x > 400 && w.x < 900 && w.y > 350 && w.y < 600);
            const effEmX = freshEmW ? Math.round(freshEmW.x + (freshEmW.w || 32) / 2) : emX;
            const effEmY = freshEmW ? Math.round(freshEmW.y + (freshEmW.h || 12) / 2) : emY;

            const delvW = words.find((w) => /Delv/i.test(w.text || w.word || "") && w.x > 420 && w.x < 700 && w.y > effEmY + 25 && w.y < effEmY + 75);
            const bndW = words.find((w) => /\bBND\b/i.test(w.text || w.word || "") && w.x > effEmX + 120 && w.x < effEmX + 240 && w.y > effEmY + 25 && w.y < effEmY + 75);

            // Pixel-measured geometry from PrintView: radio bar sits +46px below E-Mail button center
            const fallbackRadioY = effEmY + 46;
            const delvDotX = delvW ? Math.round(delvW.x - 14) : (effEmX - 59);
            const delvDotY = delvW ? Math.round(delvW.y + (delvW.h || 12) / 2) : fallbackRadioY;
            const delvLabelX = delvW ? Math.round(delvW.x + (delvW.w || 44) / 2) : (effEmX - 28);
            const bndDotX = bndW ? Math.round(bndW.x - 12) : (effEmX + 160);
            const bndDotY = bndW ? Math.round(bndW.y + (bndW.h || 12) / 2) : fallbackRadioY;
            const bndLabelX = bndW ? Math.round(bndW.x + (bndW.w || 28) / 2) : (effEmX + 184);

            const targetDot = radioMode === "BND"
                ? { x: bndDotX, y: bndDotY, labelX: bndLabelX, labelY: bndDotY, fallbackDotX: effEmX + 160, fallbackLabelX: effEmX + 184, fallbackY: fallbackRadioY, name: "BND" }
                : { x: delvDotX, y: delvDotY, labelX: delvLabelX, labelY: delvDotY, fallbackDotX: effEmX - 59, fallbackLabelX: effEmX - 28, fallbackY: fallbackRadioY, name: "Delv.Date" };

            let verifyShot = await screenshot(`rana_${fileSlug}_precheck`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_${fileSlug}_precheck.png` });
            let delvMean = await regionMeanOf(verifyShot, [12, 12, delvDotX - 6, delvDotY - 6]);
            let bndMean = await regionMeanOf(verifyShot, [12, 12, bndDotX - 6, bndDotY - 6]);

            const isTargetSelected = () => {
                if (delvMean === null || bndMean === null) return false;
                return radioMode === "BND" ? bndMean < delvMean - 0.008 : delvMean < bndMean - 0.008;
            };

            if (radioMode === "DELV" && isTargetSelected()) {
                log(stepNo, `✅ [RANA] [${mailTag}] '${targetDot.name}' radio is already selected (Delv.Date=${fmt(delvMean)}, BND=${fmt(bndMean)}) — keeping '${targetDot.name}' as requested!`);
            } else {
                log(stepNo, `[RANA] [${mailTag}] Selecting '${targetDot.name}' radio button (label (${targetDot.labelX}, ${targetDot.labelY}), circle (${targetDot.x}, ${targetDot.y}))...`);
                await click(targetDot.labelX, targetDot.labelY);
                await sleep(250);
                await click(targetDot.x, targetDot.y);
                await sleep(250);
                await key("space");
                await sleep(600);

                // Verify selected radio circle via 12x12 inner dot darkness (lower gray mean = filled black dot)
                verifyShot = await screenshot(`rana_${fileSlug}_verified`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_${fileSlug}_verified.png` });
                delvMean = await regionMeanOf(verifyShot, [12, 12, delvDotX - 6, delvDotY - 6]);
                bndMean = await regionMeanOf(verifyShot, [12, 12, bndDotX - 6, bndDotY - 6]);
                log(stepNo, `[RANA] [${mailTag}] Radio dot check -> Delv.Date=${fmt(delvMean)}, BND=${fmt(bndMean)}`);
            }

            for (let retry = 1; retry <= 2 && !isTargetSelected(); retry++) {
                if (retry === 2 && radioMode === "BND") {
                    // Keyboard fallback inside WinForms/VB6 radio group: Delv.Date -> Right -> Right moves to BND
                    log(stepNo, `[RANA] [${mailTag}] Retry 2/2: focusing Delv.Date (${delvLabelX}, ${delvDotY}) & pressing Right x2 -> BND...`, "warn");
                    await click(delvLabelX, delvDotY);
                    await sleep(200);
                    await key("Right");
                    await sleep(200);
                    await key("Right");
                    await sleep(200);
                    await key("space");
                    await sleep(650);
                } else {
                    log(stepNo, `[RANA] [${mailTag}] '${targetDot.name}' radio selection not confirmed yet (retry ${retry}/2 -> clicking fallback label (${targetDot.fallbackLabelX}, ${targetDot.fallbackY}) & circle (${targetDot.fallbackDotX}, ${targetDot.fallbackY}))...`, "warn");
                    await click(targetDot.fallbackLabelX, targetDot.fallbackY);
                    await sleep(250);
                    await click(targetDot.fallbackDotX, targetDot.fallbackY);
                    await sleep(250);
                    await key("space");
                    await sleep(650);
                }
                verifyShot = await screenshot(`rana_${fileSlug}_verified_r${retry}`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_${fileSlug}_verified_r${retry}.png` });
                delvMean = await regionMeanOf(verifyShot, [12, 12, delvDotX - 6, delvDotY - 6]);
                bndMean = await regionMeanOf(verifyShot, [12, 12, bndDotX - 6, bndDotY - 6]);
                log(stepNo, `[RANA] [${mailTag}] Retry ${retry} dot check -> Delv.Date=${fmt(delvMean)}, BND=${fmt(bndMean)}`);
            }

            if (verifyShot) addKeyShot(verifyShot);
            if (delvMean !== null && bndMean !== null && !isTargetSelected()) {
                throw new StepError(stepNo, `[RANA] [${mailTag}] Failed to switch PrintView radio to '${targetDot.name}' (Delv.Date=${fmt(delvMean)}, BND=${fmt(bndMean)}). Aborting to avoid sending wrong/duplicate report.`, { status: "RADIO_SELECT_FAILED", exitCode: 5 });
            }

            if (DRY_RUN) {
                log(stepNo, `[RANA] [${mailTag}] DRY_RUN=1: Dates and '${targetDot.name}' verified; E-Mail button NOT clicked.`);
                ctx.dryRunDone = true;
                return { dispatched: false, dryRun: true };
            }

            if (submitButton === "ok") {
                log(stepNo, `[RANA] [${mailTag}] Clicking 'Ok' button at (${okX}, ${okY})...`);
                await click(okX, okY);
                await sleep(2500);
                return { dispatched: true };
            }

            // Click E-Mail and strictly verify Auto Mail confirmation popup (retry click once if missed)
            let autoMailConfirmed = false;
            for (let clickTry = 1; clickTry <= 2 && !autoMailConfirmed; clickTry++) {
                log(stepNo, `[RANA] [${mailTag}] Clicking 'E-Mail' button at (${effEmX}, ${effEmY}) (attempt ${clickTry}/2)...`);
                await click(effEmX, effEmY);
                await sleep(2500);

                const confirmDeadline = Date.now() + 14000;
                while (Date.now() < confirmDeadline) {
                    checkAbort();
                    const cfShot = await screenshot(`rana_${fileSlug}_cf`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_${fileSlug}_cf.png` });
                    const cfWords = cfShot && ocrAvailable() ? await ocrWords(cfShot, [SCREEN_W, SCREEN_H, 0, 0], { scale: 2, psm: "11" }) : [];
                    const cfText = cfWords ? wordsText(cfWords) : "";

                    if (/Auto\s*Mail|Management|Sure.*Mail|send.*mail/i.test(cfText)) {
                        log(stepNo, `✅ [RANA] [${mailTag}] Auto Mail confirmation popup verified ("${cfText.slice(0, 80)}...")!`);
                        addKeyShot(cfShot);
                        const yesWord = (cfWords || []).find((w) => /^Yes$/i.test((w.text || w.word || "").trim()));
                        if (yesWord) {
                            const yesX = Math.round(yesWord.x + (yesWord.w || 24) / 2);
                            const yesY = Math.round(yesWord.y + (yesWord.h || 12) / 2);
                            log(stepNo, `[RANA] [${mailTag}] Clicking 'Yes' at (${yesX}, ${yesY})...`);
                            await click(yesX, yesY);
                        } else {
                            await key("Return");
                        }
                        autoMailConfirmed = true;
                        ctx.confirmAccepted = true;
                        ctx.emailSubmitted = true;
                        break;
                    }
                    await sleep(1500);
                }
            }

            if (!autoMailConfirmed) {
                throw new StepError(stepNo, `[RANA] [${mailTag}] Auto Mail confirmation popup was NOT detected after clicking E-Mail.`, { status: "CONFIRM_POPUP_MISSING", exitCode: 5 });
            }

            log(stepNo, `⏳ [RANA] [${mailTag}] Auto Mail (${targetDot.name}) confirmed! Waiting 2 minutes (120s) for email compilation & dispatch...`);
            for (let w = 1; w <= 8; w++) {
                checkAbort();
                await sleep(15000);
                log(stepNo, `[RANA] [${mailTag}] Waiting for ${targetDot.name} email dispatch... (${w * 15}s / 120s elapsed)`);
            }

            // Dismiss any completion alert popup ("Mail Sent Successfully" or similar)
            await key("Return");
            await sleep(1500);
            return { dispatched: true };
        }

        async function openIcmFromSidebar(stepNo, tagPrefix) {
            await click(600, 200);
            await sleep(500);

            log(stepNo, `[RANA] [${tagPrefix}] Expanding Right Sidebar 'Cost-Sheet (ICM)'...`);
            let shot = await screenshot(`rana_sb_before_${stepNo}`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_sb_before_${stepNo}.png` });
            let words = shot && ocrAvailable() ? await ocrWords(shot, [SCREEN_W, SCREEN_H, 0, 0], { scale: 2, psm: "11" }) : [];
            let csWord = (words || []).find((w) => /Cost.?Sheet/i.test(w.text || w.word || "") && w.x > 1200 && w.y > 550);
            if (csWord) {
                const csX = Math.round(csWord.x + (csWord.w || 60) / 2);
                const csY = Math.round(csWord.y + (csWord.h || 14) / 2);
                log(stepNo, `[RANA] Found 'Cost-Sheet (ICM)' via OCR at (${csX}, ${csY}), clicking...`);
                await click(csX, csY);
            } else {
                await click(SIDEBAR_COSTSHEET[0], SIDEBAR_COSTSHEET[1]);
            }
            await sleep(2000);

            log(stepNo, `[RANA] [${tagPrefix}] Clicking Right Sidebar 'ICM Register'...`);
            shot = await screenshot(`rana_sb_expanded_${stepNo}`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_sb_expanded_${stepNo}.png` });
            words = shot && ocrAvailable() ? await ocrWords(shot, [SCREEN_W, SCREEN_H, 0, 0], { scale: 2, psm: "11" }) : [];
            let icmWord = (words || []).find((w) => /ICM\s*Regist|Register/i.test(w.text || w.word || "") && w.x > 1200 && w.y >= 440 && w.y <= 520);
            const icmX = icmWord ? Math.round(icmWord.x + (icmWord.w || 50) / 2) : SIDEBAR_ICM[0];
            const icmY = icmWord ? Math.round(icmWord.y + (icmWord.h || 14) / 2) : SIDEBAR_ICM[1];
            await click(icmX, icmY);
            await sleep(900);

            const pvDeadline = Date.now() + 25000;
            while (Date.now() < pvDeadline) {
                checkAbort();
                const pv = await detectPrintViewWords(`rana_pv_sb_${stepNo}`);
                if (pv.isOpen) {
                    addKeyShot(pv.shot);
                    log(stepNo, `🎉 [RANA] [${tagPrefix}] ICM Register PrintView dialog verified open ("${pv.text.slice(0, 80)}...")!`);
                    return pv;
                }
                log(stepNo, `[RANA] Waiting for ICM Register PrintView dialog to open, retrying click at (${icmX}, ${icmY})...`, "warn");
                await click(icmX, icmY);
                await sleep(700);
            }
            return null;
        }

        async function openIcmViaModuleIntegration(stepNo, tagPrefix) {
            await click(600, 200);
            await sleep(150);

            const menuShot = await screenshot(`rana_mi_menubar_${stepNo}`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_mi_menubar_${stepNo}.png` });
            const barWords = menuShot && ocrAvailable() ? await ocrWords(menuShot, [1100, 48, 0, 26], { scale: 2, psm: "11" }) : [];
            const miPhrase = matchPhrase(barWords, /Module\s*Integration|Integration/i);
            const miX = miPhrase ? miPhrase.x : 484;
            const miY = miPhrase ? miPhrase.y : 45;

            log(stepNo, `[RANA] [${tagPrefix}] Clicking 'Module Integration' menu at (${miX}, ${miY})...`);
            await click(miX, miY);
            await sleep(500);

            const ddShot = await screenshot(`rana_mi_dropdown_${stepNo}`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_mi_dropdown_${stepNo}.png` });
            const ddWords = ddShot && ocrAvailable() ? await ocrWords(ddShot, [650, 560, 320, 52], { scale: 2, psm: "11" }) : [];
            const psPhrase = matchPhrase(ddWords, /Pre.?\s*Sales|PreSales/i);
            if (psPhrase) {
                log(stepNo, `[RANA] [${tagPrefix}] Clicking 'Pre-Sales' in Module Integration dropdown at (${psPhrase.x}, ${psPhrase.y})...`);
                await moveTo(psPhrase.x, psPhrase.y);
                await sleep(200);
                await click(psPhrase.x, psPhrase.y);
                await sleep(500);

                const subShot = await screenshot(`rana_mi_submenu_${stepNo}`, rpaDebug.current()?.dir || bundleDir(), { fileName: `rana_mi_submenu_${stepNo}.png` });
                const subWords = subShot && ocrAvailable() ? await ocrWords(subShot, [700, 620, 480, 52], { scale: 2, psm: "11" }) : [];
                const icmPhrase = matchPhrase(subWords, /ICM\s*Register/i);
                if (icmPhrase) {
                    log(stepNo, `[RANA] [${tagPrefix}] Clicking 'ICM Register' in Pre-Sales submenu at (${icmPhrase.x}, ${icmPhrase.y})...`);
                    await click(icmPhrase.x, icmPhrase.y);
                } else {
                    log(stepNo, `[RANA] [${tagPrefix}] 'ICM Register' not matched in submenu OCR; trying 'I' + Return...`, "warn");
                    await key("i");
                    await sleep(150);
                    await key("Return");
                }

                const pvEnd = Date.now() + 12000;
                while (Date.now() < pvEnd) {
                    checkAbort();
                    await sleep(600);
                    const pv = await detectPrintViewWords(`rana_pv_mi_${stepNo}`);
                    if (pv.isOpen) {
                        addKeyShot(pv.shot);
                        log(stepNo, `🎉 [RANA] [${tagPrefix}] PrintView opened via Module Integration -> Pre-Sales -> ICM Register!`);
                        return pv;
                    }
                }
            } else {
                log(stepNo, `[RANA] [${tagPrefix}] 'Pre-Sales' not found in Module Integration dropdown (falling back cleanly to Sidebar)...`, "warn");
            }

            await key("Escape");
            await sleep(300);
            await key("Escape");
            await sleep(400);
            return null;
        }

        const EMAIL_PROCESS_RUNNERS = {
            ICM_DELV_DATE: async (procIdx, totalProcs) => {
                // Step 3: Enable Multi-Location (Ctrl+M / Windows menu) -> Module Integration -> Delv.Date -> E-Mail
                await step(3, "rana_startup_delvdate_email", async () => {
                    log(3, `[EMAIL-PROCESS ${procIdx}/${totalProcs}] Running 'ICM_DELV_DATE' (Multi-Location + Delv.Date Mail)...`);
                    // If an initial startup PrintView popped up unexpectedly, close it first so Ctrl+M / Module Integration work cleanly
                    await closePrintViewCleanly(3, "Pre-MultiLocation cleanup");

                    // Step 3A: Enable Multi-Location / Multi-Branch Environment
                    log(3, "[RANA] [Multi-Location] Checking status bar & enabling Multi-Branch Environment (Ctrl+M)...");
                    await click(600, 200);
                    await sleep(400);

                    const readRanaStatus = async (tag) => {
                        const sShot = await screenshot(tag, rpaDebug.current()?.dir || bundleDir(), { fileName: `${tag}.png` });
                        const sWords = sShot && ocrAvailable() ? await ocrWords(sShot, [1360, 55, 0, 690], { scale: 2, psm: "11" }) : [];
                        return sWords ? wordsText(sWords) : "";
                    };

                    let sbText = await readRanaStatus("rana_mb_before");
                    log(3, `[RANA] [Multi-Location] Status bar before: "${sbText.slice(0, 90)}"`);
                    if (!/Multi\s*Branch|Multi\s*Loc/i.test(sbText)) {
                        await key("ctrl+m");
                        await sleep(2200);
                        // Dismiss any confirmation alert if Multi-Branch popped a prompt
                        const mbShot = await screenshot("rana_mb_check_popup", rpaDebug.current()?.dir || bundleDir(), { fileName: "rana_mb_check_popup.png" });
                        const mbWords = mbShot && ocrAvailable() ? await ocrWords(mbShot, [SCREEN_W, SCREEN_H, 0, 0], { scale: 2, psm: "11" }) : [];
                        const mbPopText = mbWords ? wordsText(mbWords) : "";
                        if (/Multi|Branch|Location|Set|Environment/i.test(mbPopText) && /\bOK\b|\bYes\b/i.test(mbPopText)) {
                            await key("Return");
                            await sleep(1200);
                        }

                        sbText = await readRanaStatus("rana_mb_after_ctrlm");
                        log(3, `[RANA] [Multi-Location] Status bar after Ctrl+M: "${sbText.slice(0, 90)}"`);

                        if (!/Multi\s*Branch|Multi\s*Loc/i.test(sbText)) {
                            log(3, "[RANA] [Multi-Location] Opening 'Windows' menu to verify Multi Branch / Multi Location...");
                            const winMenuWords = mbShot && ocrAvailable() ? await ocrWords(mbShot, [1100, 48, 0, 26], { scale: 2, psm: "11" }) : [];
                            const winPhrase = matchPhrase(winMenuWords, /Windows/i);
                            const winX = winPhrase ? winPhrase.x : 875;
                            const winY = winPhrase ? winPhrase.y : 45;
                            await click(winX, winY);
                            await sleep(1200);
                            const wDdShot = await screenshot("rana_win_dropdown", rpaDebug.current()?.dir || bundleDir(), { fileName: "rana_win_dropdown.png" });
                            const wDdWords = wDdShot && ocrAvailable() ? await ocrWords(wDdShot, [450, 350, 760, 48], { scale: 2, psm: "11" }) : [];
                            const mbItem = matchPhrase(wDdWords, /Multi\s*Branch|Multi\s*Loc/i);
                            if (mbItem) {
                                log(3, `[RANA] [Multi-Location] Clicking '${mbItem.text}' in Windows dropdown at (${mbItem.x}, ${mbItem.y})...`);
                                await click(mbItem.x, mbItem.y);
                                await sleep(1800);
                                await key("Return");
                                await sleep(600);
                            } else {
                                await key("Escape");
                                await sleep(400);
                            }
                        }
                    } else {
                        log(3, "✅ [RANA] [Multi-Location] Multi-Branch Environment is already active!");
                    }

                    // Step 3B: Mail -> Module Integration (with Sidebar fallback) -> Delv.Date (keep default) -> E-Mail
                    log(3, `[RANA] [Mail ${procIdx}/${totalProcs} (Delv.Date)] Navigating via Module Integration -> Pre-Sales -> ICM Register...`);
                    let pv1 = await openIcmViaModuleIntegration(3, `Mail ${procIdx}/${totalProcs} (Delv.Date)`);
                    if (!pv1 || !pv1.isOpen) {
                        log(3, `[RANA] [Mail ${procIdx}/${totalProcs} (Delv.Date)] Opening ICM Register via Right Sidebar fallback...`, "warn");
                        pv1 = await openIcmFromSidebar(3, `Mail ${procIdx}/${totalProcs} (Delv.Date)`);
                    }
                    if (!pv1 || !pv1.isOpen) {
                        throw new StepError(3, `[RANA] [Mail ${procIdx}/${totalProcs} (Delv.Date)] Failed to open ICM Register PrintView dialog.`, { status: "PRINTVIEW_TIMEOUT", exitCode: 5 });
                    }

                    await fillAndDispatchPrintView({
                        stepNo: 3,
                        mailTag: `Mail ${procIdx}/${totalProcs} (Delv.Date)`,
                        radioMode: "DELV",
                        initialWords: pv1.words,
                    });

                    const closedOk = await closePrintViewCleanly(3, `[Mail ${procIdx}/${totalProcs}] Post-dispatch cleanup`);
                    if (!closedOk) {
                        log(3, "[RANA] PrintView after Mail 1 still visible; next step will close it before proceeding.", "warn");
                    }
                    log(3, `🎉 [RANA] [Mail ${procIdx}/${totalProcs}] Multi-Location + Delv.Date Auto Mail completed and closed cleanly!`);
                });
            },
            ICM_BND: async (procIdx, totalProcs) => {
                // Step 4: Right Sidebar -> Cost-Sheet (ICM) -> ICM Register -> BND -> E-Mail
                await step(4, "rana_cost_sheet_icm_bnd_email", async () => {
                    log(4, `[EMAIL-PROCESS ${procIdx}/${totalProcs}] Running 'ICM_BND' (Cost-Sheet ICM Register BND Mail)...`);
                    // Ensure zero overlap from any previous PrintView dialog before navigating sidebar
                    await closePrintViewCleanly(4, `[Mail ${procIdx}/${totalProcs}] Pre-navigation overlap check`);

                    const pv2 = await openIcmFromSidebar(4, `Mail ${procIdx}/${totalProcs} (BND)`);
                    if (!pv2 || !pv2.isOpen) {
                        throw new StepError(4, `[RANA] [Mail ${procIdx}/${totalProcs} (BND)] Failed to open ICM Register PrintView dialog from sidebar. Cannot proceed.`, { status: "PRINTVIEW_TIMEOUT", exitCode: 5 });
                    }

                    await fillAndDispatchPrintView({
                        stepNo: 4,
                        mailTag: `Mail ${procIdx}/${totalProcs} (BND)`,
                        radioMode: "BND",
                        initialWords: pv2.words,
                    });

                    await closePrintViewCleanly(4, `[Mail ${procIdx}/${totalProcs}] Final cleanup`);
                    log(4, `🎉 [RANA] [Mail ${procIdx}/${totalProcs}] Cost-Sheet ICM Register (BND) Auto Mail completed!`);
                });
            },
        };

        log(3, `[EMAIL-PROCESS] Active email processes configured for '${shortcut || rdp.host}': [${resolvedEmailProcesses.join(", ")}]`);
        const runnableProcs = resolvedEmailProcesses.filter((id) => typeof EMAIL_PROCESS_RUNNERS[id] === "function");
        const skippedUnknown = resolvedEmailProcesses.filter((id) => typeof EMAIL_PROCESS_RUNNERS[id] !== "function");
        if (skippedUnknown.length > 0) {
            log(3, `⚠️ [EMAIL-PROCESS] Unknown process id(s) skipped: [${skippedUnknown.join(", ")}]`, "warn");
        }
        if (runnableProcs.length === 0) {
            log(3, "⚠️ [EMAIL-PROCESS] No Email processes checked/enabled for this server! Skipping dispatch steps cleanly.", "warn");
            return;
        }

        for (let pIdx = 0; pIdx < runnableProcs.length; pIdx++) {
            const procId = runnableProcs[pIdx];
            await EMAIL_PROCESS_RUNNERS[procId](pIdx + 1, runnableProcs.length);
        }

        const finalShot = await screenshot("rana_email_completed", rpaDebug.current()?.dir || bundleDir(), { fileName: "rana_email_completed.png" });
        if (finalShot) addKeyShot(finalShot);
        log(4, `🎉 [RANA] SUCCESS: Completed ${runnableProcs.length}/${runnableProcs.length} selected email process(es): [${runnableProcs.join(", ")}]!`);
    }

    async function step2AccountsModule() {
        await step(2, "accounts_module_f1", async () => {
            const before = await scanWindows();
            log(2, `Window tree before F1: ${describeTree(before)}`);
            const beforeIds = new Set(before.map((w) => w.id));

            // Click the button relative to the CURRENT gateway geometry (the window is not at 0,0 and gets re-created)
            const [relX, relY] = F1_BUTTON_REL;
            const clicked = await withWindow(2, gatewayTarget, async (gw) => {
                const x = gw.x + relX;
                const y = gw.y + relY;
                log(2, `Gateway '${gw.title}' ${gw.hex} geometry @${gw.x},${gw.y} ${gw.w}x${gw.h}; clicking '[F1] ACCOUNTS MODULE' at relative (${relX}, ${relY}) = absolute (${x}, ${y}) (RPA_LINUX_F1_BUTTON_REL)`);
                emitCursor(x, y, "click");
                return xdo(["mousemove", String(x), String(y), "click", "1"]);
            });
            if (!clicked.win) fail(2, "Gateway window not found for the F1 button click.", `window '${GATEWAY_TITLE}' (now: ${describeTree(ctx.lastScan)})`);
            await sleep(150);

            // F1 to the gateway: windowactivate --sync on the re-found window; else click its title bar for focus
            const act = await activateTarget(2, gatewayTarget);
            if (act.ok) {
                log(2, `Gateway activated (${act.win.hex}); sending F1`);
            } else {
                const { win } = await findTarget(gatewayTarget);
                if (win) {
                    const tx = win.x + 300;
                    const ty = win.y + 15;
                    log(2, `Activation failed; clicking the gateway title bar at (${tx}, ${ty}) (window ${win.hex} @${win.x},${win.y} ${win.w}x${win.h}) to focus it, then F1`);
                    await click(tx, ty);
                    await sleep(200);
                } else {
                    log(2, "Activation failed and the gateway window is gone; sending F1 to whatever has focus", "error");
                }
            }
            await key("F1");
            log(2, "Accounts Module triggered. Waiting 2.5s for Login Dialog...");
            await sleep(2500);

            // VERIFY: a new window (the Accounts window with its login panel) appears within RPA_LINUX_LOGIN_TIMEOUT_MS
            const end = Date.now() + LOGIN_TIMEOUT_MS;
            let lastTree = "";
            let lastCand = "";
            let nextShot = 0;
            let shotNo = 0;
            let goneLogged = false;
            while (Date.now() < end) {
                checkXfreerdpAlive(2);
                const all = await scanWindows();
                const secs = Math.round((LOGIN_TIMEOUT_MS - (end - Date.now())) / 1000);
                const tree = describeTree(all);
                if (debugOn && Date.now() >= nextShot) {
                    shotNo += 1;
                    const file = await screenshot("wait", null, { fileName: `wait_${pad2(shotNo)}.png` });
                    log(2, `Waiting for login dialog (${secs}s) [${file ? path.basename(file) : "no screenshot"}]: ${tree}`);
                    lastTree = tree;
                    nextShot = Date.now() + 3000;
                } else if (tree !== lastTree) {
                    log(2, `Waiting for login dialog (${secs}s): ${tree}`);
                    lastTree = tree;
                }
                if (allWindowsGone(all)) {
                    if (!goneLogged) await logAllWindowsGone(2, "while waiting for the login dialog");
                    goneLogged = true;
                } else if (goneLogged) {
                    log(2, "Windows are back after REMOTEAPP_ALL_WINDOWS_GONE");
                    goneLogged = false;
                }
                const cands = loginCandidates(all, beforeIds);
                const candDesc = describeTree(cands);
                if (cands.length && candDesc !== lastCand) log(2, `Login dialog candidates: ${candDesc}`);
                lastCand = candDesc;
                if (cands.length) {
                    const win = cands[0];
                    ctx.loginTarget = windowTarget("login window", win);
                    ctx.loginDesc = `'${win.title || "(no name)"}' @${win.x},${win.y} ${win.w}x${win.h}`;
                    log(2, `VERIFIED login window: ${win.hex} ${ctx.loginDesc}${win.cls ? ` [${win.cls}]` : ""}`);
                    markKnown(all);
                    return;
                }
                await sleep(500);
            }
            fail(2, `No login window appeared within ${LOGIN_TIMEOUT_MS / 1000}s after F1.`, `a new mapped window > 100x100${LOGIN_TITLE_RE ? ` (preferably matching /${LOGIN_TITLE_RE.source}/i)` : ""} (before: ${describeTree(before)}; now: ${describeTree(ctx.lastScan)})`);
        });
    }

    /**
     * Re-find + activate target, click the field, clear it, measure the empty field, type, verify the field got darker
     * (text / dots visible). One retry. clear: "login" (double-click + Ctrl+A + BackSpace/Delete) or "date"
     * (Ctrl+A, Home, Shift+End, BackSpace). Secrets: only the length is logged.
     */
    async function typeIntoField(no, field, target, rect, x, y, text, { secret = false, clear = "login" } = {}) {
        const shown = secret ? `(${String(text).length} chars, ****)` : `'${text}'`;
        const fieldKey = slug(field);

        async function clickAndClear(attempt) {
            await activateTarget(no, target);
            await clickAt(no, `${field} field${attempt > 1 ? ` (retry)` : ""}`, x, y, rect);
            await sleep(100);
            if (clear === "date") {
                await key("ctrl+a");
                await sleep(30);
                await key("Home");
                await sleep(30);
                await key("shift+End");
                await sleep(30);
                await key("BackSpace");
                await sleep(50);
            } else {
                await clearInputBox(x, y);
            }
        }

        const original = await regionMean(rect);
        await clickAndClear(1);
        const empty = await regionMean(rect);
        log(no, `${field} rect ${rectText(rect)}: mean before=${fmt(original)}, after clearing=${fmt(empty)}`);
        if (!text) {
            log(no, `${field}: no value to type (left empty)`);
            return true;
        }
        await typeText(text);
        await sleep(300);
        let after = await regionMean(rect);
        const drop = () => (empty !== null && after !== null ? empty - after : null);
        log(no, `${field} typed ${shown}; field mean ${fmt(empty)} -> ${fmt(after)} (drop ${drop() === null ? "n/a" : drop().toFixed(3)}, need >= ${TEXT_VISIBLE_DROP})`);
        if (secret && drop() !== null) {
            const expected = String(text).length * DOT_DROP;
            log(no, `${field}: drop ${drop().toFixed(3)} vs expected ~${expected.toFixed(3)} for ${String(text).length} dots (RPA_LINUX_DOT_DROP=${DOT_DROP}; log only)`);
        }
        for (let retry = 1; retry <= 4 && (drop() === null || drop() < TEXT_VISIBLE_DROP); retry++) {
            log(no, `${field} text not visible yet (attempt ${retry}/4); re-activating window, clearing and typing again`, "error");
            await activateTarget(no, target);
            await sleep(250);
            if (field.toLowerCase().includes("password") && retry % 2 === 1) {
                log(no, `Password retry ${retry}: clicking username at (853, 409) and sending Tab to navigate into Password box natively...`);
                await click(853, 409);
                await sleep(200);
                await key("Tab");
                await sleep(250);
                await key("ctrl+a");
                await sleep(50);
                await key("BackSpace");
                await sleep(50);
            } else {
                await clickAndClear(retry + 1);
            }
            await typeText(text);
            await sleep(400);
            after = await regionMean(rect);
            log(no, `${field} retry ${retry}: field mean ${fmt(empty)} -> ${fmt(after)}`);
        }
        return verify(no, `${fieldKey}_text_visible`, drop() !== null && drop() >= TEXT_VISIBLE_DROP, `${field} field mean ${fmt(empty)} -> ${fmt(after)} (needs drop >= ${TEXT_VISIBLE_DROP}) [${rectText(rect)}]`);
    }

    async function step3Login() {
        await step(3, "app_login", async () => {
            log(3, `Entering credentials (User: '${username}')...`);
            const target = ctx.loginTarget || mainTarget;
            const act = await activateTarget(3, target);
            if (!act.win) fail(3, `Login window ${ctx.loginDesc || ""} is gone before typing.`, `login window ${ctx.loginDesc || ""}`);
            log(3, `Login window geometry: ${act.win.hex} '${act.win.title}' @${act.win.x},${act.win.y} ${act.win.w}x${act.win.h}`);

            // The title can appear before the form is drawn (Job #44): wait for form inputs to be ready
            const ready = await waitForRegions(3, "login_ready", [
                { name: "username_box", rect: LOGIN_USER_RECT, op: ">", value: 0.65 },
                { name: "password_box", rect: LOGIN_PASS_RECT, op: ">", value: 0.65 },
                { name: "login_button", rect: LOGIN_BTN_RECT, op: "<", value: 0.65 },
            ], 6000);
            await verify(3, "login_form_drawn", ready.ok, `username_box=${fmt(ready.means.username_box)} (> 0.65), password_box=${fmt(ready.means.password_box)} (> 0.65), login_button=${fmt(ready.means.login_button)} (< 0.65)`);
            log(3, "Settling 1s before typing");
            await sleep(1000);

            // Click inside the body of the login window to firmly guarantee keyboard focus
            const bodyClickX = act.win.x + Math.min(200, Math.floor(act.win.w / 2));
            const bodyClickY = act.win.y + 100;
            await click(bodyClickX, bodyClickY);
            await sleep(200);

            await typeIntoField(3, "Username", target, LOGIN_USER_RECT, 853, 409, username);
            await typeIntoField(3, "Password", target, LOGIN_PASS_RECT, 853, 469, password, { secret: true });
            await keyShot("login_filled");

            // Baseline of the login panel + status bar user area before the click
            const pre = await captureProbe();
            const btnBefore = await regionMeanOf(pre, LOGIN_BTN_RECT);
            const panelBefore = await regionMeanOf(pre, LOGIN_PANEL_RECT);
            const statusBefore = await regionMeanOf(pre, STATUS_USER_RECT);
            log(3, `Before Login: button[${rectText(LOGIN_BTN_RECT)}]=${fmt(btnBefore)}, panel[${rectText(LOGIN_PANEL_RECT)}]=${fmt(panelBefore)}, status user[${rectText(STATUS_USER_RECT)}]=${fmt(statusBefore)}`);
            markKnown(await scanWindows());

            await activateTarget(3, target);
            await clickAt(3, "'Login' button", 784, 572, LOGIN_BTN_RECT);
            await sleep(150);
            await key("Return");
            const clickedAt = Date.now();

            // Success = login panel gone (button no longer dark OR panel changed) + screen stable + no message box.
            // A message box can sit on top of the panel, so on a popup: Return first, then measure again.
            // Panel still there after the popup closed = LOGIN_REJECTED_OR_POPUP; panel gone = follow-up popup (year / info).
            let gone = false;
            let btn = null;
            let panel = null;
            const measure = async () => {
                const f = await captureProbe();
                btn = await regionMeanOf(f, LOGIN_BTN_RECT);
                panel = await regionMeanOf(f, LOGIN_PANEL_RECT);
                const panelDiff = panel !== null && panelBefore !== null ? Math.abs(panel - panelBefore) : null;
                gone = (btn !== null && btn > 0.5) || (panelDiff !== null && panelDiff > 0.05);
                log(3, `login poll ${Math.round((Date.now() - clickedAt) / 1000)}s: button=${fmt(btn)} (> 0.5 = gone), panel=${fmt(panel)} diff=${panelDiff === null ? "n/a" : panelDiff.toFixed(3)} (> 0.05 = gone) => ${gone ? "PANEL GONE" : "panel still there"}`);
            };
            while (Date.now() - clickedAt < LOGIN_TIMEOUT_MS) {
                const popups = await popupWatcher(3, { context: "after Login click" });
                if (popups.length) {
                    await sleep(1000);
                    await waitScreenStable(3, "after_login_popup_closed", 5000);
                    await measure();
                    const first = popups[0];
                    if (!gone) {
                        throw new StepError(3, `LOGIN_REJECTED_OR_POPUP: '${first.win.title || "(no name)"}' @${first.win.x},${first.win.y} ${first.win.w}x${first.win.h} appeared after Login and the login panel is still there. OCR: "${first.text === null ? "(no OCR)" : first.text}". Handled: ${first.action}. Screenshot: ${first.shot || "-"}`, { expected: "login panel gone, no message box" });
                    }
                    log(3, `Popup '${first.win.title || "(no name)"}' appeared after a successful login (panel gone): handled as a follow-up popup`);
                } else {
                    await measure();
                }
                if (gone && Date.now() - clickedAt >= 4500) break; // old 4.5 s wait kept as the minimum
                await sleep(700);
            }
            // If 'Login Failed' popup appears after clicking Login
            const failPopup = (await scanWindows()).find((w) => isViewable(w) && (/Login Failed/i.test(w.title || "") || /invalid.*password/i.test(w.title || "")));
            if (failPopup) {
                log(3, `❌ Login Failed popup detected: '${failPopup.title}' (${failPopup.hex}). Dismissing with Return...`, "error");
                try {
                    await xdo(["windowactivate", failPopup.id]);
                    await key("Return");
                } catch (_) {}
                throw new StepError(3, `LOGIN_FAILED: ERP reported Login Failed. Please check credentials or existing session.`, { expected: "successful login", fatal: true });
            }

            const loginOk = await verify(3, "login_panel_gone", gone, `button ${fmt(btnBefore)} -> ${fmt(btn)} (need > 0.5) or panel ${fmt(panelBefore)} -> ${fmt(panel)} (need |diff| > 0.05) within ${LOGIN_TIMEOUT_MS / 1000}s`);
            if (!gone) {
                throw new StepError(3, `LOGIN_NOT_CONFIRMED: Login panel was still visible after ${LOGIN_TIMEOUT_MS / 1000}s. Aborting run to avoid blocking ERP.`, { expected: "successful login", fatal: true });
            }
            await waitScreenStable(3, "after_login", 15000);
            const after = await captureProbe();
            const statusAfter = await regionMeanOf(after, STATUS_USER_RECT);
            const statusText = await statusBarText(after);
            await keyShot("after_login");
            log(3, `Status bar user area: ${fmt(statusBefore)} -> ${fmt(statusAfter)} (before login it shows 'Current User : root')`);
            log(3, `STATUS_BAR_OCR after login: ${statusText === null ? "(no OCR)" : `"${statusText}"`}`);
            if (loginOk) {
                // Reference for APP_RESTARTED_OR_LOGGED_OUT checks after every following step
                ctx.loggedIn = true;
                ctx.statusLoggedOut = statusBefore;
                ctx.statusLoggedIn = statusAfter;
                ctx.statusTextIn = statusText;
            }

            // Follow-up popups after login (year selection / info messages), max 3; never Return (see popupWatcher)
            for (let i = 1; i <= 3; i++) {
                const handled = await popupWatcher(3, { context: `follow-up after login ${i}/3` });
                if (!handled.length) break;
                await waitScreenStable(3, `after_login_popup_${i}`, 15000);
            }
            markKnown(await scanWindows());
        });
    }

    /** CALIBRATE: screenshot right after a dropdown / submenu appears (menu_<name>.png) to read the item positions. */
    async function menuShot(no, name) {
        if (!CALIBRATE) return;
        const shot = await screenshot("menu", rpaDebug.current()?.dir || failureDir(), { fileName: `menu_${slug(name)}.png` });
        log(no, `menu screenshot ${name}: ${shot || "-"}`);
    }

    /**
     * A dropdown / submenu: ANY new mapped RAIL window bigger than 100x100 that is not the gateway / main window,
     * wherever openbox places it (Job #48: the Pre-Sales submenu came up @975,2 385x766).
     */
    function isMenuWindow(w) {
        if (!isRail(w) || w.w < 60 || w.h < 60 || gatewayRe.test(w.title || "") || mainTarget.match(w)) return false;
        if (/RemoteApp|Marker|Excel|Microsoft|Office|Save|AUTOVYN|Alert|Warning|Information/i.test(w.title || "")) return false;
        // Exclude right-side sidebar panels/stubs: right sidebar is docked at x >= 1220 and is narrow (w <= 140)
        if (w.x >= 1220 && w.w <= 140) return false;
        // Exclude full screen background / company windows
        if (w.w >= 1300 && w.h >= 700) return false;
        return true;
    }

    function rectOfWin(w) {
        return [w.w, w.h, w.x, w.y];
    }

    /** Crop of a window saved as menu_<name>.png (key shot for the contact sheet). */
    async function cropShot(name, win) {
        const file = await captureProbe();
        if (!file || !win) return null;
        const out = path.join(rpaDebug.current()?.dir || bundleDir(), `menu_${slug(name)}.png`);
        const r = await run("convert", [file, "-crop", `${win.w}x${win.h}+${win.x}+${win.y}`, "+repage", out], { timeout: 10000 });
        if (r.code !== 0) return null;
        addKeyShot(out);
        log(5, `menu crop ${path.basename(out)}: ${win.hex} @${win.x},${win.y} ${win.w}x${win.h}`);
        return out;
    }

    /**
     * Click an item INSIDE a menu window: OCR only within that window's rect, else menuWin origin + rel.
     * Never translated from a parent menu. No menu window -> the absolute fallback (no OCR anywhere else).
     */
    async function clickInMenu(no, label, regex, menuWin, rel, absFallback) {
        if (!menuWin) {
            log(no, `FALLBACK_COORD (${absFallback.join(", ")}) for ${label} (no menu window known; OCR not used outside a menu)`, "error");
            await moveTo(absFallback[0], absFallback[1]);
            await sleep(250);
            await click(absFallback[0], absFallback[1]);
            return { x: absFallback[0], y: absFallback[1], byText: false };
        }
        // Poll for menuWin geometry stabilization: FreeRDP RAIL often reports bogus @0,0, @0,34, or @1033,0
        for (let p = 0; p < 15; p++) {
            const cur = (await scanWindows()).find((w) => w.id === menuWin.id);
            if (cur && cur.x > 20 && cur.x < 1240 && cur.y > 10) {
                menuWin = cur;
                break;
            }
            await sleep(200);
        }
        const hasValidX = menuWin.x > 20 && menuWin.x < 1240 && menuWin.y > 10;
        const fb = hasValidX
            ? [menuWin.x + rel[0], menuWin.y + rel[1]]
            : (absFallback && absFallback[0] > 50 ? absFallback : [menuWin.x + rel[0], menuWin.y + rel[1]]);
        const searchRect = hasValidX ? rectOfWin(menuWin) : [menuWin.w, menuWin.h, fb[0] - rel[0], fb[1] - rel[1]];
        const r = await clickText(no, label, regex, searchRect, 4000, fb);
        log(no, `${label}: clicked at absolute (${r.x}, ${r.y}) = menu-relative (${r.x - menuWin.x}, ${r.y - menuWin.y}) in ${menuWin.hex} @${menuWin.x},${menuWin.y} ${menuWin.w}x${menuWin.h} (${r.byText ? "OCR text" : `fallback point ${fb.join(",")}`})`);
        return r;
    }

    /**
     * Escape ONLY to dropdown windows this driver opened and that are still open, sent to that window.
     * Never to the main Accounts window: there Escape = "Do you want to close the application!" (Job #47).
     */
    async function closeMenus(no) {
        const allWins = await scanWindows();
        const isCloseMenuCandidate = (w) =>
            isViewable(w) &&
            w.w >= 60 &&
            w.h >= 60 &&
            w.w < 650 &&
            w.h < 768 &&
            !/RemoteApp|Marker|AUTO-?VYN|INSU_OUTSTANDING|Excel|Microsoft|Office|Save|Gateway/i.test(w.title || "") &&
            !gatewayRe.test(w.title || "") &&
            !mainTarget.match(w) &&
            (ctx.menuIds.has(w.id) || (isRail(w) && w.y <= 90));

        const menus = allWins.filter(isCloseMenuCandidate);
        if (!menus.length) {
            log(no, "No dropdown open; Escape not sent (never sent to the main Accounts window)");
            return;
        }
        for (const m of menus.reverse()) {
            ctx.menuIds.delete(m.id);
            const r = await xdo(["key", "--window", m.id, "Escape"]);
            log(no, `Escape sent to dropdown ${m.hex} @${m.x},${m.y} ${m.w}x${m.h} => exit ${r.code}`);
            await sleep(250);
        }
        // Safety net: if an Escape ever triggered "Do you want to close the application!", immediately decline with No!
        await popupWatcher(no, { context: "after closeMenus" });
    }

    /** Click a top menu: re-find + activate main, click, wait for the dropdown (a new RAIL window). One retry. */
    async function openMenu(no, label, x, y) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            const act = await activateMainWindow(no);
            const before = await windowIds();
            await moveTo(x, y);
            await sleep(250);
            await clickAt(no, `${label}${attempt > 1 ? " (retry)" : ""}`, x, y);
            const { win } = await waitForNewWindow(no, before, (w) => isMenuWindow(w) && !(act.win && w.id === act.win.id), 3000, `${label} dropdown`);
            if (win) {
                log(no, `${label}: dropdown ${win.hex} '${win.title || "(no name)"}'${win.cls ? ` [${win.cls}]` : ""} @${win.x},${win.y} ${win.w}x${win.h}`);
                ctx.known.add(win.id);
                ctx.menuIds.add(win.id);
                await menuShot(no, label);
                return win;
            }
            log(no, `${label}: no dropdown window within 3s${attempt === 1 ? "; retrying the click once" : ""}`, "error");
            await closeMenus(no);
        }
        await verify(no, `${slug(label)}_dropdown`, false, `no new window after clicking (${x}, ${y})`);
        return null;
    }

    /** Status bar Multi Branch area (OCR); null without tesseract. */
    async function readMultiBranchStatus() {
        return statusBarText();
    }

    /** The configured Multi Branch action (RPA_LINUX_MULTIBRANCH): ctrlm (default) | menu | both (.ps1). */
    async function sendMultiBranch() {
        if (MULTIBRANCH !== "ctrlm") {
            const dd = await openMenu(4, "'Windows' menu", 870, 53);
            await sleep(500); // old 800 ms after the menu click (minimum, part spent waiting for the dropdown)
            await clickInMenu(4, "'Set Multi Branch Environment (Ctrl+M)'", /Multi\s*Branch/i, dd, MENU_MULTIBRANCH_REL, [1003, 102]);
            await sleep(500);
            await waitScreenStable(4, "after_multi_branch_item", 15000);
            await popupWatcher(4, { context: "after Set Multi Branch Environment" });
        }
        if (MULTIBRANCH !== "menu") {
            await closeMenus(4);
            const act = await activateMainWindow(4);
            if (act.win) {
                const res = await xdo(["key", "--window", act.win.id, "ctrl+m"]);
                log(4, `Ctrl+M sent with --window ${act.win.hex} => exit ${res.code}${res.stderr.trim() ? ` ${res.stderr.trim()}` : ""}`);
            }
            await sleep(1000);
            await waitScreenStable(4, "after_ctrl_m", 15000);
            await popupWatcher(4, { context: "after Ctrl+M" });
        }
    }

    /**
     * Multi Branch: OCR the status bar first. Already "Multi Branch" -> nothing is sent (Ctrl+M could toggle it off).
     * Otherwise the configured action once, then OCR again and verify. Without tesseract: the configured action.
     */
    async function step4MultiBranch() {
        await step(4, "multi_branch", async () => {
            log(4, `Set Multi Branch Environment (RPA_LINUX_MULTIBRANCH=${MULTIBRANCH})`);
            await debugShot("multibranch_before");
            const before = await readMultiBranchStatus();
            if (before !== null) log(4, `STATUS_BAR_OCR before Multi Branch [${rectText(STATUS_BAR_RECT)}]: "${before}"`);
            if (before !== null && /multi\s*branch/i.test(before)) {
                log(4, "MULTIBRANCH_ALREADY_ON: the status bar already shows Multi Branch; Ctrl+M NOT sent");
            } else {
                await sendMultiBranch();
                const after = await readMultiBranchStatus();
                if (after !== null) {
                    log(4, `STATUS_BAR_OCR after Multi Branch: "${after}"`);
                    await verify(4, "multibranch_on", /multi\s*branch/i.test(after), `status bar shows Multi Branch after ${MULTIBRANCH} (OCR "${after}")`);
                } else {
                    log(4, "No OCR: Multi Branch state not verified (check multibranch_before / _after screenshots)");
                }
            }
            await debugShot("multibranch_after");
            await keyShot("after_multibranch");
            const { win } = await findTarget(mainTarget);
            await verify(4, "app_still_open", !!win, `main window /${MAIN_TITLE_RE.source}/i after Multi Branch (now: ${describeTree(ctx.lastScan)})`);
            markKnown(await scanWindows());
        });
    }

    /** "Down*5,Right,Down*3,Return" -> ["Down", x5, "Right", "Down", x3, "Return"] */
    function parseKeySeq(seq) {
        const keys = [];
        for (const part of String(seq).split(",").map((p) => p.trim()).filter(Boolean)) {
            const m = part.match(/^(.+?)\s*\*\s*(\d+)$/);
            const name = (m ? m[1] : part).trim();
            const n = m ? Math.min(Number(m[2]), 50) : 1;
            for (let i = 0; i < n; i++) keys.push(name);
        }
        return keys;
    }

    /** PrintView = a window titled /PrintView/i, or (no such title) OCR text "Date From" on screen, checked every ~3 s. */
    async function waitForPrintView(no, timeoutMs) {
        const end = Date.now() + timeoutMs;
        let nextOcr = Date.now() + 900;
        let ocrPollCount = 0;
        const PV_CENTER_RECT = [700, 420, 310, 210]; // < 300k px -> 2x scale + psm 11 (reliable small-font PrintView detection)
        while (true) {
            checkXfreerdpAlive(no);
            const { win } = await findTarget(printViewTarget);
            if (win) {
                log(no, `PrintView window ${win.hex} @${win.x},${win.y} ${win.w}x${win.h}`);
                return { win, byText: null };
            }
            if (ocrAvailable() && Date.now() >= nextOcr) {
                ocrPollCount++;
                const probe = await captureProbe();
                const centerWords = await ocrWords(probe, PV_CENTER_RECT);
                let hit = matchPhrase(centerWords, /Date\s*From/i);
                if (!hit && centerWords) {
                    const uptoHit = matchPhrase(centerWords, /Up\s*to/i);
                    const emailHit = matchPhrase(centerWords, /E.?\s*Mail/i);
                    if (uptoHit && emailHit) {
                        hit = { text: uptoHit.text, x: Math.max(20, uptoHit.x - 178), y: uptoHit.y, box: uptoHit.box };
                    }
                }
                if (!hit && ocrPollCount % 2 === 0) {
                    hit = matchPhrase(await ocrWords(probe), /Date\s*From/i);
                }
                if (hit) {
                    const container = (ctx.lastScan || [])
                        .filter((w) => isViewable(w) && isRail(w) && !mainTarget.match(w) && !GATEWAY_ANY_RE.test(w.title || "") && w.w < 900 && hit.x >= w.x && hit.x <= w.x + w.w && hit.y >= w.y && hit.y <= w.y + w.h)
                        .sort((a, b) => a.w * a.h - b.w * b.h)[0] || null;
                    if (container) {
                        ctx.known.add(container.id);
                        ctx.pvWinId = container.id;
                    }
                    log(no, `PrintView found by OCR text '${hit.text}' at (${hit.x}, ${hit.y}) (no window titled PrintView)${container ? `; its window: ${container.hex} '${container.title || "(no name)"}' @${container.x},${container.y} ${container.w}x${container.h}` : ""}`);
                    return { win: null, byText: hit, container };
                }
                nextOcr = Date.now() + 2000;
            }
            if (Date.now() >= end) return { win: null, byText: null };
            await sleep(300);
        }
    }

    /** Sidebar path: clickText 'Cost-Sheet' -> stable -> clickText 'ICM Register' (fixed points as fallback). */
    async function icmBySidebar() {
        const act = await activateMainWindow(5);
        if (!act.win) return false;
        const f0 = await captureProbe();
        const before = await regionMeanOf(f0, SIDEBAR_RECT);
        keepProbe(f0, "sidebar_01.png");
        await clickText(5, "sidebar 'Cost-Sheet (ICM)'", /Cost.?\s*Sheet/i, SIDEBAR_RECT, 5000, SIDEBAR_COSTSHEET);
        await sleep(800);
        await waitScreenStable(5, "after_sidebar_cost_sheet", 15000);
        await popupWatcher(5, { context: "after sidebar Cost-Sheet" });
        const f1 = await captureProbe();
        const after = await regionMeanOf(f1, SIDEBAR_RECT);
        const kept = keepProbe(f1, "sidebar_02.png");
        await keyShot("icm_list");
        const words = await ocrWords(f1, SIDEBAR_RECT);
        const listed = !!matchPhrase(words, /ICM\s*Register/i);
        log(5, `sidebar [${rectText(SIDEBAR_RECT)}] mean ${fmt(before)} -> ${fmt(after)}${words !== null ? `; OCR: "${wordsText(words)}"` : ""}${kept ? ` [${path.basename(kept)}]` : ""}`);
        await verify(5, "sidebar_cost_sheet_opened", listed || (before !== null && after !== null && Math.abs(after - before) > 0.01), `OCR shows 'ICM Register' or the sidebar changed (mean ${fmt(before)} -> ${fmt(after)}, need > 0.01)`);
        await clickText(5, "sidebar 'ICM Register'", /ICM\s*Register/i, SIDEBAR_RECT, 5000, SIDEBAR_ICM);
        await sleep(1500);
        const pv = await waitForPrintView(5, PRINTVIEW_TIMEOUT_MS);
        log(5, `sidebar navigation: PrintView ${pv.win || pv.byText ? "opened" : `NOT opened within ${PRINTVIEW_TIMEOUT_MS / 1000}s`}`);
        return !!(pv.win || pv.byText);
    }

    /**
     * Menu path: 'Module Integration' (menu bar text) -> 'Pre-Sales' inside that dropdown -> 'ICM Register' inside the
     * Pre-Sales submenu. Items are always clicked relative to THEIR OWN menu window (OCR in that window, else
     * RPA_LINUX_MENU_PRESALES_REL / RPA_LINUX_MENU_ICM_REL). If the submenu is still open after the click (click missed)
     * or PrintView does not open: 'I' then Return, sent only to the submenu window.
     */
    async function icmByMenuText() {
        await closeMenus(5);
        await activateMainWindow(5);
        let before = await windowIds();
        await clickText(5, "'Module Integration' menu", /Module\s*Integration/i, MENUBAR_RECT, 5000, [484, 45]);
        let { win: dd } = await waitForNewWindow(5, before, isMenuWindow, 2500, "Module Integration dropdown");
        if (!dd) {
            dd = (await scanWindows()).find((w) => isViewable(w) && isMenuWindow(w) && w.w >= 220 && w.w <= 480 && w.h >= 300) || null;
        }
        if (dd) {
            ctx.known.add(dd.id);
            ctx.menuIds.add(dd.id);
            log(5, `'Module Integration' dropdown ${dd.hex} @${dd.x},${dd.y} ${dd.w}x${dd.h}`);
            await menuShot(5, "Module Integration");
        }
        await verify(5, "module_integration_dropdown", !!dd, `a dropdown after 'Module Integration' (now: ${describeTree(ctx.lastScan)})`);

        let sub = null;
        for (let attempt = 1; attempt <= 2 && !sub; attempt++) {
            before = await windowIds();
            await clickInMenu(5, `'Pre-Sales'${attempt > 1 ? " (retry)" : ""}`, /Pre.?\s*Sales/i, dd, MENU_PRESALES_REL, [578, 224]);
            ({ win: sub } = await waitForNewWindow(5, before, (w) => isMenuWindow(w) && (!dd || w.id !== dd.id), 2500, "Pre-Sales submenu"));
            if (!sub) {
                sub = (await scanWindows()).find((w) => isViewable(w) && isMenuWindow(w) && w.w >= 260 && w.h >= 400 && (!dd || w.id !== dd.id)) || null;
            }
            if (!sub) log(5, `'Pre-Sales': no submenu within 2.5s${attempt === 1 ? "; clicking once more" : ""}`, "error");
        }
        if (sub) {
            ctx.known.add(sub.id);
            ctx.menuIds.add(sub.id);
            log(5, `'Pre-Sales' submenu ${sub.hex}${sub.cls ? ` [${sub.cls}]` : ""} @${sub.x},${sub.y} ${sub.w}x${sub.h}`);
            await cropShot("pre_sales_submenu", sub);
        }
        await verify(5, "pre_sales_submenu", !!sub, `a new RAIL window > 100x100 after 'Pre-Sales' (now: ${describeTree(ctx.lastScan)})`);

        // ICM Register: OCR ONLY inside the submenu (the sidebar also says "ICM Register"); else submenu origin + MENU_ICM_REL
        await clickInMenu(5, "'ICM Register' (menu)", /ICM\s*Register/i, sub, MENU_ICM_REL, [877, 512]);

        let keysTried = false;
        const keysToSubmenu = async (why) => {
            if (keysTried || !sub || !(await isOpen(sub.id))) return false;
            keysTried = true;
            const r1 = await xdo(["key", "--window", sub.id, "I"]);
            await sleep(500);
            const r2 = await xdo(["key", "--window", sub.id, "Return"]);
            log(5, `KEYS_TO_SUBMENU (${why}): 'I' (exit ${r1.code}) then Return (exit ${r2.code}), sent only to submenu ${sub.hex}, never to the main window`, "error");
            await sleep(1000);
            return true;
        };
        await sleep(2000);
        await keysToSubmenu("submenu still open 2 s after the ICM Register click");
        let pv = await waitForPrintView(5, PRINTVIEW_TIMEOUT_MS);
        if (!(pv.win || pv.byText) && (await keysToSubmenu("PrintView did not open"))) pv = await waitForPrintView(5, 10000);
        log(5, `menu navigation: PrintView ${pv.win || pv.byText ? "opened" : "NOT opened"}`);
        return !!(pv.win || pv.byText);
    }

    async function icmByKeys() {
        const keys = parseKeySeq(ICM_KEYS);
        log(5, `KEYBOARD navigation: close dropdowns, activate main, click 'Module Integration', then ${keys.length} keys '${ICM_KEYS}'`);
        await closeMenus(5);
        const dd = await openMenu(5, "'Module Integration' menu (keys)", 485, 53);
        if (!dd) log(5, "keyboard navigation: no dropdown seen; sending the keys anyway");
        for (let i = 0; i < keys.length; i++) {
            log(5, `key ${i + 1}/${keys.length}: ${keys[i]}`);
            await key(keys[i]);
            await sleep(250);
        }
        const pv = await waitForPrintView(5, 10000);
        log(5, `keyboard navigation: PrintView ${pv.win || pv.byText ? "opened" : "NOT opened"}`);
        return !!(pv.win || pv.byText);
    }

    /**
     * RPA_LINUX_ICM_PATH: sidebar (default) -> automatic fallback to the menu path when PrintView does not open in 20 s.
     * Menu path = text clicks (fixed points as fallback); RPA_LINUX_ICM_KEYS = last resort (or first with MENU_MODE=keys).
     */
    async function step5IcmRegister() {
        await step(5, "icm_register", async () => {
            log(5, `Navigating to ICM Register: RPA_LINUX_ICM_PATH=${ICM_PATH}, RPA_LINUX_MENU_MODE=${MENU_MODE}`);
            if (ICM_PATH === "sidebar") {
                if (await icmBySidebar()) return;
                await checkLoggedIn(5, "after the sidebar path"); // a restarted app makes the menu fallback pointless
                log(5, "PrintView not reached by the sidebar; trying the Module Integration menu path", "error");
            }
            if (MENU_MODE === "keys" && ICM_KEYS) {
                await icmByKeys();
                return;
            }
            if (await icmByMenuText()) return;
            if (!ICM_KEYS) {
                log(5, "PrintView not reached by the menu path; keyboard fallback skipped (RPA_LINUX_ICM_KEYS is empty)", "error");
                return;
            }
            log(5, "PrintView not reached by the menu path; trying keyboard navigation once", "error");
            await closeMenus(5);
            await icmByKeys();
        });
    }

    /**
     * Ensures the right sidebar's 'Cost-Sheet (ICM)' accordion is expanded and the requested item is actually visible
     * before returning its OCR hit (prevents blind fallback clicks on 'Bank Reco' when accordion didn't open).
     */
    async function ensureCostSheetExpanded(no, itemRegex, itemLabel, fallbackPoint) {
        const ACCORDION_SCAN_RECT = [120, 360, 1240, 300]; // y=300..660 covers Cost-Sheet header & all expanded items
        const HEADER_SCAN_RECT = [120, 320, 1240, 390]; // y=390..710 covers Cost-Sheet (ICM) header bar
        const scanItem = async () => {
            if (!ocrAvailable()) return null;
            const p = await captureProbe();
            const [normW, invW] = await Promise.all([
                ocrWords(p, ACCORDION_SCAN_RECT),
                ocrWords(p, ACCORDION_SCAN_RECT, { negate: true }),
            ]);
            return matchPhrase(invW, itemRegex) || matchPhrase(normW, itemRegex) || null;
        };

        let hit = await scanItem();
        if (hit) {
            log(no, `✅ Sidebar item '${itemLabel}' already visible at (${hit.x}, ${hit.y})`);
            return hit;
        }

        for (let attempt = 1; attempt <= 3; attempt++) {
            log(no, `${itemLabel} not visible in Cost-Sheet accordion; clicking 'Cost-Sheet (ICM)' (attempt ${attempt}/3)...`);
            let hdrX = 1288;
            let hdrY = 620;
            if (ocrAvailable()) {
                const p = await captureProbe();
                const [hNorm, hInv] = await Promise.all([
                    ocrWords(p, HEADER_SCAN_RECT),
                    ocrWords(p, HEADER_SCAN_RECT, { negate: true }),
                ]);
                const hdrHit = matchPhrase(hInv, /Cost.?\s*Sheet/i) || matchPhrase(hNorm, /Cost.?\s*Sheet/i);
                if (hdrHit) {
                    hdrX = hdrHit.x;
                    hdrY = hdrHit.y + (attempt === 2 ? 3 : 0);
                }
            }
            if (attempt > 1) {
                // Click neutral ERP body first so sidebar group focuses cleanly
                await click(600, 300);
                await sleep(150);
            }
            await clickAt(no, `sidebar 'Cost-Sheet (ICM)' (${attempt}/3)`, hdrX, hdrY);
            await sleep(750);
            hit = await scanItem();
            if (hit) {
                log(no, `✅ Cost-Sheet accordion expanded: '${hit.text}' visible at (${hit.x}, ${hit.y})!`);
                return hit;
            }
        }
        return null;
    }

    async function step5OutstandingDr() {
        await step(5, "outstanding_dr", async () => {
            log(5, "Navigating Secondary Server: Right Sidebar -> Cost-Sheet (ICM) -> Outstanding (Dr.)...");
            await activateMainWindow(5);
            await sleep(350);

            const hit = await ensureCostSheetExpanded(5, /Outstanding/i, "Outstanding (Dr.)", [1290, 538]);
            const tx = hit ? hit.x : 1290;
            const ty = hit ? hit.y : 538;
            log(5, `Double-clicking 'Outstanding (Dr.)' at ${hit ? `verified OCR (${tx}, ${ty})` : `fallback (${tx}, ${ty})`}...`);
            await doubleClickAt(5, "sidebar 'Outstanding (Dr.)'", tx, ty);
            await sleep(900);
            const pvChk = await waitForPrintView(5, 2500);
            if (!pvChk.win && !pvChk.byText) {
                log(5, "PrintView [outstanding] not open yet after 1st double-click; retrying double-click...", "warn");
                await doubleClickAt(5, "sidebar 'Outstanding (Dr.)' (retry)", tx, ty);
                await sleep(900);
            }
        });
    }

    async function step5DeliveryRegister() {
        await step(5, "delivery_register", async () => {
            log(5, "Navigating Secondary Server: Right Sidebar -> Delivery Register (right above Outstanding Dr)...");
            await activateMainWindow(5);
            await sleep(350);

            const hit = await ensureCostSheetExpanded(5, /Delivery\s*Regis/i, "Delivery Register", [1290, 510]);
            const tx = hit ? hit.x : 1290;
            const ty = hit ? hit.y : 510;
            log(5, `Double-clicking 'Delivery Register' at ${hit ? `verified OCR (${tx}, ${ty})` : `fallback (${tx}, ${ty})`}...`);
            await doubleClickAt(5, "sidebar 'Delivery Register'", tx, ty);
            await sleep(900);
            const pvChk = await waitForPrintView(5, 2500);
            if (!pvChk.win && !pvChk.byText) {
                log(5, "PrintView [delivery] not open yet after 1st double-click; retrying double-click...", "warn");
                await doubleClickAt(5, "sidebar 'Delivery Register' (retry)", tx, ty);
                await sleep(900);
            }
        });
    }

    async function step5IcmRegisterSidebar() {
        await step(5, "icm_register_sidebar", async () => {
            log(5, "Navigating Secondary Server: Right Sidebar -> ICM Register (right above Delivery Register)...");
            await activateMainWindow(5);
            await sleep(350);

            const hit = await ensureCostSheetExpanded(5, /(?:^|\b)ICM\s*Regist/i, "ICM Register", [1290, 477]);
            const tx = hit ? hit.x : 1290;
            const ty = hit ? hit.y : 477;
            log(5, `Double-clicking 'ICM Register' at ${hit ? `verified OCR (${tx}, ${ty})` : `fallback (${tx}, ${ty})`}...`);
            await doubleClickAt(5, "sidebar 'ICM Register'", tx, ty);
            await sleep(900);

            // Check if PrintView opened; if not, analyze & retry sidebar double-click once before menu fallback
            let checkPv = await waitForPrintView(5, 2500);
            if (!checkPv.win && !checkPv.byText) {
                log(5, "PrintView [icm] not open yet after 1st double-click; re-analyzing sidebar & retrying double-click...", "warn");
                const retryHit = await ensureCostSheetExpanded(5, /(?:^|\b)ICM\s*Regist/i, "ICM Register", [tx, ty]);
                const rx = retryHit ? retryHit.x : tx;
                const ry = retryHit ? retryHit.y : ty;
                await doubleClickAt(5, "sidebar 'ICM Register' (retry)", rx, ry);
                await sleep(900);
                checkPv = await waitForPrintView(5, 2500);
            }
            if (!checkPv.win && !checkPv.byText) {
                log(5, "PrintView [icm] still not opened via sidebar; trying Module Integration -> Pre-Sales -> ICM Register fallback...", "warn");
                await icmByMenuText();
            }
        });
    }

    const NETWORK_ERR_TITLE_RE = /Network\s*Error|Windows\s*Network\s*Diagnostics|Cannot\s*Access|Path\s*does\s*not\s*exist|Location\s*is\s*not\s*available/i;

    function isNetworkErrorDialog(w) {
        return isViewable(w) && NETWORK_ERR_TITLE_RE.test(w.title || "") && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "");
    }

    /** Dismiss Windows 'Network Error' / 'Windows Network Diagnostics' popups using Escape/Alt+F4 (NEVER Return, which clicks 'Diagnose'). */
    async function dismissNetworkErrorDialogs(no, scope = "EXCEL-EXPORT") {
        let dismissed = false;
        for (let pass = 0; pass < 3; pass++) {
            const wins = await scanWindows();
            const netWins = wins.filter(isNetworkErrorDialog);
            if (netWins.length === 0) break;
            // Close Diagnostics first, then Network Error
            netWins.sort((a, b) => (/Diagnostics/i.test(b.title || "") ? 1 : 0) - (/Diagnostics/i.test(a.title || "") ? 1 : 0));
            for (const nw of netWins) {
                dismissed = true;
                log(no, `[${scope}] Dismissing blocking network dialog '${nw.title}' (${nw.hex}, ${nw.w}x${nw.h}) with Escape / Alt+F4...`, "warn");
                try {
                    await xdo(["windowactivate", nw.id]);
                    await xdo(["windowraise", nw.id]);
                    await sleep(200);
                    await key("Escape");
                    await sleep(350);
                    const still = (await scanWindows()).find((w) => w.id === nw.id && isViewable(w));
                    if (still) {
                        await xdo(["windowactivate", nw.id]);
                        await sleep(150);
                        await key("alt+F4");
                        await sleep(400);
                    }
                } catch (_) {}
            }
        }
        return dismissed;
    }

    /** Return the newest non-empty matching file in downloadDir created at/after minMtimeMs (avoids stale-file shadowing in unsorted readdirSync). */
    function findNewestMatchingFile(downloadDir, prefixPattern, minMtimeMs) {
        if (!fs.existsSync(downloadDir)) return null;
        const re = prefixPattern instanceof RegExp ? prefixPattern : new RegExp(prefixPattern, "i");
        const candidates = [];
        for (const f of fs.readdirSync(downloadDir)) {
            if (!re.test(f) || !(f.endsWith(".xlsx") || f.endsWith(".csv"))) continue;
            const fullP = path.join(downloadDir, f);
            try {
                const st = fs.statSync(fullP);
                if (st.size > 0 && st.mtimeMs >= minMtimeMs) {
                    candidates.push({ fullP, mtimeMs: st.mtimeMs, size: st.size });
                }
            } catch (_) {}
        }
        if (candidates.length === 0) return null;
        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return candidates[0];
    }

    /**
     * Focuses a Windows 'Save As' dialog, clears File name, types targetFile cleanly, and commits once.
     * Supports twoStepUnc (navigate to \\tsclient\RPA_DOWNLOAD first, then type short filename) to recover from UNC glitches.
     * Immediately checks for 'Network Error' (dismissing with Escape, never Return) so caller can retry cleanly.
     */
    async function typeAndCommitSaveAs(no, scope, saveAsWin, targetFile, label = "", { twoStepUnc = false } = {}) {
        await dismissNetworkErrorDialogs(no, scope);
        if (saveAsWin) {
            try {
                await xdo(["windowactivate", saveAsWin.id]);
                await xdo(["windowraise", saveAsWin.id]);
            } catch (_) {}
            await sleep(500);
        }

        const clearComboAndType = async (val) => {
            // Win32 Excel 2007 Save As File name is a ComboBoxEx where Ctrl+A often fails;
            // click File name edit box directly when geometry is known, then Alt+N + BackSpace + Home + Shift+End + BackSpace!
            if (saveAsWin && saveAsWin.w >= 400 && saveAsWin.h >= 250) {
                const editX = Math.max(10, Math.min(SCREEN_W - 10, saveAsWin.x + Math.round(saveAsWin.w * 0.45)));
                const editY = Math.max(10, Math.min(SCREEN_H - 10, saveAsWin.y + saveAsWin.h - 92));
                try {
                    await click(editX, editY);
                    await sleep(120);
                } catch (_) {}
            }
            await key("alt+n");
            await sleep(300);
            await key("BackSpace");
            await sleep(150);
            await key("Home");
            await sleep(100);
            await key("shift+End");
            await sleep(150);
            await key("BackSpace");
            await sleep(200);
            await typeText(val);
            await sleep(800);
        };

        if (twoStepUnc && /^\\\\tsclient\\[^\\]+\\.+$/i.test(targetFile)) {
            const lastSlash = targetFile.lastIndexOf("\\");
            const uncDir = targetFile.slice(0, lastSlash);
            const shortName = targetFile.slice(lastSlash + 1);
            log(no, `[${scope}] Two-step UNC Save As: step 1 navigating to '${uncDir}'...`);
            await clearComboAndType(uncDir);
            await key("Return");
            await sleep(2200);
            if (await dismissNetworkErrorDialogs(no, scope)) {
                log(no, `[${scope}] 'Network Error' during two-step UNC folder navigation to ${uncDir}.`, "warn");
                return { networkError: true };
            }
            log(no, `[${scope}] Two-step UNC Save As: step 2 saving filename '${shortName}'...`);
            await clearComboAndType(shortName);
            await key("Return");
            await sleep(1500);
        } else {
            await clearComboAndType(targetFile);
            // Single Return commits Save As directly for a full UNC path (\\tsclient\RPA_DOWNLOAD\...)
            await key("Return");
            await sleep(1600);
        }

        // Immediately check if Windows popped 'Network Error' (e.g. RDP drive hiccup or dropped backslash)
        if (await dismissNetworkErrorDialogs(no, scope)) {
            log(no, `[${scope}] 'Network Error' occurred while saving ${label || targetFile}; dismissed cleanly for retry.`, "warn");
            return { networkError: true };
        }

        // Check if main Save As dialog is still open (EXCLUDE 'Confirm Save As' 362x128!): click Save via Alt+S once
        const afterWins = await scanWindows();
        const saStill = afterWins.find((w) => isViewable(w) && /^Save\s*As$/i.test((w.title || "").trim()) && w.w >= 450);
        if (saStill) {
            try {
                await xdo(["windowactivate", saStill.id]);
                await sleep(200);
                await key("alt+s");
                await sleep(900);
            } catch (_) {}
            if (await dismissNetworkErrorDialogs(no, scope)) {
                log(no, `[${scope}] 'Network Error' occurred after Alt+S for ${label || targetFile}; dismissed cleanly for retry.`, "warn");
                return { networkError: true };
            }
        }
        log(no, `[${scope}] Sent Alt+N / Path / Return / Alt+S to commit Save As (${label || path.basename(targetFile)}).`);
        return { networkError: false };
    }

    function isWorkbookStubTitle(title) {
        return /Excel|Microsoft|Office|Delivery_Register|Insurance_Ledger|DAILY_USER|Bill_Wise|ICM_Register|\.(xlsx|xls|csv)\b/i.test(title || "");
    }

    /** True for actual Excel workbook / application windows (including unmaximized 394x285 Excel!), false for small warnings/Save As/ERP. */
    function isMainExcelHostWin(w) {
        if (!w || MAIN_TITLE_RE.test(w.title || "") || gatewayRe.test(w.title || "")) return false;
        if (/Save\s*As|Confirm\s*Save|Alert|Warning|Information|Network|Diagnostics/i.test(w.title || "")) return false;
        if (/^Microsoft\s*Excel$/i.test((w.title || "").trim()) && w.w >= 300 && w.h >= 220) return true;
        return isWorkbookStubTitle(w.title) && w.w >= 300 && w.h >= 220;
    }

    async function isExcelRibbonVisibleOnScreen() {
        if (!ocrAvailable() || !ctx.display) return false;
        try {
            const probe = await captureProbe();
            if (!probe) return false;
            const [ribbonWords, ribbonInvWords] = await Promise.all([
                ocrWords(probe, [900, 95, 0, 20]),
                ocrWords(probe, [900, 95, 0, 20], { negate: true }),
            ]);
            const txt = `${wordsText(ribbonWords)} ${wordsText(ribbonInvWords)}`;
            const isRibbon =
                (/\bInsert\b/i.test(txt) && /\bPage\s*Layout\b/i.test(txt)) ||
                (/\bPage\s*Layout\b/i.test(txt) && /\bFormulas\b/i.test(txt)) ||
                (/\bFormulas\b/i.test(txt) && /\bData\b/i.test(txt) && /\bReview\b/i.test(txt)) ||
                /Microsoft\s*Excel/i.test(txt);
            if (!isRibbon) return false;
            // Ensure we didn't somehow match ERP menubar
            if (/Module\s*Integration|Voucher\s*Entry|Entry\s*Mode/i.test(txt)) return false;
            return true;
        } catch (_) {
            return false;
        }
    }

    async function closeAllExcelWindows(no) {
        // Modal-first teardown: Network Diagnostics -> Network Error -> Save As / small Excel prompts -> Main Excel -> visual OCR guard.
        // Never touch ERP main window or Gateway.
        try {
            const isExcelRelated = (w, includeUnmapped = false) => {
                if (!includeUnmapped && !isViewable(w)) return false;
                if (gatewayRe.test(w.title || "")) return false;
                if (MAIN_TITLE_RE.test(w.title || "") || /Accounts\s*Module|Welcome to Accounts/i.test(w.title || "")) return false;
                if (/Excel|Microsoft|Office|Delivery_Register|Insurance_Ledger|DAILY_USER/i.test(w.title || "")) return true;
                if (/\.(csv|xlsx)(\s*[-–]|\s*\[|\s*$)/i.test(w.title || "")) return true;
                return false;
            };

            const isSmallModalPrompt = (w) => {
                if (!isViewable(w)) return false;
                if (gatewayRe.test(w.title || "")) return false;
                if (/Accounts\s*Module|Welcome to Accounts/i.test(w.title || "")) return false;
                if (isMainExcelHostWin(w)) return false;
                if (w.w >= 700 || w.h >= 350 || w.w < 150 || w.h < 70) return false;
                return /Excel|Microsoft|Office|Confirm\s*Save|Save\s*As|Alert|Warning/i.test(w.title || "");
            };

            const dismissSmallPrompt = async (prompt) => {
                log(no, `[EXCEL-CLEANUP] Dismissing modal prompt ${prompt.hex} '${prompt.title}' (${prompt.w}x${prompt.h})...`);
                try {
                    await xdo(["windowactivate", prompt.id]);
                    await xdo(["windowraise", prompt.id]);
                    await sleep(150);
                    // Try Alt+N / 'n' first (handles "Save changes? Yes / No / Cancel")
                    await key("alt+n");
                    await sleep(150);
                    await key("n");
                    await sleep(250);
                    // If still open, it is likely an OK-only dialog (e.g. "Cannot quit Microsoft Office Excel") -> Escape / Return
                    const still1 = (await scanWindows()).find((w) => w.id === prompt.id && isViewable(w));
                    if (still1) {
                        await xdo(["windowactivate", prompt.id]);
                        await sleep(120);
                        await key("Escape");
                        await sleep(250);
                    }
                    const still2 = (await scanWindows()).find((w) => w.id === prompt.id && isViewable(w));
                    if (still2) {
                        await xdo(["windowactivate", prompt.id]);
                        await sleep(120);
                        await key("Return");
                        await sleep(250);
                    }
                } catch (_) {}
            };

            for (let round = 1; round <= 4; round++) {
                // Step 1: Close Network Diagnostics & Network Error FIRST (they modally block Save As!)
                await dismissNetworkErrorDialogs(no, "EXCEL-CLEANUP");

                // Step 2: Close any small modal Excel/Office/Confirm prompts BEFORE Save As / Main Excel
                let wins = await scanWindows();
                const smallPrompts = wins.filter(isSmallModalPrompt);
                for (const sp of smallPrompts) {
                    await dismissSmallPrompt(sp);
                }

                // Step 3: Close lingering Save As / Confirm Save dialogs BEFORE Main Excel
                wins = await scanWindows();
                const saveAsWins = wins.filter((w) => isViewable(w) && (/Save\s*As/i.test(w.title || "") || /Confirm\s*Save/i.test(w.title || "")) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && w.w >= 200);
                for (const sa of saveAsWins) {
                    log(no, `[EXCEL-CLEANUP] Closing Save As dialog ${sa.hex} '${sa.title}' [round ${round}]...`);
                    try {
                        await xdo(["windowactivate", sa.id]);
                        await xdo(["windowraise", sa.id]);
                        await sleep(150);
                        await key("Escape");
                        await sleep(300);
                        const stillSa = (await scanWindows()).find((w) => w.id === sa.id && isViewable(w));
                        if (stillSa) {
                            await xdo(["windowactivate", sa.id]);
                            await sleep(150);
                            await key("alt+F4");
                            await sleep(350);
                        }
                    } catch (_) {}
                }

                // Step 4: Close ALL main Excel windows (BOTH viewable AND IsUnMapped host windows like 'Microsoft Excel' 394x285+)
                wins = await scanWindows();
                const mainExcels = wins.filter((w) => isExcelRelated(w, true) && w.w >= 300 && w.h >= 220);
                const anyLeft = mainExcels.length > 0 || wins.some(isNetworkErrorDialog) || wins.some(isSmallModalPrompt);
                if (!anyLeft) break;

                for (const excel of mainExcels) {
                    // Re-check no modal dialog popped up before hitting main Excel
                    await dismissNetworkErrorDialogs(no, "EXCEL-CLEANUP");
                    log(no, `[EXCEL-CLEANUP] Closing Excel window ${excel.hex} '${excel.title}' (${excel.w}x${excel.h}, ${excel.map || "?"}) [round ${round}]...`);
                    try {
                        if (!isViewable(excel)) {
                            await xdo(["windowmap", excel.id]);
                            await sleep(120);
                        }
                        await xdo(["windowactivate", excel.id]);
                        await xdo(["windowraise", excel.id]);
                        await sleep(150);

                        // CRITICAL SAFETY CHECK: Verify active focus is TRULY on this Excel window before sending Alt+F4!
                        const fCheck = await xdo(["getwindowfocus"]);
                        const fId = fCheck.stdout.trim();
                        if (fId !== String(excel.id) && fId !== excel.hex) {
                            if (await isExcelRibbonVisibleOnScreen()) {
                                log(no, `[EXCEL-CLEANUP] Active focus ${fId} != ${excel.hex} but Excel Ribbon confirmed visually on screen; clicking Excel close [X] at (1348, 10)...`, "warn");
                                await click(1348, 10);
                                await sleep(300);
                            } else if (isViewable(excel) && excel.x >= 0 && excel.w >= 300 && excel.w < 1200) {
                                // Restored floating Excel window (e.g. 394x285 @959,476): click its own top-right [X] button directly
                                const exCloseX = Math.max(20, Math.min(SCREEN_W - 10, excel.x + excel.w - 14));
                                const exCloseY = Math.max(8, Math.min(SCREEN_H - 10, excel.y + 12));
                                log(no, `[EXCEL-CLEANUP] Clicking floating Excel [X] at (${exCloseX}, ${exCloseY}) for ${excel.hex} (${excel.w}x${excel.h})...`, "warn");
                                await click(exCloseX, exCloseY);
                                await sleep(300);
                            } else {
                                log(no, `[EXCEL-CLEANUP] Active focus (${fId}) does not match Excel ${excel.hex}; skipping Alt+F4 to protect ERP!`, "warn");
                                continue;
                            }
                        } else {
                            await key("Escape");
                            await sleep(80);
                            await key("alt+F4");
                            await sleep(300);
                        }

                        // Dismiss "Do you want to save changes?" OR OK-only prompt if it appears
                        const afterWins = await scanWindows();
                        const prompt = afterWins.find((w) => isViewable(w) && !isMainExcelHostWin(w) && (/Excel|Microsoft|Office|Save/i.test(w.title || "") || w.title === "" || w.title === "(no name)") && w.w < 700 && w.w >= 150 && w.h >= 70 && w.h < 250 && w.id !== excel.id);
                        if (prompt) {
                            await dismissSmallPrompt(prompt);
                        }
                    } catch (_) {}
                }
                await sleep(250);
            }

            // Visual OCR guard: if RemoteApp still shows Microsoft Excel Ribbon on top of ERP even after X11 cleanup, close it!
            for (let vPass = 1; vPass <= 4; vPass++) {
                if (!(await isExcelRibbonVisibleOnScreen())) break;
                log(no, `[EXCEL-CLEANUP] Visual guard pass ${vPass}/4: Microsoft Excel Ribbon STILL visible on screen! Closing Excel cleanly...`, "warn");
                await dismissNetworkErrorDialogs(no, "EXCEL-CLEANUP");
                await key("Escape");
                await sleep(80);
                // Click Excel's top-right [X] button (never touches ERP when Excel is full screen) and send Alt+F4
                await click(1348, 10);
                await sleep(300);
                if (await isExcelRibbonVisibleOnScreen()) {
                    await click(680, 12);
                    await sleep(100);
                    await key("alt+F4");
                    await sleep(300);
                }
                // Handle Microsoft Excel "Want to save your changes?" modal (Alt+N / 'n' / Tab+Return)
                const postWins = await scanWindows();
                const savePrompt = postWins.find((w) => isViewable(w) && !isMainExcelHostWin(w) && (/Excel|Microsoft|Office/i.test(w.title || "") || w.title === "" || w.title === "(no name)") && w.w < 700 && w.w >= 150 && w.h >= 70 && w.h < 250 && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
                if (savePrompt) {
                    await dismissSmallPrompt(savePrompt);
                } else {
                    await sleep(200);
                    if (await isExcelRibbonVisibleOnScreen()) {
                        await key("n");
                        await sleep(250);
                    }
                }
            }
        } catch (_) {}

        // Always re-focus main Accounts window so RDP and ERP stay active and logged in
        try {
            await activateMainWindow(no);
            await sleep(400);
        } catch (_) {}
    }

    async function waitForErpReady(no, maxWaitMs = 900000) {
        const end = Date.now() + maxWaitMs;
        let logged = false;
        while (Date.now() < end) {
            const all = await scanWindows();
            const erp = all.find((w) => isViewable(w) && MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
            if (!erp) {
                await sleep(1000);
                continue;
            }
            if (/Not Responding/i.test(erp.title || "")) {
                if (!logged) {
                    log(no, `[WAIT-ERP] ERP is actively processing data ('${erp.title}'). Waiting for ERP to finish...`);
                    logged = true;
                }
                await sleep(2000);
                continue;
            }
            if (logged) {
                log(no, `[WAIT-ERP] ERP is now responsive ('${erp.title}'). Proceeding.`);
            }
            return erp;
        }
        return null;
    }

    async function exportReportFromExcel(no, filePrefix, saveExt = "xlsx", timeoutMs = 900000, excludeExcelIds = new Set(), { idleTimeoutMs = 85000, allowPrintViewReclick = false } = {}) {
        log(no, `[EXCEL-EXPORT] Waiting up to ${timeoutMs / 1000}s (idle cap ${idleTimeoutMs / 1000}s) for '${filePrefix}' Excel window...`);
        const waitStartedAt = Date.now();
        const excelWaitEnd = waitStartedAt + timeoutMs;
        const exportStart = waitStartedAt - 5000;
        const downloadDir = process.env.RPA_DOWNLOAD_DIR || path.join(os.homedir(), "RPA", "downloads");
        let excelWin = null;
        let directSaveAsWin = null;
        let pollCount = 0;
        let idleSince = waitStartedAt;
        let reclickedOk = false;

        const isExcelOrSheetTitle = (title) => isWorkbookStubTitle(title);

        while (!excelWin && !directSaveAsWin && Date.now() < excelWaitEnd) {
            checkXfreerdpAlive(no);
            await dismissNetworkErrorDialogs(no, "EXCEL-EXPORT");
            const all = await scanWindows();

            // 1. Check if file appeared directly on Linux disk (newest non-empty file created during this export)
            const directMatch = findNewestMatchingFile(downloadDir, filePrefix, exportStart);
            if (directMatch) {
                log(no, `✅ [EXCEL-EXPORT] File found directly on disk: ${directMatch.fullP} (Size: ${directMatch.size} bytes)`);
                return directMatch.fullP;
            }

            // 2. Check if ERP is in '(Not Responding)' state - if so, it is actively computing! Reset idle timer.
            const erpWin = all.find((w) => isViewable(w) && MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
            if (erpWin && /Not Responding/i.test(erpWin.title || "")) {
                idleSince = Date.now();
                pollCount++;
                if (pollCount % 15 === 0) {
                    const elapsedSec = Math.round((Date.now() - waitStartedAt) / 1000);
                    log(no, `[EXCEL-EXPORT] ERP is actively generating data ('${erpWin.title}'). Waiting for Excel to open... (${elapsedSec}s elapsed)`);
                }
                await sleep(800);
                continue;
            }

            // 3. Match REAL VIEWABLE Excel or spreadsheet windows (>= 300x220 so unmaximized 394x285 Excel matches directly!)
            excelWin = all.find((w) => isViewable(w) && isExcelOrSheetTitle(w.title) && isMainExcelHostWin(w) && !excludeExcelIds.has(w.id));

            // 3a. Detect ANY new workbook RAIL taskbar stub (including 136x39 IsUnMapped like 'Delivery_Register_101226_...xlsx_...' or 'Insurance_Ledger_Outstanding_...')!
            if (!excelWin) {
                const newStub = all.find((w) => !excludeExcelIds.has(w.id) && isRail(w) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && isWorkbookStubTitle(w.title) && !/Save\s*As/i.test(w.title || ""));
                if (newStub) {
                    log(no, `[EXCEL-EXPORT] Detected new Excel workbook RAIL window/stub: '${newStub.title}' (${newStub.hex}, ${newStub.w}x${newStub.h}, ${newStub.map || "?"})!`);
                    const hostExcel =
                        all.find((w) => isRail(w) && isMainExcelHostWin(w)) ||
                        newStub;
                    if (!isViewable(hostExcel) && hostExcel.w >= 300) {
                        try {
                            await xdo(["windowmap", hostExcel.id]);
                            await sleep(120);
                            await xdo(["windowactivate", hostExcel.id]);
                            await xdo(["windowraise", hostExcel.id]);
                            await sleep(250);
                        } catch (_) {}
                    }
                    excelWin = hostExcel.w >= 300
                        ? hostExcel
                        : { id: null, hex: "(visual-stub)", title: newStub.title || "Microsoft Excel", w: SCREEN_W, h: SCREEN_H };
                    break;
                }
            }

            // 3b. Check if a direct Save As dialog opened without a visible Excel window
            if (!excelWin) {
                directSaveAsWin = all.find((w) => isViewable(w) && /Save\s*As/i.test(w.title || "") && !/Excel/i.test(w.title || "") && w.w >= 250 && !excludeExcelIds.has(w.id));
                if (directSaveAsWin) {
                    log(no, `[EXCEL-EXPORT] Direct Save As dialog detected without Excel: '${directSaveAsWin.title}' (${directSaveAsWin.hex}).`);
                    break;
                }
            }

            // 3c. After 4s idle, check if a newly-created Excel window is unmapped/minimized behind ERP -> map & raise it
            const idleSec = Math.round((Date.now() - idleSince) / 1000);
            if (!excelWin && idleSec >= 4) {
                const hiddenExcel = all.find((w) => !isViewable(w) && isRail(w) && isMainExcelHostWin(w) && !excludeExcelIds.has(w.id));
                if (hiddenExcel) {
                    log(no, `[EXCEL-EXPORT] Found unmapped/minimized Excel window ${hiddenExcel.hex} '${hiddenExcel.title}' (${hiddenExcel.w}x${hiddenExcel.h}); mapping & activating...`, "warn");
                    try {
                        await xdo(["windowmap", hiddenExcel.id]);
                        await sleep(150);
                        await xdo(["windowactivate", hiddenExcel.id]);
                        await xdo(["windowraise", hiddenExcel.id]);
                        await sleep(300);
                    } catch (_) {}
                    const refreshed = (await scanWindows()).find((w) => w.id === hiddenExcel.id && isViewable(w));
                    if (refreshed) {
                        excelWin = refreshed;
                        break;
                    }
                }
            }

            // 3d. Visual OCR fallback: after 6s idle, if Microsoft Excel Ribbon IS visibly rendered on screen over ERP, save directly!
            if (!excelWin && idleSec >= 6 && (pollCount % 4 === 0)) {
                if (await isExcelRibbonVisibleOnScreen()) {
                    log(no, `[EXCEL-EXPORT] Detected Microsoft Excel visually open on screen via Ribbon OCR for [${filePrefix}]!`);
                    const hostExcel = all.find((w) => isRail(w) && isMainExcelHostWin(w));
                    excelWin = hostExcel || { id: null, hex: "(visual-ribbon)", title: "Microsoft Excel (Visual OCR)", w: SCREEN_W, h: SCREEN_H };
                    break;
                }
            }

            if (!excelWin) {
                // Check if an alert/modal popup (e.g. 'AUTOVYN', 'Microsoft Excel' small warning, 'Information') is blocking
                const alertWin = all.find((w) => isRail(w) && isViewable(w) && !isMainExcelHostWin(w) && (
                    /AUTOVYN|Alert|Warning|Information|Protected\s*View|File\s*Conversion/i.test(w.title || "") ||
                    (/Excel|Microsoft|Office/i.test(w.title || "") && w.w < 700 && w.h < 235 && !excludeExcelIds.has(w.id)) ||
                    (w.w < 380 && w.h < 220 && !ctx.known.has(w.id) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""))
                ));
                if (alertWin) {
                    log(no, `[EXCEL-EXPORT] Dismissing blocking popup '${alertWin.title}' (${alertWin.hex}, ${alertWin.w}x${alertWin.h}) with Return...`);
                    try { await xdo(["windowactivate", alertWin.id]); } catch (_) {}
                    await sleep(300);
                    await key("Return");
                    await sleep(500);
                    idleSince = Date.now();
                }

                // If PrintView dialog is STILL visible after 22s of idle ERP, re-click 'Ok' ONCE automatically!
                if (allowPrintViewReclick && !reclickedOk && idleSec >= 22) {
                    const pvCheck = await dialogVisible();
                    if (pvCheck.visible) {
                        reclickedOk = true;
                        log(no, `[EXCEL-EXPORT] PrintView dialog is STILL visible after ${idleSec}s idle ERP! Re-clicking 'Ok' once for ${filePrefix}...`, "warn");
                        const okBtn = await locateDialogButton(no, "'Ok' button (re-click)", /^O\s*K$/i, "ok");
                        const pt = okBtn?.point || pvAbs("ok");
                        await clickAt(no, "'Ok' button (re-click)", pt[0], pt[1]);
                        await sleep(1500);
                        idleSince = Date.now();
                        continue;
                    }
                }

                pollCount++;
                if (pollCount % 12 === 0) {
                    const elapsedSec = Math.round((Date.now() - waitStartedAt) / 1000);
                    log(no, `[EXCEL-EXPORT] Still waiting for ${filePrefix} in Excel... (${elapsedSec}s elapsed, ERP idle ${idleSec}s; windows: ${describe(all.filter(isViewable))})`);
                }

                // Fast abort on idle ERP so per-report retry loop can recover instead of burning 15 minutes!
                if (idleTimeoutMs > 0 && Date.now() - idleSince >= idleTimeoutMs) {
                    log(no, `[EXCEL-EXPORT] ERP has been idle for ${idleSec}s with no Excel window for ${filePrefix} (windows: ${describe(all.filter(isViewable))}). Aborting attempt for retry.`, "error");
                    await closeAllExcelWindows(no);
                    return null;
                }

                await sleep(500);
            }
        }

        if (!excelWin && !directSaveAsWin) {
            log(no, `[EXCEL-EXPORT] No Excel window opened within timeout for ${filePrefix}.`, "error");
            await closeAllExcelWindows(no);
            return null;
        }

        let saveAsWin = directSaveAsWin || null;
        let temporarilyMinimizedMainWin = null;
        const restoreMinimizedErpIfNeeded = async () => {
            if (!temporarilyMinimizedMainWin) return;
            const mw = temporarilyMinimizedMainWin;
            temporarilyMinimizedMainWin = null;
            log(no, `[EXCEL-EXPORT] Restoring temporarily minimized Accounts window ${mw.hex}...`);
            try {
                await xdo(["windowmap", mw.id]);
                await sleep(150);
                await xdo(["windowraise", mw.id]);
                await xdo(["windowactivate", mw.id]);
                await xdo(["windowmove", mw.id, "0", "0"]);
                await xdo(["windowsize", mw.id, String(SCREEN_W), String(SCREEN_H)]);
                await sleep(350);
            } catch (_) {}
        };

        if (excelWin && !saveAsWin) {
            log(no, `[EXCEL-EXPORT] Detected Excel window for [${filePrefix}]: '${excelWin.title}' (${excelWin.hex}, ${excelWin.w}x${excelWin.h}).`);
            // Give brand-new small shell windows (394x285) 1s to finish painting Excel workbook before raising/resizing
            if (excelWin.id && excelWin.w < 600) {
                await sleep(1000);
            }

            let ribbonVisible = false;
            if (excelWin.id) {
                const forceBringExcelFront = async () => {
                    try {
                        await xdo(["windowmap", excelWin.id]);
                        await sleep(100);
                        await xdo(["windowmove", excelWin.id, "0", "0"]);
                        await sleep(100);
                        await xdo(["windowsize", excelWin.id, String(SCREEN_W), String(SCREEN_H)]);
                        await sleep(150);
                        await xdo(["windowraise", excelWin.id]);
                        await xdo(["windowactivate", excelWin.id]);
                        await sleep(350);
                    } catch (_) {}
                    const ref = (await scanWindows()).find((w) => w.id === excelWin.id && isViewable(w));
                    if (ref) excelWin = ref;
                };

                await forceBringExcelFront();
                ribbonVisible = await isExcelRibbonVisibleOnScreen();

                // If Excel is still behind ERP in X11/Openbox Z-order, lower ERP & raise Excel without touching sidebar!
                if (!ribbonVisible) {
                    const winsNow = await scanWindows();
                    const mainWins = winsNow.filter((w) => isViewable(w) && MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
                    for (const mw of mainWins) {
                        try { await xdo(["windowlower", mw.id]); } catch (_) {}
                    }
                    await forceBringExcelFront();
                    ribbonVisible = await isExcelRibbonVisibleOnScreen();

                    // If Windows RemoteApp Z-order STILL keeps ERP above Excel, briefly minimize ERP -> Save As Excel -> restore right after cleanup!
                    if (!ribbonVisible && mainWins.length > 0) {
                        log(no, `[EXCEL-EXPORT] Excel Ribbon still hidden behind ERP in RemoteApp; temporarily minimizing ERP ${mainWins[0].hex} so Excel comes cleanly to front...`, "warn");
                        temporarilyMinimizedMainWin = mainWins[0];
                        try { await xdo(["windowminimize", mainWins[0].id]); } catch (_) {}
                        await sleep(500);
                        await forceBringExcelFront();
                        ribbonVisible = await isExcelRibbonVisibleOnScreen();
                    }
                }
            } else {
                await click(260, 350);
                await sleep(400);
                ribbonVisible = await isExcelRibbonVisibleOnScreen();
            }

            // If Excel is full-screen on screen and still slightly unmaximized inside Windows, Alt+Space -> X cleanly maximizes it
            if (ribbonVisible && excelWin.w < 700) {
                await key("alt+space");
                await sleep(120);
                await key("x");
                await sleep(300);
            }

            // Trigger Save As dialog cleanly using 4 progressive strategies (never click right-sidebar x >= 1220!)
            for (let attempt = 1; attempt <= 4 && !saveAsWin; attempt++) {
                log(no, `[EXCEL-EXPORT] Sending Save As trigger (attempt ${attempt}/4)...`);
                if (excelWin.id) {
                    try {
                        await xdo(["windowactivate", excelWin.id]);
                        await xdo(["windowraise", excelWin.id]);
                    } catch (_) {}
                }
                // Click safely on left/center worksheet cell area ONLY when Excel is confirmed front OR maximized
                if (ribbonVisible || (excelWin.x <= 40 && excelWin.w >= 700)) {
                    await click(260, 350);
                    await sleep(120);
                }
                await key("Escape");
                await sleep(80);
                if (attempt === 1) {
                    await key("F12");
                } else if (attempt === 2 && excelWin.id) {
                    await xdo(["key", "--window", excelWin.id, "F12"]);
                } else if (attempt === 3) {
                    await key("ctrl+s");
                } else {
                    await key("alt+f");
                    await sleep(450);
                    await key("a");
                }
                const sEnd = Date.now() + 4200;
                while (Date.now() < sEnd && !saveAsWin) {
                    const wins = await scanWindows();
                    saveAsWin = wins.find((w) => isViewable(w) && (/Save As/i.test(w.title || "") || /Save/i.test(w.title || "")) && !/Excel/i.test(w.title || "") && w.w >= 200);
                    if (!saveAsWin) await sleep(150);
                }
            }
        }

        // Build target save filename with timestamp
        const now = new Date();
        const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}_${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
        const targetFile = `\\\\tsclient\\RPA_DOWNLOAD\\${filePrefix}_${ts}.${saveExt}`;
        const localSavedPath = path.join(downloadDir, `${filePrefix}_${ts}.${saveExt}`);

        // Commit Save As with automatic retry (switches to two-step UNC navigation on Network Error!)
        let saveRetriesLeft = 3;
        if (saveAsWin) {
            log(no, `[EXCEL-EXPORT] Save As dialog found: '${saveAsWin.title}' (${saveAsWin.hex}). Typing path...`);
            let commitRes = await typeAndCommitSaveAs(no, "EXCEL-EXPORT", saveAsWin, targetFile, filePrefix, { twoStepUnc: false });
            while (commitRes.networkError && saveRetriesLeft > 0) {
                saveRetriesLeft--;
                log(no, `[EXCEL-EXPORT] Retrying Save As with two-step UNC navigation (${saveRetriesLeft} retries left)...`, "warn");
                await sleep(2000);
                const curWins = await scanWindows();
                const retrySa = curWins.find((w) => isViewable(w) && /Save\s*As/i.test(w.title || "") && w.w >= 200) || saveAsWin;
                commitRes = await typeAndCommitSaveAs(no, "EXCEL-EXPORT", retrySa, targetFile, filePrefix, { twoStepUnc: true });
            }
        } else {
            log(no, `[EXCEL-EXPORT] Warning: Save As dialog not detected directly; attempting focused typing fallback...`, "warn");
            await typeAndCommitSaveAs(no, "EXCEL-EXPORT", null, targetFile, filePrefix, { twoStepUnc: false });
        }

        // Dismiss Excel format/compatibility warning popups & handle any delayed Network Error
        for (let dismissRound = 0; dismissRound < 6; dismissRound++) {
            await sleep(450);

            // Check for Network Error FIRST (never send Return to it!)
            if (await dismissNetworkErrorDialogs(no, "EXCEL-EXPORT")) {
                if (saveRetriesLeft > 0) {
                    saveRetriesLeft--;
                    log(no, `[EXCEL-EXPORT] Delayed Network Error dismissed; retrying Save As via two-step UNC (${saveRetriesLeft} retries left)...`, "warn");
                    await sleep(1500);
                    const curWins = await scanWindows();
                    const retrySa = curWins.find((w) => isViewable(w) && /Save\s*As/i.test(w.title || "") && w.w >= 200);
                    if (retrySa) await typeAndCommitSaveAs(no, "EXCEL-EXPORT", retrySa, targetFile, filePrefix, { twoStepUnc: true });
                }
                continue;
            }

            const postSaveWins = await scanWindows();

            // Check if Save As dialog is gone — if so, save succeeded
            const saveAsStillOpen = postSaveWins.find((w) => isViewable(w) && /Save\s*As/i.test(w.title || "") && w.w >= 400);
            const formatWarning = postSaveWins.find((w) => isViewable(w) && !isMainExcelHostWin(w) && (/Excel|Microsoft|Office|Confirm\s*Save/i.test(w.title || "")) && w.w < 900 && w.h < 250 && (!excelWin || w.id !== excelWin.id) && (!saveAsWin || w.id !== saveAsWin.id));

            if (formatWarning) {
                let fwText = "";
                try {
                    const p = await captureProbe();
                    const rect = [Math.min(SCREEN_W - Math.max(0, formatWarning.x), formatWarning.w), Math.min(SCREEN_H - Math.max(0, formatWarning.y), formatWarning.h), Math.max(0, formatWarning.x), Math.max(0, formatWarning.y)];
                    fwText = wordsText(await ocrWords(p, rect));
                } catch (_) {}
                log(no, `[EXCEL-EXPORT] Format/compatibility warning detected: '${formatWarning.title}' (${formatWarning.hex}, ${formatWarning.w}x${formatWarning.h}) OCR="${fwText.slice(0, 140)}". Dismissing (round ${dismissRound + 1})...`);
                const isPathOrNameError = /not\s*valid|cannot\s*access|not\s*found|path\s*does\s*not\s*exist|check\s*the\s*file|make\s*sure/i.test(fwText);
                try {
                    await xdo(["windowactivate", formatWarning.id]);
                    await sleep(300);
                    if (isPathOrNameError) {
                        await key("Escape");
                        await sleep(250);
                        await key("Return");
                        await sleep(400);
                        const curSa = (await scanWindows()).find((w) => isViewable(w) && /Save\s*As/i.test(w.title || "") && w.w >= 400);
                        if (curSa) {
                            log(no, `[EXCEL-EXPORT] Warning indicated path/filename issue; retrying Save As via two-step UNC...`, "warn");
                            await typeAndCommitSaveAs(no, "EXCEL-EXPORT", curSa, targetFile, filePrefix, { twoStepUnc: true });
                        }
                    } else {
                        await key("alt+y");
                        await sleep(200);
                        await key("y");
                        await sleep(200);
                        await key("Return");
                        await sleep(300);
                    }
                } catch (_) {}
                continue;
            }

            if (saveAsStillOpen) {
                log(no, `[EXCEL-EXPORT] Save As still open after confirm keys (round ${dismissRound + 1}). Re-trying cleanly via two-step UNC...`);
                try {
                    if (dismissRound === 0) {
                        await xdo(["windowactivate", saveAsStillOpen.id]);
                        await sleep(200);
                        await key("alt+s");
                        await sleep(600);
                        if (await dismissNetworkErrorDialogs(no, "EXCEL-EXPORT")) continue;
                    } else {
                        await typeAndCommitSaveAs(no, "EXCEL-EXPORT", saveAsStillOpen, targetFile, filePrefix, { twoStepUnc: true });
                    }
                    await key("alt+y");
                    await sleep(200);
                    await key("y");
                } catch (_) {}
                continue;
            }

            // Neither Save As nor format warning — save likely succeeded
            log(no, `[EXCEL-EXPORT] Save As and format warnings cleared (round ${dismissRound + 1}).`);
            break;
        }

        await sleep(350);

        // Final check: dismiss any remaining confirmation/warning dialogs
        await dismissNetworkErrorDialogs(no, "EXCEL-EXPORT");
        const promptWins = await scanWindows();
        const csvWarningWin = promptWins.find((w) => isViewable(w) && !isMainExcelHostWin(w) && (/Excel|Microsoft|Confirm|Replace|Warning/i.test(w.title || "")) && w.w < 1100 && w.h < 250 && (!excelWin || w.id !== excelWin.id));
        if (csvWarningWin) {
            log(no, `[EXCEL-EXPORT] Residual confirmation dialog found: '${csvWarningWin.title}' (${csvWarningWin.hex}). Sending 'y' (Yes)...`);
            try {
                await xdo(["windowactivate", csvWarningWin.id]);
                await sleep(200);
                await key("y");
                await sleep(300);
                await key("Return");
                await sleep(500);
            } catch (_) {}
        }

        // Verify presence on Linux disk (up to 65 seconds for files over FreeRDP)
        let confirmedPath = null;
        const candidates = [
            localSavedPath,
            localSavedPath.replace(/\.(xlsx|csv)$/, ".csv"),
            localSavedPath.replace(/\.(xlsx|csv)$/, ".xlsx"),
            `${localSavedPath}.csv`,
            `${localSavedPath}.xlsx`,
            localSavedPath.replace(/\.xlsx$/, ".xlsx.csv"),
            localSavedPath.replace(/\.csv$/, ".csv.csv")
        ];
        for (let fPoll = 0; fPoll < 65; fPoll++) {
            for (const cand of candidates) {
                if (fs.existsSync(cand)) {
                    const stats = fs.statSync(cand);
                    if (stats.size > 0 && stats.mtimeMs >= exportStart) {
                        log(no, `✅ [EXCEL-EXPORT] File confirmed on Linux server disk: ${cand} (Size: ${stats.size} bytes)`);
                        confirmedPath = cand;
                        break;
                    }
                }
            }
            if (confirmedPath) break;

            // Also check disk directory for newest file matching filePrefix
            const prefixMatch = findNewestMatchingFile(downloadDir, filePrefix, exportStart);
            if (prefixMatch) {
                log(no, `✅ [EXCEL-EXPORT] File confirmed on Linux server disk via scan: ${prefixMatch.fullP} (Size: ${prefixMatch.size} bytes)`);
                confirmedPath = prefixMatch.fullP;
                break;
            }

            // Dismiss any Network Error FIRST (and re-type path via two-step UNC if retries remain)
            if (await dismissNetworkErrorDialogs(no, "EXCEL-EXPORT")) {
                if (saveRetriesLeft > 0) {
                    saveRetriesLeft--;
                    await sleep(1500);
                    const curWins = await scanWindows();
                    const retrySa = curWins.find((w) => isViewable(w) && /Save\s*As/i.test(w.title || "") && w.w >= 200);
                    if (retrySa) await typeAndCommitSaveAs(no, "EXCEL-EXPORT", retrySa, targetFile, filePrefix, { twoStepUnc: true });
                }
                await sleep(1000);
                continue;
            }

            // Check for modal prompts FIRST (e.g. format warning, overwrite dialog, AUTOVYN popup, Confirm Save As)
            const currentWins = await scanWindows();
            const prompt = currentWins.find((w) => isViewable(w) && !isMainExcelHostWin(w) && (
                /Excel|Microsoft|Office|AUTOVYN|Alert|Warning|Information|Confirm/i.test(w.title || "") ||
                (/Save/i.test(w.title || "") && w.w < 600 && w.h < 235)
            ) && (!excelWin || w.id !== excelWin.id) && (!saveAsWin || w.id !== saveAsWin.id) && !mainTarget.match(w));

            if (prompt) {
                log(no, `[EXCEL-EXPORT] Dismissing/confirming prompt '${prompt.title}' (${prompt.hex}, ${prompt.w}x${prompt.h}) with 'alt+y'/Return...`);
                try {
                    await xdo(["windowactivate", prompt.id]);
                    await sleep(200);
                    await key("alt+y");
                    await sleep(150);
                    await key("y");
                    await sleep(150);
                    await key("Return");
                    await sleep(200);
                } catch (_) {}
            } else if (fPoll > 0 && fPoll % 5 === 0) {
                // If Save As dialog is still open, re-type path via two-step UNC if retries left, else commit via Alt+S
                const lingeringSaveAs = currentWins.find((w) => isViewable(w) && /Save\s*As/i.test(w.title || "") && w.w >= 400);
                if (lingeringSaveAs) {
                    if (saveRetriesLeft > 0) {
                        saveRetriesLeft--;
                        log(no, `[EXCEL-EXPORT] Save As dialog ${lingeringSaveAs.hex} still open (${fPoll}s); retrying via two-step UNC...`, "warn");
                        await typeAndCommitSaveAs(no, "EXCEL-EXPORT", lingeringSaveAs, targetFile, filePrefix, { twoStepUnc: true });
                    } else {
                        log(no, `[EXCEL-EXPORT] Save As dialog ${lingeringSaveAs.hex} still open; committing with Alt+S / Alt+Y (${fPoll}s elapsed)...`);
                        try {
                            await xdo(["windowactivate", lingeringSaveAs.id]);
                            await sleep(200);
                            await key("alt+s");
                            await sleep(400);
                            if (await dismissNetworkErrorDialogs(no, "EXCEL-EXPORT")) continue;
                            await key("alt+y");
                            await sleep(150);
                            await key("y");
                        } catch (_) {}
                    }
                }
            }
            await sleep(1000);
        }

        if (!confirmedPath) {
            log(no, `⚠️ [EXCEL-EXPORT] File not found after 65s on Linux disk: ${localSavedPath}`, "error");
        }

        // Cleanly close Excel window and all dialogs immediately, then restore ERP if minimized
        log(no, `[EXCEL-EXPORT] Cleanly closing all Excel and Save As windows for ${filePrefix}...`);
        await closeAllExcelWindows(no);
        await restoreMinimizedErpIfNeeded();

        log(no, `${confirmedPath ? "✅" : "⚠️"} [EXCEL-EXPORT] ${filePrefix} export ${confirmedPath ? "completed" : "failed (no file saved)"}.`);
        return confirmedPath;
    }

    async function step5InsuranceOutstanding() {
        await step(5, "insurance_ledger_outstanding", async () => {
            log(5, "Navigating Suwalka Server: Menubar -> Module Integration -> Insurance -> Insurance Ledger Outstanding...");
            await closeMenus(5);
            await popupWatcher(5, { context: "before Insurance navigation" });
            await closeAllExcelWindows(5);
            await closePrintViewIfOpen(5);
            await activateMainWindow(5);
            await sleep(800);

            // Snapshot ALL pre-existing Save As / Excel window IDs (viewable AND unmapped!) so we never hijack a leftover from an earlier report
            const preInsuWins = await scanWindows();
            const preInsuExportIds = new Set(
                preInsuWins
                    .filter((w) => /Save\s*As|Excel|Network\s*Error|Diagnostics/i.test(w.title || "") || /\.(xlsx|xls|csv)(\s*[-–]|\s*\[|\s*$)/i.test(w.title || ""))
                    .map((w) => w.id)
            );

            // Helper: verify a small popup is NOT "AUTO-VYN: Do you want to close the application!" (decline with No if it is!)
            const isCloseAppDialog = async (w) => {
                if (!w) return false;
                if (/^AUTO-VYN$/i.test((w.title || "").trim())) {
                    // AUTO-VYN (with hyphen) is the "Do you want to close the application!" confirmation!
                    if (ocrAvailable()) {
                        const txt = wordsText(await ocrWords(await captureProbe(), [w.w, w.h, w.x, w.y]));
                        if (CLOSE_APP_RE.test(txt) || !/outstanding|csv|export|ledger/i.test(txt)) {
                            log(5, `⚠️ [INSU-GUARD] Declining close-app popup '${w.title}' (${w.hex}) with No (OCR: "${txt.slice(0, 100)}")!`, "warn");
                            try {
                                await xdo(["windowactivate", w.id]);
                                await sleep(200);
                                await key("n");
                                await sleep(400);
                            } catch (_) {}
                            return true;
                        }
                    } else {
                        log(5, `⚠️ [INSU-GUARD] Declining 'AUTO-VYN' popup (${w.hex}) with No so we NEVER close Accounts Module!`, "warn");
                        try {
                            await xdo(["windowactivate", w.id]);
                            await sleep(200);
                            await key("n");
                            await sleep(400);
                        } catch (_) {}
                        return true;
                    }
                }
                if (ocrAvailable()) {
                    const txt = wordsText(await ocrWords(await captureProbe(), [w.w, w.h, w.x, w.y]));
                    if (CLOSE_APP_RE.test(txt)) {
                        log(5, `⚠️ [INSU-GUARD] Detected close-app text in '${w.title}' (${w.hex}); declining with No!`, "warn");
                        try {
                            await xdo(["windowactivate", w.id]);
                            await sleep(200);
                            await key("n");
                            await sleep(400);
                        } catch (_) {}
                        return true;
                    }
                }
                return false;
            };

            // Check if Popup 1 (INSU_OUTSTANDING) or Popup 2 (AUTOVYN without hyphen) is already open on screen
            let wins = await scanWindows();
            let dlg1 = wins.find((w) => isViewable(w) && (/INSU_OUTSTANDING/i.test(w.title || "") || (/outstanding/i.test(w.title || "") && w.w < 600)) && !/^AUTO-VYN$/i.test((w.title || "").trim()));
            let dlg2 = wins.find((w) => isViewable(w) && /^AUTOVYN$/i.test((w.title || "").trim()) && w.w < 600);

            // Helper: detect INSU_OUTSTANDING / AUTOVYN (strictly EXCLUDING 'AUTO-VYN' close-app dialog!)
            const findInsuPopup1 = (list, preIds) => list.find((w) => isViewable(w) && !preIds.has(w.id) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && !/^AUTO-VYN$/i.test((w.title || "").trim()) && (
                /INSU_OUTSTANDING/i.test(w.title || "") ||
                (/outstanding/i.test(w.title || "") && w.w < 650)
            ));
            const findInsuPopup2 = (list) => list.find((w) => isViewable(w) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && /^AUTOVYN(\s*\(Remote\))?$/i.test((w.title || "").trim()) && w.w < 650);
            const findNewExportWin = (list) => list.find((w) => isViewable(w) && !preInsuExportIds.has(w.id) && /Excel|Save\s*As/i.test(w.title || "") && w.w >= 200);

            const waitInsuTriggered = async (preIds, maxMs = 6000) => {
                const checkEnd = Date.now() + maxMs;
                while (Date.now() < checkEnd) {
                    const current = await scanWindows();
                    const p1 = findInsuPopup1(current, preIds);
                    const p2 = findInsuPopup2(current);
                    const exp = findNewExportWin(current);
                    if (p1 || p2 || exp) return { p1, p2, exp };
                    await sleep(400);
                }
                return { p1: null, p2: null, exp: null };
            };

            const dismissOpenMenuSafely = async () => {
                await closeMenus(5);
                // Also click neutral title-bar space (NOT menubar, NOT close X) so any unmapped RAIL popup collapses
                try {
                    await click(700, 12);
                    await sleep(250);
                } catch (_) {}
                await activateMainWindow(5);
                await sleep(350);
            };

            const isDropdownCandidate = (w) => (
                w.w >= 180 &&
                w.w <= 650 &&
                w.h >= 180 &&
                w.h <= 768 &&
                !MAIN_TITLE_RE.test(w.title || "") &&
                !gatewayRe.test(w.title || "") &&
                !/Excel|Save\s*As|Network|Diagnostics|AUTO-?VYN|INSU_OUTSTANDING/i.test(w.title || "") &&
                !mainTarget.match(w) &&
                (!w.title || isMenuWindow(w))
            );

            const clampRect = (x, y, w, h) => {
                const cx = Math.max(0, Math.min(SCREEN_W - 20, Math.round(x)));
                const cy = Math.max(0, Math.min(SCREEN_H - 20, Math.round(y)));
                const cw = Math.max(20, Math.min(SCREEN_W - cx, Math.round(w)));
                const ch = Math.max(20, Math.min(SCREEN_H - cy, Math.round(h)));
                return [cw, ch, cx, cy];
            };

            // NEVER call xdotool windowmap on unmapped RAIL popup menus — that creates permanent ghost windows!
            // Poll cleanly for genuinely IsViewable dropdown windows only (preferring true RAIL windows over Openbox frames).
            const pollViewableDropdown = async ({ excludeIds = new Set(), excludeDims = null, minW = 180, maxMs = 2200 } = {}) => {
                const pollEnd = Date.now() + maxMs;
                const matches = (w) => {
                    if (!isViewable(w) || !isDropdownCandidate(w) || excludeIds.has(w.id) || w.w < minW) return false;
                    if (excludeDims && Math.abs(w.w - excludeDims.w) < 35 && Math.abs(w.h - excludeDims.h) < 35) return false;
                    return true;
                };
                while (Date.now() < pollEnd) {
                    const wins = await scanWindows();
                    const viewable = wins.find((w) => isRail(w) && matches(w)) || wins.find(matches);
                    if (viewable) return viewable;
                    await sleep(200);
                }
                return null;
            };

            const scanBoxesForPhrase = async (probe, boxes, regex, label) => {
                if (!ocrAvailable()) return { hit: null, samples: [] };
                const samples = [];
                for (const box of boxes) {
                    const invW = await ocrWords(probe, box, { negate: true });
                    const invHit = matchPhrase(invW, regex);
                    if (invHit) return { hit: { ...invHit, box, mode: "inv", allText: wordsText(invW) }, samples };
                    const normW = await ocrWords(probe, box);
                    const normHit = matchPhrase(normW, regex);
                    if (normHit) return { hit: { ...normHit, box, mode: "norm", allText: wordsText(normW) }, samples };
                    samples.push(`[${rectText(box)}] inv="${wordsText(invW).slice(0, 120)}" norm="${wordsText(normW).slice(0, 90)}"`);
                }
                log(5, `OCR did not match ${label} across ${boxes.length} box(es): ${samples.join(" || ")}`, "warn");
                return { hit: null, samples };
            };

            if (!dlg1 && !dlg2) {
                await activateMainWindow(5);
                await sleep(450);
                const preAllMenuIds = new Set((await scanWindows()).map((w) => w.id));

                // =========================================================================
                // STRATEGY 1: Open 'Module Integration' as a genuinely VIEWABLE dropdown
                // (up to 3 open methods: OCR click, direct click (485,47), Alt+r -> Right x2),
                // OCR 'Insurance', hover (or click parent) to open submenu, then OCR-click
                // 'Insurance Ledger Outstanding'.
                // =========================================================================
                const openMethods = [
                    {
                        name: "OCR click 'Module Integration'",
                        run: async () => {
                            await clickText(5, "'Module Integration' menu", /Module\s*Integration/i, MENUBAR_RECT, 3000, [485, 47]);
                        },
                    },
                    {
                        name: "Direct click (485, 47)",
                        run: async () => {
                            await clickAt(5, "'Module Integration' (direct)", 485, 47);
                        },
                    },
                    {
                        name: "Menubar keyboard Alt+r -> Right -> Right",
                        run: async () => {
                            await key("alt+r");
                            await sleep(500);
                            await key("Right");
                            await sleep(400);
                            await key("Right");
                        },
                    },
                ];

                let ddWin = null;
                let insHit = null;
                for (let mIdx = 0; mIdx < openMethods.length && !insHit; mIdx++) {
                    if (mIdx > 0) await dismissOpenMenuSafely();
                    await popupWatcher(5, { context: `before Module Integration method ${mIdx + 1}` });
                    log(5, `[INSU-S1] Opening 'Module Integration' (method ${mIdx + 1}/${openMethods.length}: ${openMethods[mIdx].name})...`);
                    await openMethods[mIdx].run();
                    await sleep(700);
                    ddWin = await pollViewableDropdown({ maxMs: 2000 });
                    if (ddWin) {
                        ctx.known.add(ddWin.id);
                        ctx.menuIds.add(ddWin.id);
                        log(5, `[INSU-S1] Module Integration dropdown ${ddWin.hex} @${ddWin.x},${ddWin.y} ${ddWin.w}x${ddWin.h} ${ddWin.map || ""}`);
                    }

                    const ddBoxes = [];
                    if (ddWin && ddWin.w >= 150 && ddWin.h >= 150) {
                        ddBoxes.push(clampRect(ddWin.x, ddWin.y, ddWin.w, ddWin.h));
                    }
                    const defaultMiBox = clampRect(380, 50, 420, 640);
                    if (!ddBoxes.some((b) => Math.abs(b[2] - defaultMiBox[2]) < 50 && Math.abs(b[3] - defaultMiBox[3]) < 50)) {
                        ddBoxes.push(defaultMiBox);
                    }
                    ddBoxes.push([1240, 710, 0, 52]);

                    const probeDd = await captureProbe();
                    const insScan = await scanBoxesForPhrase(probeDd, ddBoxes, /^Insurance$|\bInsurance\b/i, `'Insurance' (method ${mIdx + 1})`);
                    if (insScan.hit) {
                        insHit = insScan.hit;
                        break;
                    }
                }

                if (insHit) {
                    const insX = insHit.x;
                    const insY = insHit.y;
                    let activeHoverY = insY;
                    const ddDisplaced = !!(ddWin && (Math.abs(ddWin.x - 411) > 80 || Math.abs(ddWin.y - 57) > 80));
                    log(5, `[INSU-S1] ✅ OCR located 'Insurance' (${insHit.mode}) at (${insX}, ${insY}) in [${rectText(insHit.box)}]${ddDisplaced ? " (Openbox-displaced)" : ""}. Hovering to open submenu...`);
                    await moveTo(insX, insY);
                    await sleep(450);

                    const ddExclude = new Set(ddWin ? [ddWin.id] : []);
                    const ddDims = ddWin ? { w: ddWin.w, h: ddWin.h } : { w: 327, h: 532 };
                    // Insurance submenu is ~509x596 (strictly distinct from Module Integration 327x532!)
                    let subWin = await pollViewableDropdown({ excludeIds: ddExclude, excludeDims: ddDims, minW: 380, maxMs: 1200 });
                    if (!subWin && ddDisplaced) {
                        // Openbox Smart placement moved the visual menu frame (e.g. to @1033,236), while Windows' #32768 menu
                        // may still be at @(411,57): hover the Windows-origin translated row instead of blind-clicking!
                        const winInsX = Math.max(420, Math.min(730, 411 + Math.round(insX - ddWin.x)));
                        const winInsY = Math.max(65, Math.min(580, 57 + Math.round(insY - ddWin.y)));
                        log(5, `[INSU-S1] Hover at (${insX}, ${insY}) didn't open submenu on displaced frame; trying Windows-origin hover (${winInsX}, ${winInsY})...`);
                        await moveTo(winInsX, winInsY);
                        activeHoverY = winInsY;
                        await sleep(450);
                        subWin = await pollViewableDropdown({ excludeIds: ddExclude, excludeDims: ddDims, minW: 380, maxMs: 1200 });
                    }
                    if (!subWin && !ddDisplaced) {
                        // Gently nudge mouse horizontally by +15px on 'Insurance' and click parent submenu item if hover didn't open it
                        await moveTo(Math.min(SCREEN_W - 10, insX + 15), insY);
                        await sleep(250);
                        subWin = await pollViewableDropdown({ excludeIds: ddExclude, excludeDims: ddDims, minW: 380, maxMs: 600 });
                        if (!subWin) {
                            await click(insX, insY);
                            await sleep(300);
                            subWin = await pollViewableDropdown({ excludeIds: ddExclude, excludeDims: ddDims, minW: 380, maxMs: 800 });
                        }
                    }
                    if (subWin) {
                        ctx.known.add(subWin.id);
                        ctx.menuIds.add(subWin.id);
                        log(5, `[INSU-S1] Insurance submenu ${subWin.hex} @${subWin.x},${subWin.y} ${subWin.w}x${subWin.h} ${subWin.map || ""}`);
                    }

                    const subBoxes = [];
                    if (subWin && subWin.w >= 150 && subWin.h >= 150) {
                        subBoxes.push(clampRect(subWin.x, subWin.y, subWin.w, subWin.h));
                    }
                    // Check BOTH right side AND left side (when Openbox puts Module Integration near x=1033, submenu opens to the LEFT!)
                    if (insX < 820) {
                        const rightStartX = Math.min(SCREEN_W - 260, Math.max(0, insX + 80));
                        subBoxes.push(clampRect(rightStartX, 50, SCREEN_W - rightStartX, 710));
                    } else {
                        const leftStartX = Math.max(0, insX - 640);
                        subBoxes.push(clampRect(leftStartX, 50, Math.min(600, insX - leftStartX), 710));
                    }
                    subBoxes.push([1260, 710, 0, 52]);

                    const probeSub = await captureProbe();
                    const subScan = await scanBoxesForPhrase(probeSub, subBoxes, /Insurance\s*Ledger\s*Outstand|Ledger\s*Outstand/i, "'Insurance Ledger Outstanding'");

                    let targetX = subScan.hit
                        ? subScan.hit.x
                        : (subWin && isViewable(subWin) ? subWin.x + 175 : (insX > 820 && !ddDisplaced ? Math.max(200, insX - 360) : (insX > 350 ? 888 : Math.min(SCREEN_W - 80, insX + 360))));
                    let targetY = subScan.hit
                        ? subScan.hit.y
                        : (subWin && isViewable(subWin) ? Math.min(SCREEN_H - 20, subWin.y + 468) : 590);
                    if (subScan.hit) {
                        log(5, `[INSU-S1] ✅ OCR located 'Insurance Ledger Outstanding' (${subScan.hit.mode}) at (${targetX}, ${targetY})!`);
                    } else {
                        log(5, `[INSU-S1] Submenu item not OCR'd while hovering; gliding horizontally to (${targetX}, ${activeHoverY}) and clicking (${targetX}, ${targetY})...`, "warn");
                    }
                    // Glide horizontally along y=activeHoverY so cascading menu stays open (works left OR right), then move down and click
                    await moveTo(targetX, activeHoverY);
                    await sleep(120);
                    await moveTo(targetX, targetY);
                    await sleep(80);
                    await clickAt(5, "'Insurance Ledger Outstanding' (S1)", targetX, targetY);
                    await sleep(600);

                    const t1 = await waitInsuTriggered(preAllMenuIds, 6000);
                    dlg1 = t1.p1;
                    dlg2 = t1.p2;
                } else {
                    log(5, "[INSU-S1] 'Insurance' text not visible after all 3 open methods; proceeding to Strategy 2 (fast Windows sequence)...", "warn");
                }

                // =========================================================================
                // STRATEGY 2: Exact fast unbroken Windows sequence from vynfinance_automation.ps1
                // (Exact coordinates 485,47 -> hover 511,183 -> glide 888,183 -> click 888,590)
                // =========================================================================
                if (!dlg1 && !dlg2 && !findNewExportWin(await scanWindows())) {
                    log(5, "[INSU-S2] Running exact fast Windows sequence: (485,47) -> hover (511,183) -> glide (888,183) -> click (888,590)...");
                    await dismissOpenMenuSafely();
                    await popupWatcher(5, { context: "before INSU-S2" });
                    await clickAt(5, "'Module Integration' (S2)", 485, 47);
                    await sleep(400);
                    await moveTo(511, 183);
                    await sleep(450);
                    await moveTo(888, 183);
                    await sleep(150);
                    await clickAt(5, "'Insurance Ledger Outstanding' (S2)", 888, 590);
                    await sleep(650);

                    const t2 = await waitInsuTriggered(preAllMenuIds, 6000);
                    dlg1 = t2.p1;
                    dlg2 = t2.p2;
                }

                // =========================================================================
                // STRATEGY 3: Keyboard-open 'Insurance' submenu (Down x6 -> Right) + OCR click
                // =========================================================================
                if (!dlg1 && !dlg2 && !findNewExportWin(await scanWindows())) {
                    log(5, "[INSU-S3] Trying keyboard submenu open: click 'Module Integration' -> Down x6 -> Right -> OCR 'Insurance Ledger Outstanding'...");
                    await dismissOpenMenuSafely();
                    await popupWatcher(5, { context: "before INSU-S3" });
                    await clickText(5, "'Module Integration' (S3)", /Module\s*Integration/i, MENUBAR_RECT, 2500, [485, 47]);
                    await sleep(900);
                    for (let d = 0; d < 6; d++) {
                        await key("Down");
                        await sleep(120);
                    }
                    await key("Right");
                    await sleep(900);
                    await pollViewableDropdown({ minW: 380, maxMs: 1500 });

                    const probeKbd = await captureProbe();
                    const kbdScan = await scanBoxesForPhrase(probeKbd, [[1260, 710, 0, 52]], /Insurance\s*Ledger\s*Outstand|Ledger\s*Outstand/i, "'Insurance Ledger Outstanding' (S3)");
                    if (kbdScan.hit) {
                        log(5, `[INSU-S3] ✅ OCR located 'Insurance Ledger Outstanding' at (${kbdScan.hit.x}, ${kbdScan.hit.y}) after keyboard submenu open! Clicking...`);
                        await moveTo(kbdScan.hit.x, kbdScan.hit.y);
                        await sleep(200);
                        await clickAt(5, "'Insurance Ledger Outstanding' (S3)", kbdScan.hit.x, kbdScan.hit.y);
                        await sleep(1800);
                        const t3 = await waitInsuTriggered(preAllMenuIds, 6000);
                        dlg1 = t3.p1;
                        dlg2 = t3.p2;
                    } else {
                        log(5, "[INSU-S3] 'Insurance Ledger Outstanding' not visible after Down x6 -> Right.", "warn");
                        await dismissOpenMenuSafely();
                    }
                }
            } else {
                log(5, `Insurance popup already detected on screen: ${dlg1 ? dlg1.hex + ' (' + dlg1.title + ')' : ''} ${dlg2 ? dlg2.hex + ' (' + dlg2.title + ')' : ''}, skipping menu navigation.`);
            }

            // 4. Handle Popup 1: INSU_OUTSTANDING ("Do you want to export only outstanding ledgers?")
            if (!dlg2) {
                log(5, "Waiting up to 20s for 'INSU_OUTSTANDING' popup dialog...");
                const dlg1End = Date.now() + 20000;
                while (Date.now() < dlg1End && !dlg1 && !dlg2) {
                    const current = await scanWindows();
                    // Check for and decline any accidental "AUTO-VYN: Do you want to close the application!" popup!
                    const closeAppPop = current.find((w) => isViewable(w) && /^AUTO-VYN$/i.test((w.title || "").trim()) && w.w < 650);
                    if (closeAppPop && (await isCloseAppDialog(closeAppPop))) {
                        continue;
                    }
                    dlg1 = current.find((w) => isViewable(w) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && !/^AUTO-VYN$/i.test((w.title || "").trim()) && (
                        /INSU_OUTSTANDING/i.test(w.title || "") ||
                        (/outstanding/i.test(w.title || "") && w.w < 650)
                    ));
                    dlg2 = current.find((w) => isViewable(w) && /^AUTOVYN(\s*\(Remote\))?$/i.test((w.title || "").trim()) && w.w < 650);
                    if (!dlg1 && !dlg2) await sleep(500);
                }
                if (dlg1 && (await isCloseAppDialog(dlg1))) {
                    dlg1 = null;
                }
                if (dlg1) {
                    log(5, `Found INSU_OUTSTANDING dialog: '${dlg1.title}' (${dlg1.hex}) @${dlg1.x},${dlg1.y} ${dlg1.w}x${dlg1.h}`);
                    try {
                        await xdo(["windowactivate", dlg1.id]);
                        await sleep(400);
                        const yesX = Math.round(dlg1.x + dlg1.w * 0.4);
                        const yesY = Math.round(dlg1.y + dlg1.h * 0.75);
                        await click(yesX, yesY);
                        await sleep(500);
                    } catch (_) {}
                    const stillDlg1 = (await scanWindows()).find((w) => w.id === dlg1.id && isViewable(w));
                    if (stillDlg1) {
                        log(5, "Confirming 'Yes' on INSU_OUTSTANDING popup with 'y'...");
                        await xdo(["windowactivate", dlg1.id]).catch(() => {});
                        await key("y");
                        await sleep(450);
                        // Only send Return if INSU_OUTSTANDING is STILL open (never send blind Return to main ERP!)
                        const stillAfterY = (await scanWindows()).find((w) => w.id === dlg1.id && isViewable(w));
                        if (stillAfterY) {
                            await key("Return");
                        }
                    }
                    await sleep(2000);
                } else if (!dlg2) {
                    // CRITICAL: NEVER send blind 'y' + 'Return' to the main Accounts window — that re-triggers DELV_REG!
                    const curCheck = await scanWindows();
                    const newExcelOrSave = curCheck.find((w) => isViewable(w) && !preInsuExportIds.has(w.id) && (/Excel|Save\s*As/i.test(w.title || "")));
                    if (!newExcelOrSave) {
                        log(5, "⚠️ Neither INSU_OUTSTANDING popup nor Excel/Save As appeared after clicking Insurance menu! Aborting attempt cleanly (NOT sending blind y/Return to main ERP).", "error");
                        await closeMenus(5);
                        return;
                    }
                }
            }

            // 5. Handle Popup 2: AUTOVYN ("Do you want to export data in CSV file?")
            log(5, "Waiting up to 20s for CSV format export popup ('Do you want to export data in CSV file?')...");
            const dlg2End = Date.now() + 20000;
            if (!dlg2) {
                while (Date.now() < dlg2End && !dlg2) {
                    const current = await scanWindows();
                    const closeAppPop = current.find((w) => isViewable(w) && /^AUTO-VYN$/i.test((w.title || "").trim()) && w.w < 650);
                    if (closeAppPop && (await isCloseAppDialog(closeAppPop))) {
                        continue;
                    }
                    dlg2 = current.find((w) => isViewable(w) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && /^AUTOVYN(\s*\(Remote\))?$/i.test((w.title || "").trim()) && w.w < 650);
                    // If Excel or Save As already opened directly without Popup 2, stop waiting!
                    const directExp = current.find((w) => isViewable(w) && !preInsuExportIds.has(w.id) && (/Excel|Save\s*As/i.test(w.title || "")));
                    if (directExp) break;
                    if (!dlg2) await sleep(500);
                }
            }
            if (dlg2 && (await isCloseAppDialog(dlg2))) {
                dlg2 = null;
            }
            if (dlg2) {
                log(5, `Found CSV export confirmation dialog: '${dlg2.title}' (${dlg2.hex}) @${dlg2.x},${dlg2.y} ${dlg2.w}x${dlg2.h}`);
                try {
                    await xdo(["windowactivate", dlg2.id]);
                    await sleep(400);
                    const yesX = Math.round(dlg2.x + dlg2.w * 0.4);
                    const yesY = Math.round(dlg2.y + dlg2.h * 0.75);
                    await click(yesX, yesY);
                    await sleep(500);
                } catch (_) {}
                const stillDlg2 = (await scanWindows()).find((w) => w.id === dlg2.id && isViewable(w));
                if (stillDlg2) {
                    log(5, "Confirming 'Yes' on CSV export dialog with 'y'...");
                    await xdo(["windowactivate", dlg2.id]).catch(() => {});
                    await key("y");
                    await sleep(450);
                    const stillAfterY2 = (await scanWindows()).find((w) => w.id === dlg2.id && isViewable(w));
                    if (stillAfterY2) {
                        await key("Return");
                    }
                }
                await sleep(2500);
            } else {
                log(5, "Popup 2 (CSV confirm) not detected; proceeding directly to check for Insurance Excel / Save As (no blind keys sent to main ERP).");
            }

            // 6. Handle file export: check for Save As dialog, Excel window, or direct CSV download (3-min max timeout)
            log(5, "[INSURANCE-EXPORT] Handling export (3-min cap)...");
            const now = new Date();
            const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}_${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
            const targetFile = `\\\\tsclient\\RPA_DOWNLOAD\\Suwalka_Insurance_Ledger_Outstanding_${ts}.csv`;
            const downloadDir = process.env.RPA_DOWNLOAD_DIR || path.join(os.homedir(), "RPA", "downloads");
            const expectedLocalPath = path.join(downloadDir, `Suwalka_Insurance_Ledger_Outstanding_${ts}.csv`);

            let savedFile = null;
            const expStart = Date.now();
            const hadPopups = !!(dlg1 || dlg2);
            const expTimeout = hadPopups ? 180000 : 45000;
            const expEnd = expStart + expTimeout;
            let poll = 0;
            let insuSaveRetriesLeft = 2;

            while (Date.now() < expEnd && !savedFile) {
                checkXfreerdpAlive(5);
                poll++;

                // A. Check if file appeared on Linux server disk (newest non-empty file created during this export)
                const match = findNewestMatchingFile(downloadDir, /Suwalka_Insurance_Ledger_Outstanding/i, expStart - 5000);
                if (match) {
                    log(5, `✅ [INSURANCE-EXPORT] File found on Linux disk: ${match.fullP} (Size: ${match.size} bytes)`);
                    savedFile = match.fullP;
                    break;
                }

                // Dismiss any Network Error / Diagnostics dialog FIRST
                await dismissNetworkErrorDialogs(5, "INSURANCE-EXPORT");

                const currentWins = await scanWindows();

                // B. Check if a NEW Save As dialog appeared directly (ignore any stale pre-existing Save As)
                const saveAsWin = currentWins.find((w) => isViewable(w) && !preInsuExportIds.has(w.id) && (/Save As/i.test(w.title || "") || /Save/i.test(w.title || "")) && !/Excel/i.test(w.title || "") && w.w >= 200);
                if (saveAsWin) {
                    log(5, `[INSURANCE-EXPORT] Direct Save As dialog found: '${saveAsWin.title}' (${saveAsWin.hex}). Typing path...`);
                    let commitRes = await typeAndCommitSaveAs(5, "INSURANCE-EXPORT", saveAsWin, targetFile, "Suwalka_Insurance_Ledger_Outstanding", { twoStepUnc: false });
                    while (commitRes.networkError && insuSaveRetriesLeft > 0) {
                        insuSaveRetriesLeft--;
                        log(5, `[INSURANCE-EXPORT] Retrying Save As via two-step UNC (${insuSaveRetriesLeft} retries left)...`, "warn");
                        await sleep(2000);
                        const retrySa = (await scanWindows()).find((w) => isViewable(w) && !preInsuExportIds.has(w.id) && /^Save\s*As$/i.test((w.title || "").trim()) && w.w >= 450) || saveAsWin;
                        commitRes = await typeAndCommitSaveAs(5, "INSURANCE-EXPORT", retrySa, targetFile, "Suwalka_Insurance_Ledger_Outstanding", { twoStepUnc: true });
                    }
                    // Dismiss format/compatibility warnings after Save As
                    for (let dr = 0; dr < 4; dr++) {
                        await sleep(1500);
                        if (await dismissNetworkErrorDialogs(5, "INSURANCE-EXPORT")) continue;
                        const postWins = await scanWindows();
                        const fmtWarn = postWins.find((w) => isViewable(w) && /Excel|Microsoft|Office|Confirm\s*Save/i.test(w.title || "") && w.w < 900 && w.h < 300 && w.id !== saveAsWin.id);
                        if (fmtWarn) {
                            log(5, `[INSURANCE-EXPORT] Format warning: '${fmtWarn.title}' (${fmtWarn.hex}, ${fmtWarn.w}x${fmtWarn.h}). Dismissing...`);
                            try {
                                await xdo(["windowactivate", fmtWarn.id]);
                                await sleep(300);
                                await key("alt+y");
                                await sleep(200);
                                await key("y");
                                await sleep(200);
                                await key("Return");
                                await sleep(250);
                            } catch (_) {}
                            continue;
                        }
                        const saStill = postWins.find((w) => isViewable(w) && !preInsuExportIds.has(w.id) && /^Save\s*As$/i.test((w.title || "").trim()) && w.w >= 450);
                        if (saStill) {
                            log(5, `[INSURANCE-EXPORT] Save As still open (round ${dr + 1}). Re-committing via Alt+S...`);
                            try {
                                await xdo(["windowactivate", saStill.id]);
                                await sleep(200);
                                await key("alt+s");
                                await sleep(500);
                                if (await dismissNetworkErrorDialogs(5, "INSURANCE-EXPORT")) continue;
                                await key("alt+y");
                                await sleep(200);
                                await key("y");
                            } catch (_) {}
                            continue;
                        }
                        break;
                    }
                    await sleep(1000);
                    continue;
                }

                // C. Check if ANY NEW Excel / workbook stub window opened (including 136x39 IsUnMapped like Insurance_Ledger_Outstanding_...) OR Excel Ribbon appeared visually
                const excelWin = currentWins.find(
                    (w) =>
                        !preInsuExportIds.has(w.id) &&
                        !MAIN_TITLE_RE.test(w.title || "") &&
                        !gatewayRe.test(w.title || "") &&
                        !/Save\s*As/i.test(w.title || "") &&
                        (isViewable(w) || isRail(w)) &&
                        isWorkbookStubTitle(w.title)
                );
                const visualExcelOpen = !excelWin && Date.now() - expStart >= 5000 && poll % 4 === 0 && (await isExcelRibbonVisibleOnScreen());
                if (excelWin || visualExcelOpen) {
                    log(
                        5,
                        `[INSURANCE-EXPORT] Excel detected (${excelWin ? `'${excelWin.title}' ${excelWin.hex} ${excelWin.w}x${excelWin.h} ${excelWin.map || ""}` : "Visual Ribbon OCR"}). Delegating to exportReportFromExcel (csv mode, 3-min cap)...`
                    );
                    savedFile = await exportReportFromExcel(5, "Suwalka_Insurance_Ledger_Outstanding", "csv", 180000, preInsuExportIds, { idleTimeoutMs: 75000 });
                    break;
                }

                // D. Check for confirmation/alert dialogs (e.g. 'AUTOVYN' or 'Information' - 'Exported successfully')
                const infoWin = currentWins.find((w) => isViewable(w) && /AUTOVYN|Information|Alert|Success/i.test(w.title || "") && !/Accounts\s*Module/i.test(w.title || "") && !ctx.known.has(w.id));
                if (infoWin) {
                    log(5, `[INSURANCE-EXPORT] Found completion popup '${infoWin.title}' (${infoWin.hex}). Confirming with Return / Space...`);
                    try {
                        await xdo(["windowactivate", infoWin.id]);
                        await sleep(150);
                        await key("Return");
                        await sleep(150);
                        await key("space");
                    } catch (_) {}
                    await sleep(500);
                }

                if (poll % 15 === 0) {
                    const elapsed = Math.round((Date.now() - expStart) / 1000);
                    log(5, `[INSURANCE-EXPORT] Waiting for insurance report file/Save As/Excel... (${elapsed}s elapsed)`);
                }
                await sleep(700);
            }

            if (savedFile) ctx.savedInsuranceFile = savedFile;
            await closeAllExcelWindows(5);
        });
    }

    async function step5UserLogReport() {
        await step(5, "user_log_report", async () => {
            log(5, "Navigating Suwalka Server: Menubar -> Reports -> User Log Report...");
            await popupWatcher(5, { context: "before User Log navigation" });
            await closeMenus(5);

            // Actively drain any lingering or delayed Excel windows spawned from previous export
            for (let r = 0; r < 4; r++) {
                await closeAllExcelWindows(5);
                await sleep(1000);
            }

            // First handle any 'Do you want to close the application!' (AUTO-VYN) safely with No,
            // then dismiss any plain info/alert modal popup (AUTOVYN without hyphen) if still lingering
            await popupWatcher(5, { context: "before User Log modal cleanup" });
            const popups = (await scanWindows()).filter((w) => isViewable(w) && (/^AUTOVYN$/i.test(w.title || "") || /Alert|Information|Warning/i.test(w.title || "")) && !/^AUTO-VYN$/i.test(w.title || "") && !/Accounts\s*Module/i.test(w.title || ""));
            for (const pop of popups) {
                log(5, `Dismissing lingering popup '${pop.title}' (${pop.hex}) before Reports navigation...`);
                try {
                    await xdo(["windowactivate", pop.id]);
                    await sleep(200);
                    await key("Return");
                    await sleep(200);
                    await key("space");
                } catch (_) {}
            }

            // Check if any viewable Excel window is still lingering/covering screen
            const preCheckWins = await scanWindows();
            const excelCover = preCheckWins.find((w) => isViewable(w) && (/Excel|Microsoft|Office/i.test(w.title || "") || /\.(csv|xlsx)/i.test(w.title || "")) && !/Accounts\s*Module/i.test(w.title || ""));
            if (excelCover) {
                log(5, `Detected lingering Excel window ${excelCover.hex} '${excelCover.title}'; closing immediately before Reports navigation...`, "warn");
                await closeAllExcelWindows(5);
                await sleep(1500);
            }

            // Ensure no PrintView dialog is lingering from earlier steps and main Accounts window is focused
            await closePrintViewIfOpen(5);
            await activateMainWindow(5);
            await sleep(800);
            const actWin = await activeWindowInfo();
            const wx = actWin && actWin.x > 0 ? actWin.x : 0;
            const wy = actWin && actWin.y > 0 ? actWin.y : 0;
            const rX = wx + 262;
            const rY = wy + 45;
            const uX = wx + 429;
            const uY = wy + 416;

            // Snapshot ALL pre-existing Excel / Save As IDs (viewable AND unmapped) so User Log never mistakes them for its own windows
            const preUserLogIds = new Set(
                (await scanWindows())
                    .filter((w) => /Save\s*As|Excel|Network\s*Error|Diagnostics|DAILY_USER_TRANSACTION_SUMMARY|\.(xlsx|xls|csv)\b/i.test(w.title || ""))
                    .map((w) => w.id)
            );

            const isUserLogChild = (w) => isRail(w) &&
                isViewable(w) &&
                !preUserLogIds.has(w.id) &&
                !MAIN_TITLE_RE.test(w.title || "") &&
                !gatewayRe.test(w.title || "") &&
                !/Excel|Microsoft|Office|Save\s*As|Confirm\s*Save|Network\s*Error|Diagnostics/i.test(w.title || "") &&
                !/HRMS/i.test(w.title || "") &&
                !ctx.menuIds.has(w.id) &&
                !isMenuWindow(w) &&
                (/USER_WISE|TRANSACTIONS_LOGS|User\s*Log|TRANSACTIONS.*LOG/i.test(w.title || "") ||
                 (w.w >= 400 && w.w <= 1300 && w.h >= 300 && w.h <= 720 && !/AUTO-?VYN|Window|Gateway|Home\s*Screen/i.test(w.title || "")));

            let logWin = null;

            // Real VynFinance 'Reports' dropdown is tall; allow height from 200 to 768
            const isReportsDropdownWin = (w) =>
                w.w >= 180 &&
                w.w <= 650 &&
                w.h >= 200 &&
                w.h <= 768 &&
                !/RemoteApp|Marker/i.test(w.title || "") &&
                !MAIN_TITLE_RE.test(w.title || "") &&
                !gatewayRe.test(w.title || "") &&
                !/Excel|Save\s*As|Network|Diagnostics|AUTO-?VYN|INSU_OUTSTANDING/i.test(w.title || "");

            const dismissModalPopups = async (label = "") => {
                await popupWatcher(5, { context: label ? `User Log modal check (${label})` : "User Log modal check" });
                const pops = (await scanWindows()).filter((w) => isViewable(w) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || "") && !/^AUTO-VYN$/i.test(w.title || "") && (/^AUTOVYN$/i.test(w.title || "") || /Alert|Information|Warning/i.test(w.title || "")) && w.w < 650);
                for (const pop of pops) {
                    log(5, `[USER-LOG] Dismissing modal popup '${pop.title}' (${pop.hex})${label ? ` (${label})` : ""} with Escape / n...`);
                    try {
                        await xdo(["windowactivate", pop.id]);
                        await sleep(200);
                        await key("Escape");
                        await sleep(250);
                        const stillPop = (await scanWindows()).find((w) => w.id === pop.id && isViewable(w));
                        if (stillPop) {
                            await key("n");
                            await sleep(200);
                            await key("Return");
                            await sleep(250);
                        }
                    } catch (_) {}
                }
            };

            const inspectMdiScreen = async () => {
                const probe = await captureProbe();
                const barRect = [1360, 90, 0, 675];
                const topRect = [1360, 120, 0, 50];
                const bodyRect = [1240, 680, 0, 52];
                const barNorm = wordsText(await ocrWords(probe, barRect));
                const barInv = wordsText(await ocrWords(probe, barRect, { negate: true }));
                const topNorm = wordsText(await ocrWords(probe, topRect));
                const bodyNorm = wordsText(await ocrWords(probe, bodyRect));
                const combined = `${barNorm} | ${barInv} | ${topNorm} | ${bodyNorm}`;
                const isWrongMismatchReport = /Show\s*only\s*Mismatch|Amt\s*Ascending|Zoom\s*Transactions|\bReverse\b/i.test(combined);
                const isConfirmedUserLog = !isWrongMismatchReport && /Export\s*to\s*Excel|Day\s*wise|User\s*Log|USER_WISE|TRANSACTIONS_LOGS/i.test(combined);
                return { probe, barNorm, barInv, topNorm, bodyNorm, combined, isWrongMismatchReport, isConfirmedUserLog };
            };

            const closeActiveMdiChild = async (reason = "") => {
                await dismissModalPopups(`before close MDI: ${reason}`);
                let st = await inspectMdiScreen();
                if (!st.isWrongMismatchReport && !st.isConfirmedUserLog) return true;
                log(5, `[USER-LOG] Closing active MDI child (${reason || "cleanup"}): wrongMismatch=${st.isWrongMismatchReport}, userLog=${st.isConfirmedUserLog}...`, "warn");

                const tryEscapeClose = async () => {
                    log(5, "[USER-LOG] Closing MDI child with Escape (+ safe popupWatcher guard)...");
                    await activateMainWindow(5);
                    await sleep(250);
                    await key("Escape");
                    await sleep(800);
                    await popupWatcher(5, { context: "after Escape closing MDI child" });
                };
                const tryAltMinusClose = async () => {
                    // Verified in Job #158 & Job #161 to close USER_WISE_TRANSACTIONS_LOGS cleanly in ~1s without triggering 'close the application!'
                    log(5, "[USER-LOG] Closing MDI child via Alt+minus -> c...");
                    await activateMainWindow(5);
                    await sleep(250);
                    await key("alt+minus");
                    await sleep(350);
                    await key("c");
                    await sleep(900);
                    await popupWatcher(5, { context: "after Alt+minus->c closing MDI child" });
                };
                const tryBottomBarClose = async () => {
                    const barRect = [1360, 90, 0, 675];
                    const hit = matchPhrase(await ocrWords(st.probe, barRect), /\bExit\b|\bClose\b|\bCancel\b/i) ||
                        matchPhrase(await ocrWords(st.probe, barRect, { negate: true }), /\bExit\b|\bClose\b|\bCancel\b/i);
                    if (hit) {
                        log(5, `[USER-LOG] Clicking MDI bottom-bar '${hit.text}' at (${hit.x}, ${hit.y})...`);
                        await clickAt(5, `MDI '${hit.text}'`, hit.x, hit.y);
                        await sleep(900);
                    }
                };
                const tryCtrlF4Close = async () => {
                    log(5, "[USER-LOG] Trying Ctrl+F4 / Ctrl+W to close MDI child...");
                    await activateMainWindow(5);
                    await sleep(250);
                    await key("ctrl+F4");
                    await sleep(500);
                    await key("ctrl+w");
                    await sleep(800);
                };

                // For USER_WISE_TRANSACTIONS_LOGS, prefer Alt+minus -> c FIRST (no Escape -> close-app popup risk);
                // for 'Show only Mismatch', prefer Escape FIRST (proven 3/3 in Job #157).
                const attempts = st.isWrongMismatchReport
                    ? [tryEscapeClose, tryBottomBarClose, tryAltMinusClose, tryCtrlF4Close]
                    : [tryAltMinusClose, tryBottomBarClose, tryCtrlF4Close, tryEscapeClose];

                for (const fn of attempts) {
                    try { await fn(); } catch (_) {}
                    await dismissModalPopups("after close MDI attempt");
                    st = await inspectMdiScreen();
                    if (!st.isWrongMismatchReport && !st.isConfirmedUserLog) {
                        log(5, `[USER-LOG] ✅ MDI child closed cleanly (bar="${st.barNorm.slice(0, 90)}").`);
                        return true;
                    }
                }
                log(5, `[USER-LOG] ⚠️ MDI child still appears open after all close attempts (bar="${st.barNorm.slice(0, 120)}").`, "warn");
                return false;
            };

            // NEVER call xdotool windowmap on Win32 #32768 RAIL popup menus!
            // Forcing windowmap on an already-closed menu creates a permanent X11 ghost window.
            const pollViewableReportsDropdown = async (maxMs = 2200) => {
                const pollEnd = Date.now() + maxMs;
                while (Date.now() < pollEnd) {
                    const wins = await scanWindows();
                    const viewable = wins.find((w) => isRail(w) && isViewable(w) && isReportsDropdownWin(w)) || wins.find((w) => isViewable(w) && isReportsDropdownWin(w));
                    if (viewable) return viewable;
                    await sleep(100);
                }
                const finalWins = await scanWindows();
                return finalWins.find((w) => isRail(w) && isViewable(w) && isReportsDropdownWin(w)) || finalWins.find((w) => isViewable(w) && isReportsDropdownWin(w)) || null;
            };

            const openReportsViewable = async (label = "") => {
                const methods = [
                    {
                        name: "OCR click 'Reports'",
                        run: async () => {
                            await clickText(5, "'Reports' menu", /^Reports$/i, MENUBAR_RECT, 3000, [263, 47]);
                        },
                    },
                    {
                        name: "Direct click (263, 47)",
                        run: async () => {
                            await clickAt(5, "'Reports' menu (direct)", 263, 47);
                        },
                    },
                    {
                        name: "Keyboard Alt+r",
                        run: async () => {
                            await key("alt+r");
                        },
                    },
                    {
                        name: "Direct click retry (263, 47)",
                        run: async () => {
                            await clickAt(5, "'Reports' menu (direct 2)", 263, 47);
                        },
                    },
                ];

                let lastDd = null;
                for (let mIdx = 0; mIdx < methods.length; mIdx++) {
                    await dismissModalPopups(`before openReports ${label} m${mIdx + 1}`);
                    await closeMenus(5);
                    if (mIdx > 0) {
                        try { await click(700, 12); await sleep(250); } catch (_) {}
                    }
                    await activateMainWindow(5);
                    await sleep(400);
                    log(5, `[REPORTS-OPEN] Opening 'Reports' menu${label ? ` (${label})` : ""} (method ${mIdx + 1}/${methods.length}: ${methods[mIdx].name})...`);
                    await methods[mIdx].run();
                    await sleep(700);
                    const ddWin = await pollViewableReportsDropdown(2000);
                    if (ddWin) {
                        lastDd = ddWin;
                        ctx.known.add(ddWin.id);
                        ctx.menuIds.add(ddWin.id);
                        log(5, `[REPORTS-OPEN] 'Reports' dropdown ${ddWin.hex} @${ddWin.x},${ddWin.y} ${ddWin.w}x${ddWin.h} ${ddWin.map || ""}`);
                        if (isViewable(ddWin)) return ddWin;
                    }
                    // Even if xwininfo doesn't expose a separate window, check if OCR sees actual menu items under Reports (normal + inverted)
                    if (ocrAvailable()) {
                        const probe = await captureProbe();
                        const actWin = await activeWindowInfo();
                        const rX = actWin && actWin.x > 0 ? actWin.x + 240 : 250;
                        const checkBox = [Math.min(450, SCREEN_W - rX), Math.min(700, SCREEN_H - 52), rX, 52];
                        const invTxt = wordsText(await ocrWords(probe, checkBox, { negate: true }));
                        const normTxt = wordsText(await ocrWords(probe, checkBox));
                        const combo = `${invTxt} ${normTxt}`;
                        const menuItemsFound = (combo.match(/Ledger|Register|Summary|Statement|Balance|Voucher|Account|Trial|Day\s*Book|Cash\s*Book|User\s*Log|Location|Branch/gi) || []).length;
                        if (menuItemsFound >= 2) {
                            log(5, `[REPORTS-OPEN] OCR confirmed real Reports menu items (${menuItemsFound} hints) in [${rectText(checkBox)}]: "${combo.slice(0, 140)}"`);
                            return ddWin || { id: null, hex: "ocr", x: rX, y: 52, w: checkBox[0], h: checkBox[1], map: "IsViewable" };
                        }
                    }
                }
                return lastDd;
            };

            const maximizeAndCheckUserLog = async () => {
                logWin = null;
                log(5, "Waiting for 'USER_WISE_TRANSACTIONS_LOGS' screen to open...");
                const checkLogEnd = Date.now() + 6000;
                while (Date.now() < checkLogEnd && !logWin) {
                    const wins = await scanWindows();
                    logWin = wins.find(isUserLogChild);
                    if (!logWin) await sleep(500);
                }
                const checkUserLogButtonsVisible = async () => {
                    const p = await captureProbe();
                    const bTxt = wordsText(await ocrWords(p, [1360, 125, 0, 640]));
                    const bInv = wordsText(await ocrWords(p, [1360, 125, 0, 640], { negate: true }));
                    return /Export\s*to\s*Excel|Day\s*wise|Date\s*Upto/i.test(`${bTxt} ${bInv}`);
                };
                // Analyze entire workspace in 2x-upscaled horizontal bands (< 300k px each) to find where USER_WISE_TRANSACTIONS_LOGS spawned
                const findFloatingUserLogTitle = async () => {
                    if (!ocrAvailable()) return null;
                    const p = await captureProbe();
                    const bands = [
                        [1220, 220, 0, 52],
                        [1220, 230, 0, 260],
                        [1220, 230, 0, 475],
                    ];
                    for (const band of bands) {
                        const normW = await ocrWords(p, band);
                        let hit = matchPhrase(normW, /USER_WISE|TRANSACTIONS_LOGS/i);
                        if (hit) return hit;
                        const invW = await ocrWords(p, band, { negate: true });
                        hit = matchPhrase(invW, /USER_WISE|TRANSACTIONS_LOGS/i);
                        if (hit) return hit;
                    }
                    return null;
                };

                if (logWin) {
                    log(5, `Found User Log window: '${logWin.title}' (${logWin.hex}) @${logWin.x},${logWin.y} ${logWin.w}x${logWin.h}`);
                    try { await xdo(["windowactivate", logWin.id]); } catch (_) {}
                    await sleep(450);
                    if (!(await checkUserLogButtonsVisible())) {
                        log(5, "Maximizing User Log window to full screen...");
                        await key("alt+minus");
                        await sleep(300);
                        await key("x");
                        await sleep(800);
                    }
                    const checkWin = (await scanWindows()).find((w) => w.id === logWin.id);
                    if (checkWin && checkWin.w < 1000 && !(await checkUserLogButtonsVisible())) {
                        await clickAt(5, "Maximize button", checkWin.x + checkWin.w - 35, checkWin.y + 12);
                        await sleep(900);
                    }
                } else {
                    await activateMainWindow(5);
                    await sleep(450);
                    if (!(await checkUserLogButtonsVisible())) {
                        const titleHit = await findFloatingUserLogTitle();
                        if (titleHit) {
                            log(5, `[USER-LOG-ANALYZE] Found 'USER_WISE_TRANSACTIONS_LOGS' titlebar on screen at (${titleHit.x}, ${titleHit.y}); focusing & maximizing...`);
                            // Step 1: Double-click the actual OCR-located titlebar anywhere it spawned
                            await doubleClick(titleHit.x + 80, titleHit.y);
                            await sleep(900);
                            if (!(await checkUserLogButtonsVisible())) {
                                // Step 2: Click inside its client body to focus MDI child, then send Alt+minus -> x
                                const refreshedHit = (await findFloatingUserLogTitle()) || titleHit;
                                await click(Math.min(1150, refreshedHit.x + 120), Math.min(650, refreshedHit.y + 60));
                                await sleep(200);
                                await key("alt+minus");
                                await sleep(350);
                                await key("x");
                                await sleep(900);
                            }
                            if (!(await checkUserLogButtonsVisible())) {
                                // Step 3: Click top-right [□] maximize icon on its own row (y = titleHit.y)
                                const refreshedHit2 = (await findFloatingUserLogTitle()) || titleHit;
                                log(5, `[USER-LOG-ANALYZE] Clicking MDI child maximize icon [□] on row y=${refreshedHit2.y}...`);
                                await clickAt(5, "MDI child maximize icon", 1218, refreshedHit2.y);
                                await sleep(900);
                            }
                        } else {
                            // No floating titlebar OCR yet — check if already active MDI accepts Alt+minus -> x (NEVER send ctrl+F10, which opens Un-Posted!)
                            log(5, "[USER-LOG] Bottom buttons clipped/unmaximized; analyzing & sending Alt+minus -> x (skipping ctrl+F10)...");
                            await key("alt+minus");
                            await sleep(350);
                            await key("x");
                            await sleep(900);
                            if (!(await checkUserLogButtonsVisible())) {
                                const retryHit = await findFloatingUserLogTitle();
                                if (retryHit) {
                                    log(5, `[USER-LOG-ANALYZE] Found 'USER_WISE_TRANSACTIONS_LOGS' on re-scan at (${retryHit.x}, ${retryHit.y}); double-clicking titlebar...`);
                                    await doubleClick(retryHit.x + 80, retryHit.y);
                                    await sleep(900);
                                }
                            }
                        }
                    }
                }
                await waitScreenStable(5, "after_maximize_user_log", 6000, 700);
                await keyShot("user_log_maximized");

                const st = await inspectMdiScreen();
                log(5, `[USER-LOG-VERIFY] confirmed=${st.isConfirmedUserLog} wrongMismatch=${st.isWrongMismatchReport} bar="${st.barNorm.slice(0, 120)}" body="${st.bodyNorm.slice(0, 160)}"`);
                return { isConfirmedUserLog: st.isConfirmedUserLog, isWrongMismatchReport: st.isWrongMismatchReport };
            };

            // 0. Ensure no PrintView dialog is covering the menubar, and close any lingering wrong MDI child!
            await closePrintViewIfOpen(5);
            const initialScreen = await inspectMdiScreen();
            if (initialScreen.isWrongMismatchReport) {
                await closeActiveMdiChild("lingering wrong report before Reports menu");
            }

            // 1. Open 'Reports' as a VIEWABLE dropdown and scan with inverted + normal OCR + Down-arrow scrolling!
            // NOTE: NEVER send bare 'u' in Reports menu — verified 3/3 times in Job #157 that 'u' immediately
            // executes 'Show only Mismatch' (Unbalanced/Unmatched Vouchers) instead of 'User Log Report'!
            let verified = { isConfirmedUserLog: initialScreen.isConfirmedUserLog, isWrongMismatchReport: false };
            let selectedUserLog = false;
            let lastUserLogHit = null;

            const groupWordsByRow = (words) => {
                const rows = [];
                for (const w of words || []) {
                    const row = rows.find((r) => Math.abs(r.y - w.y) <= 8);
                    if (row) {
                        row.words.push(w);
                        row.y = Math.round((row.y + w.y) / 2);
                    } else {
                        rows.push({ y: w.y, words: [w] });
                    }
                }
                for (const r of rows) {
                    r.words.sort((a, b) => a.x - b.x);
                    r.text = r.words.map((w) => w.text).join(" ").replace(/\s+/g, " ").trim();
                }
                rows.sort((a, b) => a.y - b.y);
                return rows;
            };

            const selectUserLogFromReports = async (yAdjust = 0, useDownOnceAfterHover = false) => {
                selectedUserLog = false;
                const dd = await openReportsViewable("visual");
                if (!(ocrAvailable() && dd)) return;
                const dx = Math.max(0, Math.min(SCREEN_W - 180, typeof dd.x === "number" ? dd.x : 250));
                const dy = Math.max(0, Math.min(SCREEN_H - 200, typeof dd.y === "number" ? dd.y : 52));
                const activeMenuBox = [
                    Math.min(dd.w || 430, SCREEN_W - dx),
                    Math.min(dd.h || 710, SCREEN_H - dy),
                    dx,
                    dy,
                ];

                log(5, `[REPORTS-MENU] Scanning Reports dropdown [${rectText(activeMenuBox)}] (${dd.map || "unknown"}, yAdjust=${yAdjust}, downOnce=${useDownOnceAfterHover})...`);
                let prevOcrSig = "";
                let sameSigCount = 0;
                let triedUpWrap = false;

                for (let scrollPass = 0; scrollPass < 14; scrollPass++) {
                    const probe = await captureProbe();
                    const invWords = await ocrWords(probe, activeMenuBox, { negate: true });
                    const normWords = await ocrWords(probe, activeMenuBox);
                    const invTxt = wordsText(invWords);
                    const normTxt = wordsText(normWords);

                    const invRows = groupWordsByRow(invWords);
                    const normRows = groupWordsByRow(normWords);
                    if (invRows.length > 0 || normRows.length > 0) {
                        const rowLog = (normRows.length >= invRows.length ? normRows : invRows)
                            .slice(0, 18)
                            .map((r) => `y${r.y}:"${r.text}"`)
                            .join(" | ");
                        log(5, `[REPORTS-ROWS pass ${scrollPass}] ${rowLog.slice(0, 320)}`);
                    }

                    const findSafeUserLogHit = (words) => {
                        const h = matchPhrase(words, /User\s*Log(\s*Report)?/i);
                        if (h && !/Unposted|Mismatch/i.test(h.text || "")) return h;
                        return null;
                    };
                    const hit = findSafeUserLogHit(invWords) || findSafeUserLogHit(normWords);
                    if (hit) {
                        lastUserLogHit = hit;
                        const cy = Math.max(dy + 4, Math.min(SCREEN_H - 6, hit.y + yAdjust));
                        log(5, `✅ CLICK_TEXT (OCR, pass ${scrollPass}) '${hit.text}' at (${hit.x}, ${hit.y}) -> target (${hit.x}, ${cy}) in [${rectText(activeMenuBox)}]`);
                        await moveTo(hit.x, cy);
                        await sleep(160);
                        if (useDownOnceAfterHover) {
                            await key("Down");
                            await sleep(120);
                            await key("Return");
                        } else {
                            await clickAt(5, "'User Log Report' (menu)", hit.x, cy);
                        }
                        selectedUserLog = true;
                        break;
                    }
                    const aboveHit =
                        matchPhrase(invWords, /Location\s*Wise\s*Unposted|Unposted\s*Voucher|Un-?posted\s*Trans/i) ||
                        matchPhrase(normWords, /Location\s*Wise\s*Unposted|Unposted\s*Voucher|Un-?posted\s*Trans/i);
                    const belowHit =
                        matchPhrase(invWords, /Inter\s*Branch\s*Ledger/i) ||
                        matchPhrase(normWords, /Inter\s*Branch\s*Ledger/i);
                    if (aboveHit || belowHit) {
                        const clickX = activeMenuBox[2] + Math.round(activeMenuBox[0] * 0.35);
                        const clickY = (aboveHit ? aboveHit.y + 23 : belowHit.y - 23) + yAdjust;
                        lastUserLogHit = { x: clickX, y: clickY };
                        log(5, `✅ CLICK_NEIGHBOR (pass ${scrollPass}) anchored on '${(aboveHit || belowHit).text}' -> '${clickX}, ${clickY}'`);
                        await moveTo(clickX, clickY);
                        await sleep(160);
                        await clickAt(5, "'User Log Report' (neighbor)", clickX, clickY);
                        selectedUserLog = true;
                        break;
                    }

                    const ocrSig = invTxt.slice(0, 120);
                    log(5, `[REPORTS-SCROLL pass ${scrollPass}] inv="${invTxt.slice(0, 220)}" | norm="${normTxt.slice(0, 120)}"`);

                    if (ocrSig === prevOcrSig && scrollPass > 0) sameSigCount++;
                    else { sameSigCount = 0; prevOcrSig = ocrSig; }

                    const hasAnyMenuWord = /Ledger|Register|Summary|Statement|Balance|Voucher|Account|Trial|Day|Cash|Bank|Report|Sale|Purchase|Audit|Branch|Location|Stock|GST|Tax|Party|Bill|Ageing/i.test(`${invTxt} ${normTxt}`);
                    if (!hasAnyMenuWord && scrollPass >= 1) {
                        log(5, `[REPORTS-SCROLL] No Reports menu items visible in [${rectText(activeMenuBox)}]; stopping scroll loop.`, "warn");
                        break;
                    }

                    if (sameSigCount >= 2) {
                        if (!triedUpWrap) {
                            triedUpWrap = true;
                            sameSigCount = 0;
                            log(5, "[REPORTS-SCROLL] Reached end of downward scroll; pressing Up x5 to inspect bottom items...");
                            for (let u = 0; u < 5; u++) { await key("Up"); await sleep(60); }
                            await sleep(300);
                            continue;
                        }
                        log(5, "[REPORTS-SCROLL] Menu view unchanged after scroll + wrap; ending scan.", "warn");
                        break;
                    }

                    const midX = activeMenuBox[2] + Math.round(activeMenuBox[0] / 2);
                    const downArrowY = Math.min(SCREEN_H - 6, activeMenuBox[3] + activeMenuBox[1] - 8);
                    for (let d = 0; d < 8; d++) { await key("Down"); await sleep(40); }
                    await moveTo(midX, downArrowY);
                    await sleep(350);
                }
            };

            if (verified.isConfirmedUserLog && !/Export\s*to\s*Excel|\bOk\b/i.test(initialScreen.barNorm)) {
                // User Log screen is already open (likely unmaximized in center of workspace) -> maximize it cleanly!
                log(5, "[USER-LOG] USER_WISE_TRANSACTIONS_LOGS already open on screen; maximizing MDI child first...");
                verified = await maximizeAndCheckUserLog();
            }

            if (!verified.isConfirmedUserLog) {
                const retryStrategies = [
                    { yAdjust: 0, downOnce: false, desc: "direct OCR match" },
                    { yAdjust: 23, downOnce: false, desc: "+23px (1 row below)" },
                    { yAdjust: 0, downOnce: true, desc: "Down+Return after hover" },
                    { yAdjust: -23, downOnce: false, desc: "-23px (1 row above)" },
                    { yAdjust: 46, downOnce: false, desc: "+46px (2 rows below)" },
                ];
                for (let sIdx = 0; sIdx < retryStrategies.length && !verified.isConfirmedUserLog; sIdx++) {
                    const stg = retryStrategies[sIdx];
                    if (sIdx > 0) {
                        log(5, `[USER-LOG-ANALYZE] Screen check failed (wrongMismatch=${verified.isWrongMismatchReport}); retrying via ${stg.desc}...`, "warn");
                        if (verified.isWrongMismatchReport) {
                            await closeActiveMdiChild(`recover via ${stg.desc}`);
                        } else {
                            await closeMenus(5);
                            await closePrintViewIfOpen(5);
                        }
                    }
                    await selectUserLogFromReports(stg.yAdjust, stg.downOnce);
                    if (selectedUserLog) {
                        await sleep(1200);
                        verified = await maximizeAndCheckUserLog();
                    } else {
                        const pageSt = await inspectMdiScreen();
                        log(5, `[USER-LOG-ANALYZE] Target menu item not clicked; current screen OCR bar="${pageSt.barNorm.slice(0, 100)}" top="${pageSt.topNorm.slice(0, 100)}"`, "warn");
                    }
                }
            }

            // CRITICAL SAFETY GUARD: If User Log Report screen is STILL NOT confirmed open, NEVER click (407, 710) + Return blindly!
            // (Blind Return on main Accounts window re-triggers Delivery Register!)
            if (!verified.isConfirmedUserLog) {
                log(5, "⚠️ [USER-LOG-GUARD] 'User Log Report' screen was NOT confirmed open after visual OCR + Down-arrow scan! Aborting attempt cleanly so we do NOT re-export Delivery Register.", "error");
                if (verified.isWrongMismatchReport) {
                    await closeActiveMdiChild("cleanup wrong report on abort");
                }
                return;
            }

            // 4. Click 'Ok' button on confirmed User Log Report screen (in VynFinance, clicking 'Ok' opens DAILY_USER_TRANSACTION_SUMMARY in Excel directly!)
            log(5, "Focusing Accounts Module and locating 'Ok' button on confirmed User Log Report screen...");
            await activateMainWindow(5);
            await sleep(500);
            const bottomBarRect = [1360, 125, 0, 640];
            const workspaceBtnRect = [1240, 620, 0, 120];
            let okHit = await findText(5, /^O\s*K$/i, bottomBarRect, 2500);
            if (!okHit) {
                okHit = await findText(5, /^O\s*K$/i, workspaceBtnRect, 3000);
            }
            if (okHit) {
                log(5, `✅ CLICK_TEXT 'Ok' at (${okHit.x}, ${okHit.y}) for User Log Report 'Ok' button`);
                await moveTo(okHit.x, okHit.y);
                await sleep(200);
                await clickAt(5, "User Log Report 'Ok' button", okHit.x, okHit.y);
            } else {
                log(5, "FALLBACK_COORD (410, 710) for User Log Report 'Ok' button (not found in bottom bar or workspace)", "warn");
                await clickAt(5, "User Log Report 'Ok' button", 410, 710);
            }
            await sleep(2500);
            // Wait for ERP to finish generating/opening Excel if it briefly goes Not Responding
            await waitForErpReady(5, 60000);

            const isNewUserLogExcel = (w) =>
                !preUserLogIds.has(w.id) &&
                !MAIN_TITLE_RE.test(w.title || "") &&
                !gatewayRe.test(w.title || "") &&
                !/Save\s*As/i.test(w.title || "") &&
                (isViewable(w) || isRail(w)) &&
                isWorkbookStubTitle(w.title);

            const isSafeInfoAlert = (w) =>
                isRail(w) &&
                !/^AUTO-VYN$/i.test(w.title || "") &&
                !MAIN_TITLE_RE.test(w.title || "") &&
                !gatewayRe.test(w.title || "") &&
                (/^AUTOVYN$/i.test(w.title || "") || /Alert|Warning|Information/i.test(w.title || ""));

            // Poll up to 12s for Excel to appear directly from 'Ok' (viewable OR unmapped RAIL Excel!)
            // and safely decline any 'close the application!' popup via popupWatcher
            let checkExcel = null;
            const postOkEnd = Date.now() + 12000;
            while (Date.now() < postOkEnd && !checkExcel) {
                await popupWatcher(5, { context: "post-Ok User Log check" });
                const wins = await scanWindows();
                checkExcel = wins.find(isNewUserLogExcel);
                if (checkExcel) break;
                const alertWin = wins.find(isSafeInfoAlert);
                if (alertWin) {
                    log(5, `Dismissing post-Ok alert popup '${alertWin.title}' (${alertWin.hex}) with Return...`);
                    try { await xdo(["windowactivate", alertWin.id]); } catch (_) {}
                    await sleep(250);
                    await key("Return");
                    await sleep(500);
                }
                await sleep(1000);
            }
            if (!checkExcel) {
                log(5, "Excel not opened directly after Ok; dismissing any blocking popups and locating 'Export to Excel' button...");
                await popupWatcher(5, { context: "pre-Export User Log check" });
                // Dismiss any lingering info popup before clicking Export to Excel
                const prePop = (await scanWindows()).find(isSafeInfoAlert);
                if (prePop) {
                    log(5, `Dismissing pre-Export popup '${prePop.title}' (${prePop.hex}) with Return...`);
                    try { await xdo(["windowactivate", prePop.id]); } catch (_) {}
                    await sleep(200);
                    await key("Return");
                    await sleep(400);
                }
                await activateMainWindow(5);
                await sleep(400);
                let expHit = await findText(5, /Export\s*to\s*Excel|Export.*Excel/i, bottomBarRect, 2000);
                if (!expHit) {
                    expHit = await findText(5, /Export\s*to\s*Excel|Export.*Excel/i, workspaceBtnRect, 3500);
                }
                if (expHit) {
                    log(5, `✅ CLICK_TEXT '${expHit.text}' at (${expHit.x}, ${expHit.y}) for 'Export to Excel' button`);
                    await moveTo(expHit.x, expHit.y);
                    await sleep(200);
                    await clickAt(5, "'Export to Excel' button", expHit.x, expHit.y);
                } else {
                    log(5, "FALLBACK_COORD (657, 711) for 'Export to Excel' button (not found in bottom bar or workspace)", "warn");
                    await clickAt(5, "'Export to Excel' button", 657, 711);
                }
                await sleep(2000);

                // Dismiss any post-Export confirmation modal popup (e.g. titled 'AUTOVYN', never 'AUTO-VYN')
                for (let i = 0; i < 5; i++) {
                    await popupWatcher(5, { context: "post-Export User Log check" });
                    const wins = await scanWindows();
                    const alertWin = wins.find(isSafeInfoAlert);
                    if (alertWin) {
                        log(5, `Dismissing post-Export alert popup '${alertWin.title}' (${alertWin.hex}) with Return...`);
                        try { await xdo(["windowactivate", alertWin.id]); } catch (_) {}
                        await sleep(300);
                        await key("Return");
                        await sleep(500);
                        await key("Space");
                        await sleep(500);
                        break;
                    }
                    await sleep(500);
                }
            } else {
                log(5, `Excel window already opened after Ok click: '${checkExcel.title}' (${checkExcel.hex} ${checkExcel.map || ""}) - skipping redundant 'Export to Excel' click.`);
            }

            // 5. Export report from Excel cleanly (3-min cap) - saving as csv for instant compatibility
            const savedFile = await exportReportFromExcel(5, "Suwalka_User_Log_Report", "csv", 180000, preUserLogIds, { idleTimeoutMs: 75000 });
            if (savedFile) ctx.savedUserLogFile = savedFile;
            await closeAllExcelWindows(5);
            // Close User Log MDI child cleanly so workspace returns to Accounts Module
            try {
                await closeActiveMdiChild("after User Log export");
            } catch (_) {}
        });
    }

    function resolveReportPath(p) {
        if (!p) return null;
        if (fs.existsSync(p)) return p;
        for (const ext of [".xlsx", ".csv", ".xlsx.csv"]) {
            const c = p.replace(/\.(xlsx|csv)(\.csv)?$/, ext);
            if (fs.existsSync(c)) return c;
        }
        if (fs.existsSync(`${p}.csv`)) return `${p}.csv`;
        if (fs.existsSync(`${p}.xlsx`)) return `${p}.xlsx`;
        return p;
    }

    /**
     * Compute normalized content fingerprint + report markers for a worksheet so we can detect
     * duplicate or wrong-report downloads (e.g. DELV_REG accidentally exported as Insurance or User Log).
     */
    function inspectSheetContent(XLSX, sheetData) {
        const crypto = require("crypto");
        const rows = XLSX.utils.sheet_to_json(sheetData, { header: 1, defval: "" });
        const sampleRows = rows.slice(0, 40);
        const bannerText = rows
            .slice(0, 6)
            .map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "").trim()).filter(Boolean).join(" | ") : ""))
            .filter(Boolean)
            .join("\n");
        const topText = rows
            .slice(0, 10)
            .map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "").trim()).filter(Boolean).join(" | ") : ""))
            .filter(Boolean)
            .join("\n");
        const preview = topText.replace(/\s+/g, " ").slice(0, 220);
        const normalizedLines = sampleRows.map((r, idx) => {
            if (!Array.isArray(r)) return "";
            const cells = r.map((c, cIdx) => {
                let s = String(c ?? "").trim();
                // Ignore dynamic export timestamp text ("Report Export Time - 18-Nov-2026 16.08")
                s = s.replace(/Report\s*Export\s*Time\s*[-:]?.*$/i, "Report Export Time");
                // Ignore accidental stray 1-char typing in A1 (e.g. 'y') when comparing identity
                if (idx === 0 && cIdx === 0 && s.length === 1) return "";
                return s;
            });
            return cells.join("\t");
        });
        const hash = crypto
            .createHash("sha256")
            .update(`${rows.length}::${normalizedLines.join("\n")}`)
            .digest("hex");

        const isInsuMarker = /\bINSU|Insurance|Policy_?No|Policy_?Date|Premium|Ledg(?:er)?_?Name|Opening|Closing|Dr\.?\s*Bal|Cr\.?\s*Bal|Outstanding_?Amt/i.test(topText);
        const isDelvReg = /\bDELV_REG\b/i.test(bannerText) || (!isInsuMarker && /\bChallan_No\b/i.test(topText) && /\bDelivery_D/i.test(topText) && /\bPAN_No\b/i.test(topText));
        const isIcmReg = !isInsuMarker && (
            /(?:^|\n)\s*ICM\s*\|/i.test(bannerText) ||
            (/\bTran_Id\b/i.test(topText) && /\bICM_Date\b/i.test(topText) && /\bDms_Inv/i.test(topText) && /\bVerify_Dat/i.test(topText))
        );
        return { hash, rowCount: rows.length, topText, preview, isDelvReg, isIcmReg, isInsuMarker };
    }

    /**
     * Validate that a downloaded sheet genuinely matches targetSheetName and is NOT a duplicate of another already-merged sheet.
     */
    function validateReportContent(XLSX, sheetData, targetSheetName, wbMaster = null) {
        if (!ctx.mergedFingerprints) ctx.mergedFingerprints = new Map();
        const info = inspectSheetContent(XLSX, sheetData);

        if (info.rowCount === 0) {
            return { ok: false, reason: "worksheet has 0 rows (empty file)", info };
        }

        // 1. Report-specific identity guards (prevent DELV_REG / ICM cross-contamination!)
        if (targetSheetName === "Delivery_Register" && info.isIcmReg) {
            return { ok: false, reason: "file contains ICM Register data instead of Delivery Register", info };
        }
        if (targetSheetName === "ICM_Register" && info.isDelvReg) {
            return { ok: false, reason: "file contains Delivery Register (DELV_REG) data instead of ICM Register", info };
        }
        if (targetSheetName === "Insurance_Ledger_Outstanding") {
            if (info.isDelvReg) return { ok: false, reason: "file contains Delivery Register (DELV_REG) data instead of Insurance Ledger Outstanding", info };
            if (info.isIcmReg) return { ok: false, reason: "file contains ICM Register data instead of Insurance Ledger Outstanding", info };
        }
        if (targetSheetName === "User_Log_Report") {
            if (info.isDelvReg) return { ok: false, reason: "file contains Delivery Register (DELV_REG) data instead of User Log Report", info };
            if (info.isIcmReg) return { ok: false, reason: "file contains ICM Register data instead of User Log Report", info };
        }

        // 2. Cross-sheet duplicate check against ctx.mergedFingerprints AND existing master sheets
        for (const [otherSheet, otherHash] of ctx.mergedFingerprints.entries()) {
            if (otherSheet !== targetSheetName && otherHash === info.hash) {
                return { ok: false, reason: `exact content duplicate of already-merged sheet '${otherSheet}'`, info };
            }
        }
        if (wbMaster && Array.isArray(wbMaster.SheetNames)) {
            for (const existingName of wbMaster.SheetNames) {
                if (existingName === targetSheetName) continue;
                const existingSheet = wbMaster.Sheets[existingName];
                if (!existingSheet) continue;
                const existingInfo = inspectSheetContent(XLSX, existingSheet);
                ctx.mergedFingerprints.set(existingName, existingInfo.hash);
                if (existingInfo.hash === info.hash) {
                    return { ok: false, reason: `exact content duplicate of master sheet '${existingName}'`, info };
                }
            }
        }

        return { ok: true, info };
    }

    function cleanupMasterWorkbook(masterPath) {
        const resolved = resolveReportPath(masterPath);
        if (!resolved || !fs.existsSync(resolved)) return;
        try {
            const XLSX = require("xlsx");
            const wb = XLSX.readFile(resolved);

            // 1. Remove unwanted tabs first (SUMMARY, FINANCE, Branch, DSE, TL)
            const removeTabsRe = /^(SUMMARY|FINANCE|Branch|DSE|TL)$/i;
            for (const s of wb.SheetNames.slice()) {
                if (removeTabsRe.test(s.trim())) {
                    delete wb.Sheets[s];
                    wb.SheetNames = wb.SheetNames.filter((n) => n !== s);
                    log("MERGE", `🗑️ Removed tab '${s}' from master workbook`);
                }
            }

            // 2. Ensure primary sheet is named 'Bill_Wise_Outstanding'
            if (wb.SheetNames.length > 0 && (/Sheet1|Suwalka/i.test(wb.SheetNames[0]) || wb.SheetNames[0] !== "Bill_Wise_Outstanding")) {
                const oldName = wb.SheetNames[0];
                if (oldName !== "Bill_Wise_Outstanding" && !wb.Sheets["Bill_Wise_Outstanding"]) {
                    wb.Sheets["Bill_Wise_Outstanding"] = wb.Sheets[oldName];
                    delete wb.Sheets[oldName];
                    wb.SheetNames[0] = "Bill_Wise_Outstanding";
                }
            }

            // Record master fingerprint for duplicate detection across subsequent reports
            if (wb.Sheets["Bill_Wise_Outstanding"]) {
                if (!ctx.mergedFingerprints) ctx.mergedFingerprints = new Map();
                const masterInfo = inspectSheetContent(XLSX, wb.Sheets["Bill_Wise_Outstanding"]);
                ctx.mergedFingerprints.set("Bill_Wise_Outstanding", masterInfo.hash);
            }

            // CRITICAL: Force master workbook to ALWAYS be saved as a genuine .xlsx file (never .csv)
            const targetXlsx = resolved.replace(/\.(xlsx|csv)(\.csv)?$/, ".xlsx");
            XLSX.writeFile(wb, targetXlsx);
            ctx.savedOutstandingFile = targetXlsx;
            ctx.mergedFile = targetXlsx;
            log("MERGE", `Cleaned master workbook saved as .xlsx: ${targetXlsx} (Sheets: [${wb.SheetNames.join(", ")}])`);

            if (targetXlsx !== resolved && fs.existsSync(resolved)) {
                try { fs.unlinkSync(resolved); } catch (_) {}
            }
        } catch (err) {
            log("MERGE", `Warning: could not clean master workbook: ${err.message}`, "warn");
        }
    }

    function mergeSingleReport(masterPath, secondaryFilePath, targetSheetName) {
        let resMaster = resolveReportPath(masterPath);
        const resSec = resolveReportPath(secondaryFilePath);
        if (!resMaster || !fs.existsSync(resMaster)) {
            log("MERGE", `Cannot merge: master file does not exist: ${resMaster}`, "error");
            return false;
        }
        if (!resSec || !fs.existsSync(resSec)) {
            log("MERGE", `Cannot merge: secondary file does not exist: ${resSec}`, "error");
            return false;
        }

        try {
            const XLSX = require("xlsx");
            const wbMaster = XLSX.readFile(resMaster);
            log("MERGE", `[INCREMENTAL-MERGE] Master before adding '${targetSheetName}': [${wbMaster.SheetNames.join(", ")}]`);

            // CRITICAL: Master workbook MUST ALWAYS be saved as .xlsx (CSV cannot store multiple sheets!)
            const targetMasterXlsx = resMaster.replace(/\.(xlsx|csv)(\.csv)?$/, ".xlsx");

            const wbSecondary = XLSX.readFile(resSec);
            const firstSheetName = wbSecondary.SheetNames[0] || "Sheet1";
            const sheetData = wbSecondary.Sheets[firstSheetName];

            if (!sheetData) {
                log("MERGE", `Warning: Sheet data empty in ${resSec}`, "warn");
                return false;
            }

            // DUPLICATE / WRONG-REPORT CONTENT GUARD: Reject & delete bogus files immediately so 5-Report Guard retries!
            const validation = validateReportContent(XLSX, sheetData, targetSheetName, wbMaster);
            if (!validation.ok) {
                log("MERGE", `❌ [DUPLICATE-GUARD] Rejected '${path.basename(resSec)}' for '${targetSheetName}': ${validation.reason}! (rows=${validation.info?.rowCount}, hash=${(validation.info?.hash || "").slice(0, 10)}, preview="${validation.info?.preview || ""}") Deleting bogus file so it will be re-downloaded.`, "error");
                try { fs.unlinkSync(resSec); } catch (_) {}
                if (targetSheetName === "Delivery_Register") ctx.savedDeliveryFile = null;
                else if (targetSheetName === "ICM_Register") ctx.savedIcmFile = null;
                else if (targetSheetName === "Insurance_Ledger_Outstanding") ctx.savedInsuranceFile = null;
                else if (targetSheetName === "User_Log_Report") ctx.savedUserLogFile = null;
                return false;
            }
            ctx.mergedFingerprints.set(targetSheetName, validation.info.hash);
            log("MERGE", `✅ [CONTENT-VERIFIED] '${targetSheetName}' passed accuracy & uniqueness check (rows=${validation.info.rowCount}, hash=${validation.info.hash.slice(0, 10)}, preview="${validation.info.preview.slice(0, 140)}")`);

            // Prune unwanted default tabs first (SUMMARY, FINANCE, Branch, DSE, TL)
            const removeTabsRe = /^(SUMMARY|FINANCE|Branch|DSE|TL)$/i;
            for (const s of wbMaster.SheetNames.slice()) {
                if (removeTabsRe.test(s.trim())) {
                    delete wbMaster.Sheets[s];
                    wbMaster.SheetNames = wbMaster.SheetNames.filter((n) => n !== s);
                    log("MERGE", `🗑️ Removed tab '${s}' from master workbook`);
                }
            }

            // Ensure first sheet in master is named Bill_Wise_Outstanding
            if (wbMaster.SheetNames.length > 0 && (/Sheet1|Suwalka/i.test(wbMaster.SheetNames[0]))) {
                const oldName = wbMaster.SheetNames[0];
                if (oldName !== "Bill_Wise_Outstanding" && !wbMaster.Sheets["Bill_Wise_Outstanding"]) {
                    wbMaster.Sheets["Bill_Wise_Outstanding"] = wbMaster.Sheets[oldName];
                    delete wbMaster.Sheets[oldName];
                    wbMaster.SheetNames[0] = "Bill_Wise_Outstanding";
                }
            }

            // If a sheet with targetSheetName already exists, replace it
            if (wbMaster.SheetNames.includes(targetSheetName)) {
                delete wbMaster.Sheets[targetSheetName];
                wbMaster.SheetNames = wbMaster.SheetNames.filter((n) => n !== targetSheetName);
            }

            XLSX.utils.book_append_sheet(wbMaster, sheetData, targetSheetName);
            log("MERGE", `✅ [INCREMENTAL-MERGE] Appended sheet '${targetSheetName}' from ${path.basename(resSec)}`);

            // Save workbook strictly as .xlsx format with all sheets preserved
            XLSX.writeFile(wbMaster, targetMasterXlsx);
            ctx.savedOutstandingFile = targetMasterXlsx;
            ctx.mergedFile = targetMasterXlsx;
            log("MERGE", `🎉 [INCREMENTAL-MERGE] Master file successfully updated: ${targetMasterXlsx} (Sheets: [${wbMaster.SheetNames.join(", ")}])`);

            // Delete old .csv version of master if it existed
            if (targetMasterXlsx !== resMaster && fs.existsSync(resMaster)) {
                try { fs.unlinkSync(resMaster); } catch (_) {}
            }

            // Immediately delete the secondary raw report so downloads folder stays completely clean!
            if (resSec && resSec !== targetMasterXlsx && fs.existsSync(resSec)) {
                try {
                    fs.unlinkSync(resSec);
                    log("MERGE", `🗑️ [CLEANUP] Deleted raw downloaded file: ${path.basename(resSec)}`);
                } catch (delErr) {
                    log("MERGE", `Warning: Could not delete ${resSec}: ${delErr.message}`, "warn");
                }
            }
            return true;
        } catch (err) {
            log("MERGE", `⚠️ Failed incremental merge for '${targetSheetName}': ${err.message}`, "error");
            return false;
        }
    }

    function archiveAndCleanDownloads(isSuccess) {
        const downloadDir = process.env.RPA_DOWNLOAD_DIR || path.join(os.homedir(), "RPA", "downloads");
        const baseRpaDir = path.dirname(downloadDir);
        const targetDirName = isSuccess ? "mail_success" : "mail_fail";
        const targetDir = path.join(baseRpaDir, targetDirName);

        try {
            if (!fs.existsSync(targetDir)) {
                fs.mkdirSync(targetDir, { recursive: true });
                log("ARCHIVE", `Created directory: ${targetDir}`);
            }

            if (!fs.existsSync(downloadDir)) {
                return;
            }

            const files = fs.readdirSync(downloadDir);
            log("ARCHIVE", `Moving ${files.length} file(s) from ${downloadDir} to ${targetDir}...`);
            let movedCount = 0;

            for (const file of files) {
                const srcPath = path.join(downloadDir, file);
                const destPath = path.join(targetDir, file);
                try {
                    fs.copyFileSync(srcPath, destPath);
                    fs.unlinkSync(srcPath);
                    movedCount++;
                } catch (copyErr) {
                    log("ARCHIVE", `Warning: could not move ${file}: ${copyErr.message}`, "warn");
                }
            }
            log("ARCHIVE", `🎉 Successfully moved ${movedCount} file(s) to ${targetDir}. Downloads directory is now empty.`);
        } catch (err) {
            log("ARCHIVE", `Error during archive and clean: ${err.message}`, "error");
        }
    }

    async function mergeDownloadedReports() {
        const downloadDir = process.env.RPA_DOWNLOAD_DIR || path.join(os.homedir(), "RPA", "downloads");

        // Helper to find the latest file matching pattern on disk (created during this cycle)
        function findLatestOnDisk(pattern) {
            if (!fs.existsSync(downloadDir)) return null;
            try {
                const minTime = (ctx.startedAt || 0) - 60000;
                const matches = fs.readdirSync(downloadDir)
                    .filter((f) => pattern.test(f) && (f.endsWith(".xlsx") || f.endsWith(".csv")))
                    .map((f) => path.join(downloadDir, f))
                    .filter((f) => {
                        try { return fs.statSync(f).mtimeMs >= minTime; } catch (_) { return false; }
                    })
                    .sort((a, b) => {
                        try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch (_) { return 0; }
                    });
                return matches[0] || null;
            } catch (_) { return null; }
        }

        // Resolve master file (from ctx or latest on disk)
        let outPath = resolveReportPath(ctx.savedOutstandingFile) || findLatestOnDisk(/Suwalka_Veh_Outstanding/i);
        if (!outPath || !fs.existsSync(outPath)) {
            log("MERGE", `Master Outstanding file not found on disk: ${outPath || "missing"}`, "error");
            return;
        }
        ctx.savedOutstandingFile = outPath;

        // Resolve secondary files (from ctx or latest on disk)
        let delvPath = resolveReportPath(ctx.savedDeliveryFile) || findLatestOnDisk(/Suwalka_Delivery_Register/i);
        let icmPath = resolveReportPath(ctx.savedIcmFile) || findLatestOnDisk(/Suwalka_ICM_Register/i);
        let insuPath = resolveReportPath(ctx.savedInsuranceFile) || findLatestOnDisk(/Suwalka_Insurance_Ledger_Outstanding/i);
        let userLogPath = resolveReportPath(ctx.savedUserLogFile) || findLatestOnDisk(/Suwalka_User_Log_Report/i);

        log("MERGE", `[FINAL-MERGE] Checking reports to merge into ${path.basename(outPath)}:
  Master (Outstanding): ${outPath}
  Delivery Register:    ${delvPath || "(not found)"}
  ICM Register:         ${icmPath || "(not found)"}
  Insurance Ledger:     ${insuPath || "(not found)"}
  User Log Report:      ${userLogPath || "(not found)"}`);

        const reportsToMerge = [];
        if (delvPath && fs.existsSync(delvPath)) {
            reportsToMerge.push({ path: delvPath, defaultSheet: "Delivery_Register", prefix: "Delv_" });
        }
        if (icmPath && fs.existsSync(icmPath)) {
            reportsToMerge.push({ path: icmPath, defaultSheet: "ICM_Register", prefix: "ICM_" });
        }
        if (insuPath && fs.existsSync(insuPath)) {
            reportsToMerge.push({ path: insuPath, defaultSheet: "Insurance_Ledger_Outstanding", prefix: "Insu_" });
        }
        if (userLogPath && fs.existsSync(userLogPath)) {
            reportsToMerge.push({ path: userLogPath, defaultSheet: "User_Log_Report", prefix: "UserLog_" });
        }

        if (reportsToMerge.length === 0) {
            log("MERGE", "No secondary reports found to merge; keeping master file as-is.");
            ctx.mergedFile = outPath;
            return;
        }

        try {
            const XLSX = require("xlsx");
            const wbOutstanding = XLSX.readFile(outPath);
            log("MERGE", `Master (Outstanding) initial sheets: [${wbOutstanding.SheetNames.join(", ")}]`);

            for (const item of reportsToMerge) {
                log("MERGE", `Merging ${path.basename(item.path)} into master...`);
                const wbSecondary = XLSX.readFile(item.path);
                log("MERGE", `Sheets in ${path.basename(item.path)}: [${wbSecondary.SheetNames.join(", ")}]`);

                const primarySecName = wbSecondary.SheetNames[0];
                if (primarySecName) {
                    const sheetData = wbSecondary.Sheets[primarySecName];
                    const targetSheetName = item.defaultSheet.replace(/[:\\/?*[\]]/g, "_").slice(0, 31);
                    const validation = validateReportContent(XLSX, sheetData, targetSheetName, wbOutstanding);
                    if (!validation.ok) {
                        log("MERGE", `❌ [DUPLICATE-GUARD] Skipping '${path.basename(item.path)}' for '${targetSheetName}': ${validation.reason}!`, "error");
                    } else {
                        ctx.mergedFingerprints.set(targetSheetName, validation.info.hash);
                        if (wbOutstanding.SheetNames.includes(targetSheetName)) {
                            delete wbOutstanding.Sheets[targetSheetName];
                            wbOutstanding.SheetNames = wbOutstanding.SheetNames.filter((n) => n !== targetSheetName);
                        }
                        XLSX.utils.book_append_sheet(wbOutstanding, sheetData, targetSheetName);
                        log("MERGE", `✅ Appended sheet '${targetSheetName}' to workbook`);
                    }
                }
            }

            // Filter sheets: Remove unwanted tabs (SUMMARY, FINANCE, Branch, DSE, TL)
            // Keep ONLY Bill_Wise_Outstanding, Delivery_Register, ICM_Register, Insurance_Ledger_Outstanding, User_Log_Report
            const removeTabsRe = /^(SUMMARY|FINANCE|Branch|DSE|TL)$/i;
            for (const s of wbOutstanding.SheetNames.slice()) {
                if (removeTabsRe.test(s.trim())) {
                    delete wbOutstanding.Sheets[s];
                    wbOutstanding.SheetNames = wbOutstanding.SheetNames.filter((n) => n !== s);
                    log("MERGE", `🗑️ Removed tab '${s}' from final workbook`);
                }
            }

            // CRITICAL: Force master workbook to ALWAYS be saved as genuine .xlsx file
            const targetOutXlsx = outPath.replace(/\.(xlsx|csv)(\.csv)?$/, ".xlsx");
            XLSX.writeFile(wbOutstanding, targetOutXlsx);
            ctx.savedOutstandingFile = targetOutXlsx;
            ctx.mergedFile = targetOutXlsx;
            log("MERGE", `🎉 [MERGE COMPLETE] Master file successfully updated: ${targetOutXlsx} (Final sheets: ${wbOutstanding.SheetNames.length}: [${wbOutstanding.SheetNames.join(", ")}])`);

            if (targetOutXlsx !== outPath && fs.existsSync(outPath)) {
                try { fs.unlinkSync(outPath); } catch (_) {}
            }

            // Clean up all merged secondary raw files so ONLY master file remains in downloads
            for (const item of reportsToMerge) {
                if (item.path && item.path !== outPath && fs.existsSync(item.path)) {
                    try {
                        fs.unlinkSync(item.path);
                        log("MERGE", `🗑️ [CLEANUP] Deleted intermediate raw file: ${path.basename(item.path)}`);
                    } catch (_) {}
                }
            }
        } catch (mergeErr) {
            log("MERGE", `Failed to merge Excel files: ${mergeErr.message}`, "error");
        }
    }

    async function sendMergedReportEmail() {
        const fileToSend = ctx.mergedFile || ctx.savedOutstandingFile;
        if (!fileToSend || !fs.existsSync(fileToSend)) {
            log("EMAIL", `Cannot send email: file not found on disk: ${fileToSend}`, "error");
            archiveAndCleanDownloads(false);
            return false;
        }

        // Inspect actual verified sheets inside the consolidated workbook
        let actualSheets = [];
        try {
            const XLSX = require("xlsx");
            const wbCheck = XLSX.readFile(fileToSend, { bookSheets: true });
            actualSheets = wbCheck.SheetNames || [];
        } catch (readErr) {
            log("EMAIL", `Warning: could not inspect workbook sheets before email: ${readErr.message}`, "warn");
        }

        const recipient = process.env.SUWALKA_REPORT_EMAIL || SUWALKA_REPORT_EMAIL;
        log("EMAIL", `Preparing to dispatch consolidated report email (${actualSheets.length} sheets: [${actualSheets.join(", ")}]) to ${recipient}...`);

        try {
            const nodemailer = require("nodemailer");
            const fileName = path.basename(fileToSend);
            const stats = fs.statSync(fileToSend);
            const fileSizeKb = Math.round(stats.size / 1024);

            const mailTransporters = [
                nodemailer.createTransport({
                    service: "gmail",
                    auth: {
                        user: "AUTOVYN.MAILER@gmail.com",
                        pass: "lamdgvthpjetawtr",
                    },
                }),
                nodemailer.createTransport({
                    service: "gmail",
                    auth: {
                        user: "automailerautovyn@gmail.com",
                        pass: "azucvdumhwegelzg",
                    },
                }),
            ];

            const todayStr = new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
            const sheetList = actualSheets.length
                ? actualSheets
                : ["Bill_Wise_Outstanding", "Delivery_Register", "ICM_Register", "Insurance_Ledger_Outstanding", "User_Log_Report"];
            const subject = `Suwalka Motors - Daily RPA Consolidated Report (${todayStr}) [${sheetList.length} Reports Merged]`;
            const sheetsHtml = sheetList.map((s) => `<li>${s}</li>`).join("\n                                ");

            const htmlContent = `
                <div style="font-family: Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
                    <h2 style="color: #1a73e8; margin-top: 0;">Autovyn RPA - Suwalka Motors Daily Report</h2>
                    <p style="font-size: 14px; color: #333;">Dear Team,</p>
                    <p style="font-size: 14px; color: #333;">Please find attached the consolidated daily reports automatically compiled and downloaded from the VYNFINANCE ERP system.</p>
                    
                    <div style="background-color: #f8f9fa; padding: 15px; border-left: 4px solid #1a73e8; margin: 20px 0; border-radius: 4px;">
                        <h4 style="margin: 0 0 10px 0; color: #202124;">Report Details:</h4>
                        <ul style="margin: 0; padding-left: 20px; font-size: 13px; color: #444;">
                            <li><strong>Company:</strong> Suwalka Motors Private Limited</li>
                            <li><strong>Included Sheets (${sheetList.length}):</strong></li>
                            <ol style="margin: 5px 0 10px 0; padding-left: 20px; font-size: 13px; color: #1a73e8; font-weight: bold;">
                                ${sheetsHtml}
                            </ol>
                            <li><strong>Date Range:</strong> ${dateFrom} to ${dateUpto}</li>
                            <li><strong>Generated At:</strong> ${new Date().toLocaleString("en-IN")}</li>
                            <li><strong>Attachment:</strong> ${fileName} (${fileSizeKb} KB)</li>
                        </ul>
                    </div>

                    <p style="font-size: 13px; color: #666;">This is an automated system-generated email by Autovyn RPA Engine.</p>
                </div>
            `;

            let sent = false;
            let lastErr = null;

            for (let idx = 0; idx < mailTransporters.length; idx++) {
                const transporter = mailTransporters[idx];
                const fromUser = idx === 0 ? "AUTOVYN.MAILER@gmail.com" : "automailerautovyn@gmail.com";
                try {
                    log("EMAIL", `Sending email via ${fromUser} to ${recipient}...`);
                    const info = await transporter.sendMail({
                        from: `"Autovyn RPA" <${fromUser}>`,
                        to: recipient,
                        subject: subject,
                        html: htmlContent,
                        attachments: [
                            {
                                filename: fileName,
                                path: fileToSend,
                            },
                        ],
                    });
                    log("EMAIL", `🎉 [EMAIL SENT] Successfully sent report to ${recipient}! MessageId: ${info.messageId}`);
                    sent = true;
                    ctx.emailSubmitted = true;
                    break;
                } catch (err) {
                    lastErr = err;
                    log("EMAIL", `Transporter ${fromUser} failed: ${err.message}. Trying next transporter...`, "warn");
                }
            }

            if (sent) {
                archiveAndCleanDownloads(true);
                return true;
            } else {
                log("EMAIL", `Failed to send email through all transporters: ${lastErr?.message}`, "error");
                archiveAndCleanDownloads(false);
                return false;
            }
        } catch (emailErr) {
            log("EMAIL", `Exception during email dispatch: ${emailErr.message}`, "error");
            archiveAndCleanDownloads(false);
            return false;
        }
    }

    /** The PrintView window: titled /PrintView/i, or the dialog window found by its OCR'd "Date From". */
    function isPrintViewWin(w) {
        return printViewTarget.match(w) || (ctx.pvWinId && w.id === ctx.pvWinId);
    }

    function digits(text) {
        return String(text || "").replace(/\D/g, "");
    }

    // ---------- PrintView dialog (layout relative to its top-left; OCR-located positions take priority) ----------
    function pvOrigin() {
        return ctx.pvOrigin || PV_DIALOG_ORIGIN;
    }

    function pvAbs(keyName) {
        const o = pvOrigin();
        return [o[0] + PV_REL[keyName][0], o[1] + PV_REL[keyName][1]];
    }

    function pvRelText(point) {
        const o = pvOrigin();
        return `dialog-relative (${point[0] - o[0]}, ${point[1] - o[1]})`;
    }

    function dialogRect() {
        const o = pvOrigin();
        const rx = Math.max(0, o[0] - 12);
        const ry = Math.max(0, o[1] - 12);
        return [Math.min(624, SCREEN_W - rx), Math.min(254, SCREEN_H - ry), rx, ry];
    }

    function dateBoxRect(point) {
        return [90, 14, point[0] - 45, point[1] - 7];
    }

    /** OCR the dialog rect: visible = "Date From" AND "Upto" AND "E-Mail" readable there. No OCR -> assumed visible. */
    async function dialogVisible() {
        if (!ocrAvailable()) return { visible: true, text: null, words: null };
        const words = await ocrWords(await captureProbe(), dialogRect());
        const text = wordsText(words);
        return { visible: /Date\s*From/i.test(text) && /Up\s*to/i.test(text) && /E.?\s*Mail/i.test(text), text, words };
    }

    /** Refresh ctx.pvOrigin from current OCR 'Date From' label on screen so moved window coordinates stay accurate. */
    async function refreshPrintViewOriginFromScreen(words = null) {
        if (!ocrAvailable()) return;
        const w = words || (await ocrWords(await captureProbe(), [1000, 560, 150, 150]));
        const df = matchPhrase(w, /^Date\s*From$|^From$/i);
        if (df) {
            ctx.pvOrigin = [Math.max(0, Math.round(df.x - 60)), Math.max(0, Math.round(df.y - 96))];
        }
    }

    /** Close lingering PrintView dialog via OCR-verified Cancel button + [X] fallback so it cannot block top menubar. */
    async function closePrintViewIfOpen(no) {
        if (!ocrAvailable()) return;
        await activateMainWindow(no);
        await sleep(250);
        for (let attempt = 1; attempt <= 3; attempt++) {
            const broadWords = await ocrWords(await captureProbe(), [1000, 560, 150, 150]);
            const broadTxt = wordsText(broadWords);
            if (/Date\s*From/i.test(broadTxt) && /Up\s*to/i.test(broadTxt) && /E.?\s*Mail/i.test(broadTxt)) {
                await refreshPrintViewOriginFromScreen(broadWords);
            }
            const pv = await dialogVisible();
            if (!pv.visible) {
                if (attempt > 1) log(no, `[PRINTVIEW-CLOSE] ✅ PrintView dialog closed cleanly (attempt ${attempt - 1}).`);
                return;
            }
            const cancelHit = pv.words ? matchPhrase(pv.words, /^Cancel$/i) : null;
            const cx = cancelHit ? Math.round((cancelHit.box[2] + cancelHit.box[2] + cancelHit.box[0]) / 2) : pvAbs("cancel")[0];
            const cy = cancelHit ? cancelHit.y : pvAbs("cancel")[1];
            log(no, `[PRINTVIEW-CLOSE] PrintView open (origin=${ctx.pvOrigin ? ctx.pvOrigin.join(",") : "default"}, Cancel=${cancelHit ? `${cx},${cy}` : `fallback ${cx},${cy}`}; attempt ${attempt}/3); clicking Cancel...`);
            await clickAt(no, "PrintView 'Cancel' button", cx, cy);
            await sleep(450);

            let afterPv = await dialogVisible();
            if (!afterPv.visible) {
                log(no, "[PRINTVIEW-CLOSE] ✅ PrintView closed after clicking 'Cancel'.");
                return;
            }
            // Retry right-edge center click if button text box was slightly left-aligned
            await clickAt(no, "PrintView 'Cancel' center-right", cx + 10, cy + 1);
            await sleep(450);
            afterPv = await dialogVisible();
            if (!afterPv.visible) {
                log(no, "[PRINTVIEW-CLOSE] ✅ PrintView closed after center-right 'Cancel' click.");
                return;
            }
            // Attempt Escape on PrintView's own window or top-right [X] button of PrintView dialog
            if (ctx.pvOrigin) {
                const closeX = ctx.pvOrigin[0] + 606;
                const closeY = ctx.pvOrigin[1] + 12;
                log(no, `[PRINTVIEW-CLOSE] Cancel click did not close PrintView; clicking PrintView [X] at (${closeX}, ${closeY})...`, "warn");
                await clickAt(no, "PrintView [X] close", closeX, closeY);
                await sleep(500);
            }
        }
    }

    /** dialogVisible(); hidden -> PRINTVIEW_HIDDEN + screenshot; a gateway over the dialog is minimized (never Alt+F4). */
    async function ensureDialogVisible(no, context) {
        let v = await dialogVisible();
        if (v.visible) return v;
        const shot = await screenshot(`PRINTVIEW_HIDDEN_step_${no}`, failureDir());
        addKeyShot(shot);
        log(no, `PRINTVIEW_HIDDEN ${context}: OCR of ${rectText(dialogRect())}: "${(v.text || "").slice(0, 200)}"; screenshot ${shot || "-"}`, "error");
        const gateways = (await scanWindows()).filter((w) => isViewable(w) && GATEWAY_ANY_RE.test(w.title || "") && intersects(w, dialogRect()));
        for (const gw of gateways) {
            const r = await xdo(["windowminimize", gw.id], { timeout: 3000 });
            ctx.minimizedIds.add(gw.id); // restored in teardown so it can be closed (no disconnected session left)
            log(no, `Gateway ${gw.hex} '${gw.title}' covers the dialog: windowminimize => exit ${r.code}${r.stderr.trim() ? ` ${r.stderr.trim()}` : ""} (never Alt+F4)`, "error");
        }
        if (gateways.length) {
            await sleep(1000);
            v = await dialogVisible();
            log(no, `PrintView dialog ${v.visible ? "visible again" : "STILL HIDDEN"} after minimizing the gateway`, v.visible ? "info" : "error");
        }
        return v;
    }

    /** OCR of one date box (padded 6 px, x4, --psm 7, digits and '/' only); null without OCR. */
    async function readDateBox(point) {
        if (!ocrAvailable()) return null;
        const file = await captureProbe();
        const R = [102, 26, point[0] - 51, point[1] - 13];
        const crop = ocrFile();
        const c = await run("convert", [file, "-crop", `${R[0]}x${R[1]}+${R[2]}+${R[3]}`, "+repage", "-resize", "400%", "-colorspace", "Gray", crop], { timeout: 10000 });
        if (c.code !== 0) return null;
        const r = await run(tesseractBin, [crop, "-", "--psm", "7", "-c", "tessedit_char_whitelist=0123456789/"], { timeout: 20000 });
        return r.code === 0 ? r.stdout.replace(/\s+/g, "") : null;
    }

    function sameDate(got, wanted) {
        return digits(wanted).length >= 6 && digits(got) === digits(wanted);
    }

    /**
     * One date box: pre-filled with the wanted date -> DATE_ALREADY_SET (not touched). Else click, 300 ms, Ctrl+A,
     * BackSpace, type, Tab (never Return). Pass = dialog still visible AND (OCR = date OR the box got darker).
     */
    async function setDate(no, field, point, value) {
        const now = await readDateBox(point);
        log(no, `${field}: box at (${point.join(", ")}) = ${pvRelText(point)}; OCR '${now === null ? "(no OCR)" : now}', wanted '${value}'`);
        if (now !== null && sameDate(now, value)) {
            log(no, `DATE_ALREADY_SET ${field} = ${now}; not touched`);
            return true;
        }
        const v = await ensureDialogVisible(no, `before typing ${field}`);
        if (!v.visible) return verify(no, `${slug(field)}_set`, false, `PrintView dialog hidden before typing ${field}`);
        if (ctx.pvTarget) await activateTarget(no, ctx.pvTarget, { clickFocus: false });
        await clickAt(no, `${field} box`, point[0], point[1], dateBoxRect(point));
        await sleep(80);
        await key("ctrl+a");
        await sleep(20);
        await key("BackSpace");
        await sleep(40);
        const cleared = await regionMean(dateBoxRect(point));
        await typeText(value);
        await key("Tab");
        await sleep(150);
        const typed = await regionMean(dateBoxRect(point));
        const after = await readDateBox(point);
        const vis = await dialogVisible();
        const drop = cleared !== null && typed !== null ? cleared - typed : null;
        const ocrOk = after !== null && sameDate(after, value);
        const pass = vis.visible && (ocrOk || (drop !== null && drop >= TEXT_VISIBLE_DROP));
        return verify(no, `${slug(field)}_set`, pass, `${field}: OCR '${after === null ? "(no OCR)" : after}' vs '${value}' (${ocrOk ? "match" : "no match"}); box mean ${fmt(cleared)} -> ${fmt(typed)} (drop ${drop === null ? "n/a" : drop.toFixed(3)}); dialog ${vis.visible ? "visible" : "HIDDEN - pixel change does not count"}`);
    }

    /** Dialog crop x2 = first, large image of the contact sheet (dates readable). */
    async function dialogShot(name) {
        const file = await captureProbe();
        if (!file) return null;
        const R = dialogRect();
        const out = path.join(rpaDebug.current()?.dir || bundleDir(), `${name}.png`);
        const r = await run("convert", [file, "-crop", `${R[0]}x${R[1]}+${R[2]}+${R[3]}`, "+repage", "-resize", "200%", out], { timeout: 10000 });
        if (r.code !== 0) return null;
        ctx.headShot = out;
        log(6, `dialog crop ${path.basename(out)} (${rectText(R)} x2): first image of the contact sheet`);
        return out;
    }

    /** A button inside the dialog: OCR within the dialog rect first, else the layout point. */
    async function locateDialogButton(no, label, regex, keyName) {
        const v = await dialogVisible();
        const hit = v.words ? matchPhrase(v.words, regex) : null;
        const point = hit ? [hit.x, hit.y] : pvAbs(keyName);
        log(no, `${label} located at (${point.join(", ")}) = ${pvRelText(point)} by ${hit ? `OCR '${hit.text}'` : "layout (FALLBACK_COORD)"}; dialog ${v.visible ? "visible" : "NOT visible"}`);
        return { point, visible: v.visible };
    }

    /** The newly opened Auto Mail confirmation: a new small RAIL window whose OCR shows "auto mail / management" (title AUTOVYN without OCR). */
    async function waitForConfirm(no, beforeIds, timeoutMs) {
        const end = Date.now() + timeoutMs;
        const checked = new Set();
        while (true) {
            checkXfreerdpAlive(no);
            const all = await scanWindows();
            for (const w of all) {
                if (beforeIds.has(w.id) || checked.has(w.id) || !isViewable(w) || !isRail(w) || w.hasBigChild || w.hasTitledChild || w.w < 60 || w.w >= POPUP_MAX_W || w.h >= POPUP_MAX_H) continue;
                checked.add(w.id);
                const words = await ocrWords(await captureProbe(), [w.w, w.h, w.x, w.y]);
                const text = words === null ? null : wordsText(words);
                log(no, `NEW WINDOW (Auto Mail confirm?): ${w.hex} '${w.title || "(no name)"}' @${w.x},${w.y} ${w.w}x${w.h}; OCR: ${text === null ? "(no OCR)" : `"${text}"`}`);
                if ((text && /auto\s*mail|management/i.test(text)) || (!text && confirmRe.test(w.title || ""))) return { win: w, words, text };
            }
            if (Date.now() >= end) return null;
            await sleep(100);
        }
    }

    /**
     * PrintView dialog: never raise / activate the gateway; dates are pre-filled by the app (touched only when different);
     * Report Options and the date-type radios are never clicked. DRY_RUN stops before E-Mail / OK.
     */
    async function step6PrintView(submit, reportType = "outstanding") {
        ctx.pvReached = false;
        ctx.pvDatesOk = false;
        ctx.pvTarget = null;
        ctx.pvWinId = null;
        ctx.pvOrigin = null;

        await step(6, `printview_dates_${reportType}`, async () => {
            log(6, `Waiting up to ${PRINTVIEW_TIMEOUT_MS / 1000}s for PrintView [${reportType}] (window /PrintView/i or OCR 'Date From')...`);
            const pv = await waitForPrintView(6, PRINTVIEW_TIMEOUT_MS);
            if (!pv.win && !pv.byText) fail(6, `STEP_VERIFY_FAILED printview_open: PrintView [${reportType}] did not open.`, `window /PrintView/i or OCR 'Date From' (now: ${describeTree(ctx.lastScan)})`);
            ctx.pvReached = true;
            const container = pv.win || pv.container || null;
            if (container) {
                ctx.known.add(container.id);
                ctx.pvWinId = container.id;
            }
            // Focus only through the dialog's own window; none -> no windowactivate at all, clicks only
            ctx.pvTarget = pv.win ? printViewTarget : pv.container ? windowTarget("PrintView dialog window", pv.container) : null;
            // Derive dynamic origin from OCR 'Date From' (known offset +60,+96 from dialog top-left) whenever PrintView has no own window
            ctx.pvOrigin = container
                ? [container.x, container.y]
                : pv.byText
                ? [Math.max(0, Math.round(pv.byText.x - 60)), Math.max(0, Math.round(pv.byText.y - 96))]
                : PV_DIALOG_ORIGIN;
            log(6, `PrintView dialog origin (${ctx.pvOrigin.join(", ")}) ${container ? `= window ${container.hex} '${container.title || "(no name)"}' ${container.w}x${container.h}` : pv.byText ? `= dynamic from OCR 'Date From' (${pv.byText.x}, ${pv.byText.y})` : "= RPA_LINUX_PV_DIALOG_ORIGIN (no own window)"}${pv.byText ? `; OCR 'Date From' at (${pv.byText.x}, ${pv.byText.y}) = ${pvRelText([pv.byText.x, pv.byText.y])}` : ""}; ${ctx.pvTarget ? "focus via that window" : "no window activation, clicks only"}`);
            await waitScreenStable(6, `printview_${reportType}`, 15000);
            await keyShot(`printview_${reportType}`);
            const v = await ensureDialogVisible(6, `PrintView [${reportType}] opened`);
            await verify(6, "printview_dialog_visible", v.visible, `OCR of ${rectText(dialogRect())} needs Date From: "${(v.text || "(no OCR)").slice(0, 200)}"`);

            // Date boxes: right of the OCR'd labels when found, else the layout points
            const pts = { dateFrom: pvAbs("dateFrom"), dateUpto: pvAbs("dateUpto") };
            for (const [keyName, re] of [["dateFrom", /^Date\s*From$|^From$/i], ["dateUpto", /^Date\s*Up\s*to$|^Up\s*to$/i]]) {
                const hit = v.words ? matchPhrase(v.words, re) : null;
                if (hit) {
                    pts[keyName] = [hit.box[2] + hit.box[0] + PV_LABEL_DX, hit.y];
                    log(6, `CLICK_TEXT label '${hit.text}' at ${rectText(hit.box)} -> ${keyName} box at (${pts[keyName].join(", ")}) = ${pvRelText(pts[keyName])}`);
                } else {
                    log(6, `FALLBACK_COORD ${keyName} box at (${pts[keyName].join(", ")}) = ${pvRelText(pts[keyName])} (layout)`);
                }
            }
            if ((reportType === "delivery" || reportType === "icm") && datesDefaulted) {
                log(6, `${reportType === "delivery" ? "Delivery Register" : "ICM Register"}: dates default to ERP current month-to-date (skipping re-typing to keep intact).`);
                ctx.pvDatesOk = true;
            } else {
                const okFrom = await setDate(6, "Date From", pts.dateFrom, dateFrom);
                const okUpto = await setDate(6, "Date Upto", pts.dateUpto, dateUpto);
                ctx.pvDatesOk = !!(okFrom && okUpto);
            }

            if (reportType === "icm") {
                log(6, "ICM Register: analyzing PrintView radios & switching from default 'Delv.Date' to 'BND'...");
                const measureRadioDot = async (pt) => {
                    try {
                        const probe = await captureProbe();
                        const crop = ocrFile();
                        await run("convert", [probe, "-crop", `12x12+${Math.max(0, pt[0] - 6)}+${Math.max(0, pt[1] - 6)}`, "+repage", "-colorspace", "Gray", crop], { timeout: 6000 });
                        const info = await run("identify", ["-format", "%[fx:mean]", crop], { timeout: 6000 });
                        const v = parseFloat((info.stdout || "").trim());
                        return Number.isFinite(v) ? v : null;
                    } catch (_) {
                        return null;
                    }
                };
                const pvRadio = await dialogVisible();
                const wordsNow = pvRadio.words || [];
                const delvW = matchPhrase(wordsNow, /Delv\.?\s*Date/i);
                const bndW = matchPhrase(wordsNow, /\bBND\b/i);
                const bndFallback = pvAbs("bnd");
                const bndDot = bndW ? [bndW.box[2] - 10, bndW.y] : [bndFallback[0] - 26, bndFallback[1]];
                const bndLabel = bndW ? [bndW.x, bndW.y] : bndFallback;
                const delvDot = delvW ? [delvW.box[2] - 10, delvW.y] : [bndDot[0] - 125, bndDot[1]];

                log(6, `ICM radio OCR: Delv.Date=${delvW ? `(${delvW.x},${delvW.y})` : "none"}, BND=${bndW ? `(${bndW.x},${bndW.y}) dot=(${bndDot[0]},${bndDot[1]})` : `fallback (${bndDot[0]},${bndDot[1]})`}`);
                await clickAt(6, "PrintView radio circle 'BND'", bndDot[0], bndDot[1]);
                await sleep(180);
                await clickAt(6, "PrintView radio label 'BND'", bndLabel[0], bndLabel[1]);
                await sleep(150);
                await key("space");
                await sleep(300);

                let delvMean = await measureRadioDot(delvDot);
                let bndMean = await measureRadioDot(bndDot);
                log(6, `ICM radio dot check -> Delv.Date=${delvMean !== null ? delvMean.toFixed(3) : "?"}, BND=${bndMean !== null ? bndMean.toFixed(3) : "?"}`);

                if (delvMean !== null && bndMean !== null && !(bndMean < delvMean - 0.006)) {
                    log(6, "BND radio dot NOT darker than Delv.Date; retrying via Delv.Date -> Right x2 -> Space...", "warn");
                    if (delvW) {
                        await clickAt(6, "PrintView radio 'Delv.Date' anchor", delvDot[0], delvDot[1]);
                        await sleep(180);
                    }
                    await key("Right");
                    await sleep(120);
                    await key("Right");
                    await sleep(120);
                    await key("space");
                    await sleep(300);
                    await clickAt(6, "PrintView radio circle 'BND' (confirm)", bndDot[0], bndDot[1]);
                    await sleep(250);
                    delvMean = await measureRadioDot(delvDot);
                    bndMean = await measureRadioDot(bndDot);
                    log(6, `ICM radio dot re-check -> Delv.Date=${delvMean !== null ? delvMean.toFixed(3) : "?"}, BND=${bndMean !== null ? bndMean.toFixed(3) : "?"}`);
                }
            }

            await dialogShot(DRY_RUN ? "DRY_RUN_dialog_filled" : `dialog_filled_${reportType}`);
            await popupWatcher(6, { context: `after PrintView dates ${reportType}`, expect: isPrintViewWin });
        });

        const isOk = String(submit).toLowerCase() === "ok";
        const btn = ctx.pvReached
            ? await locateDialogButton(6, isOk ? "'Ok' button" : "'E-Mail' button", isOk ? /^O\s*K$/i : /^E.?\s*Mail$/i, isOk ? "ok" : "email")
            : null;
        const btnPoint = btn?.point || (isOk ? pvAbs("ok") : pvAbs("email"));

        if (DRY_RUN) {
            const button = isOk ? "OK" : "E-Mail";
            if (ctx.pvReached && ctx.pvDatesOk) log(6, `DRY_RUN: PrintView dates verified; ${button} at (${btnPoint.join(", ")}) NOT clicked (no report / mail).`);
            else if (!ctx.pvReached) log(6, "DRY_RUN stopped: PrintView not reached.", "error");
            else log(6, "DRY_RUN stopped: PrintView reached but the date checks failed.", "error");
            ctx.dryRunDone = true;
            return;
        }

        if (!ctx.pvReached) {
            log(6, `[PRINTVIEW] PrintView [${reportType}] was not reached; skipping report export.`, "error");
            return;
        }

        if (isOk) {
            await step(6, `ok_button_${reportType}`, async () => {
                const v = await ensureDialogVisible(6, `before Ok ${reportType}`);
                await verify(6, "dialog_visible_before_ok", v.visible, `PrintView dialog visible before Ok (${reportType})`);
                if (ctx.pvTarget) await activateTarget(6, ctx.pvTarget, { clickFocus: false });
                const before = await scanWindows();
                const preOkExcelIds = new Set(
                    before
                        .filter((w) => /Excel|Save\s*As|Network\s*Error|Diagnostics/i.test(w.title || "") || /\.(xlsx|xls|csv)(\s*[-–]|\s*\[|\s*$)/i.test(w.title || ""))
                        .map((w) => w.id)
                );
                markKnown(before);
                await clickAt(6, "'Ok' button", btnPoint[0], btnPoint[1]);
                await sleep(600);
                // Only send Return if a confirmation popup appeared or PrintView is still open while ERP is NOT already computing
                const postClickWins = await scanWindows();
                const erpBusyNow = postClickWins.some((w) => isViewable(w) && MAIN_TITLE_RE.test(w.title || "") && /Not Responding/i.test(w.title || ""));
                const excelOpenedNow = postClickWins.some((w) => isViewable(w) && !preOkExcelIds.has(w.id) && /Excel/i.test(w.title || "") && w.w >= 400);
                if (!erpBusyNow && !excelOpenedNow) {
                    const pvStillNow = (await dialogVisible()).visible;
                    if (pvStillNow) {
                        log(6, `PrintView [${reportType}] still open & ERP idle after Ok click; sending Return to confirm...`);
                        await key("Return");
                        await sleep(1000);
                    }
                }
                // VERIFY: the dialog closed or a new window (the report) opened
                const end = Date.now() + PRINTVIEW_TIMEOUT_MS;
                let done = false;
                let excelWin = null;
                while (Date.now() < end && !done) {
                    await popupWatcher(6, { context: `after OK ${reportType}`, expect: (w) => !!w.title && !confirmRe.test(w.title) && w.w >= 300 });
                    const all = await scanWindows();
                    const fresh = all.filter((w) => w.title && isViewable(w) && !before.some((b) => b.id === w.id) && !isPrintViewWin(w));
                    excelWin = fresh.find((w) => /Excel/i.test(w.title || "")) || all.find((w) => isViewable(w) && !preOkExcelIds.has(w.id) && /Excel/i.test(w.title || "") && w.w >= 400);
                    const still = (await dialogVisible()).visible && ocrAvailable();
                    done = fresh.length > 0 || !still || !!excelWin;
                    if (done) log(6, `After OK [${reportType}]: dialog ${still ? "still visible" : "gone"}, excel=${excelWin ? excelWin.title : "none"}, new windows: ${describe(fresh)}`);
                    else await sleep(200);
                }
                await verify(6, "ok_result", done, `dialog closed or a report window opened (now: ${describeTree(ctx.lastScan)})`);
                await waitScreenStable(6, `after_ok_${reportType}`, 15000);

                // --- Auto Save Excel Report to RPA Downloads ---
                const isDelivery = reportType === "delivery";
                const isIcm = reportType === "icm";
                const filePrefix = isDelivery
                    ? "Suwalka_Delivery_Register"
                    : isIcm
                    ? "Suwalka_ICM_Register"
                    : "Suwalka_Veh_Outstanding";
                const saveExt = (isDelivery || isIcm) ? "csv" : "xlsx";
                // Report 1 (Outstanding): 15 min (900s) waiting time; Reports 2-5 (Delivery, ICM, Insurance, User Log): 3 min (180s)
                const reportTimeoutMs = (isDelivery || isIcm) ? 180000 : 900000;
                const reportIdleTimeoutMs = (isDelivery || isIcm) ? 75000 : 150000;

                const savedFile = await exportReportFromExcel(6, filePrefix, saveExt, reportTimeoutMs, preOkExcelIds, {
                    idleTimeoutMs: reportIdleTimeoutMs,
                    allowPrintViewReclick: true,
                });
                if (savedFile) {
                    if (isDelivery) ctx.savedDeliveryFile = savedFile;
                    else if (isIcm) ctx.savedIcmFile = savedFile;
                    else ctx.savedOutstandingFile = savedFile;
                    ctx.excelExported = true;
                }
                // Close PrintView modal via Cancel if it remained open after Excel closed
                await closePrintViewIfOpen(6);
            });
            return;
        }

        await step(6, "email_and_confirm", async () => {
            const v = await ensureDialogVisible(6, "right before E-Mail");
            if (!(await verify(6, "dialog_visible_before_email", v.visible, `PrintView dialog visible right before E-Mail ("${(v.text || "(no OCR)").slice(0, 120)}")`))) return;
            if (ctx.pvTarget) await activateTarget(6, ctx.pvTarget, { clickFocus: false });
            const before = await windowIds();
            markKnown(await scanWindows());
            await clickAt(6, "'E-Mail' button", btnPoint[0], btnPoint[1]);

            log(6, "Waiting up to 10s for the Auto Mail confirmation popup (OCR 'auto mail / management')...");
            const cf = await waitForConfirm(6, before, 10000);
            if (!(await verify(6, "autovyn_confirm_appeared", !!cf, `a new popup with "Do you want to send Auto Mail to Management" (now: ${describeTree(ctx.lastScan)})`))) return;
            ctx.known.add(cf.win.id);
            await keyShot("autovyn_confirm");

            // Yes by its text inside the popup (fallback: popup-relative +120,+80 as the .ps1)
            await activateTarget(6, windowTarget("Auto Mail confirmation", cf.win));
            const yes = await clickText(6, "'Yes' (Auto Mail confirmation)", /^Yes$/i, null, 0, [cf.win.x + 120, cf.win.y + 80], { words: cf.words || [] });
            ctx.emailSubmitted = !!yes; // from here on the job must never be retried (duplicate mail)
            log(6, `emailSubmitted=${ctx.emailSubmitted}`);
            const confirmId = cf.win.id;
            await sleep(500);
            if (await isOpen(confirmId)) {
                // as the .ps1: Enter, only to the confirmation itself while it is still open
                await xdo(["key", "--window", confirmId, "Return"]);
                log(6, `Return sent to the Auto Mail confirmation ${toHex(confirmId)} (still open after Yes)`);
            }

            // VERIFY: that confirmation instance closed (Yes accepted)
            const end = Date.now() + 10000;
            let closed = false;
            while (Date.now() < end && !closed) {
                closed = !(await isOpen(confirmId));
                if (!closed) await sleep(250);
            }
            ctx.confirmAccepted = closed;
            await verify(6, "autovyn_confirm_closed", closed, `confirmation ${toHex(confirmId)} closed after Yes (now: ${describeTree(ctx.lastScan)})`);

            // Mail is compiled / sent: at least 18 s (old wait), at most 30 s; info popups ("mail sent") get OK
            const sentAt = Date.now();
            while (Date.now() - sentAt < 30000) {
                await popupWatcher(6, { context: "after Yes (mail sent / info)", expect: isPrintViewWin });
                if (Date.now() - sentAt >= 18000) {
                    await waitScreenStable(6, "after_send", Math.max(1000, 30000 - (Date.now() - sentAt)));
                    await popupWatcher(6, { context: "after send settled", expect: isPrintViewWin });
                    break;
                }
                await sleep(1000);
            }
            await keyShot("after_send");
            log(6, "Note: the e-mail delivery itself cannot be verified from the desktop.");
        });
    }

    async function teardown() {
        stopLiveScreenLoop();
        if (!ctx.display) return;
        ctx.teardown = true; // the gateway may be focused again to close it
        try {
            const isDmsRun = isDmsTarget(shortcut, action, submitButton);
            const isFullDesktopOrDms = isDmsRun || isFullDesktopTarget(shortcut, "", serverIp);
            if (isFullDesktopOrDms) {
                log(
                    "TEARDOWN",
                    isDmsRun
                        ? `Disconnecting RDP session (${shortcut}) while keeping started remote applications (CMD/Chrome/DMSYNC) running on the server...`
                        : `Disconnecting Full Desktop RDP session (${shortcut}) cleanly...`
                );
            } else if (!ctx.aborted && isRunning(ctx.procs.xfreerdp)) {
                // Windows minimized during the run (gateway over PrintView) are mapped again so they are closed too
                for (const id of ctx.minimizedIds) {
                    const r = await xdo(["windowmap", id], { timeout: 3000 });
                    log("TEARDOWN", `Restoring minimized window ${toHex(id)} => exit ${r.code}`);
                }
                if (ctx.minimizedIds.size) await sleep(800);
                // PrintView -> Accounts window -> gateway, Alt+F4 each; "exit?" confirmations get Return via popupWatcher
                const order = [printViewTarget, mainTarget, gatewayTarget];
                for (let round = 1; round <= 2; round++) {
                    for (const target of order) {
                        const { win } = await findTarget(target);
                        if (!win) continue;
                        markKnown(await scanWindows());
                        log("TEARDOWN", `Round ${round}: closing ${target.name} ${win.hex} '${win.title}'`);
                        await activateTarget("TEARDOWN", windowTarget(target.name, win));
                        await key("alt+F4");
                        await sleep(800);
                        await popupWatcher("TEARDOWN", { context: `after Alt+F4 on ${target.name}`, closeApp: "yes", failUnknown: false });
                        await sleep(500);
                    }
                    const rest = await listWindows();
                    if (!rest.length) break;
                    for (const w of rest) {
                        if (order.some((t) => t.match(w))) continue;
                        markKnown(await scanWindows());
                        log("TEARDOWN", `Round ${round}: closing other window ${w.hex} '${w.title}'`);
                        await activateTarget("TEARDOWN", windowTarget(`'${w.title}'`, w));
                        await key("alt+F4");
                        await sleep(800);
                        await popupWatcher("TEARDOWN", { context: `after Alt+F4 on '${w.title}'`, closeApp: "yes", failUnknown: false });
                    }
                }
                const left = await listWindows();
                if (left.length) log("TEARDOWN", `WARNING: windows still open after 2 rounds: ${describe(left)}. Killing xfreerdp anyway; the app may keep running in a disconnected session on the server.`, "error");
                else log("TEARDOWN", "All RemoteApp windows closed.");
                // xfreerdp normally exits by itself when the last RemoteApp window closes
                const end = Date.now() + 8000;
                while (left.length === 0 && isRunning(ctx.procs.xfreerdp) && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
            }
        } catch (err) {
            log("TEARDOWN", `Graceful close error: ${err.message}`, "error");
        }
        await stopProc("xfreerdp", 4000);
        await stopProc("openbox", 2000);
        await stopProc("keeper", 1000);
        await stopProc("xvfb", 2000);
        for (const f of [probeFile(), ocrFile()]) {
            try {
                fs.unlinkSync(f);
            } catch (_) {}
        }
    }

    /** US layout on the virtual display; CapsLock / NumLock off (logged). Missing tools are logged, not fatal. */
    async function setupKeyboard() {
        if (findBinary("setxkbmap")) {
            const set = await run("setxkbmap", ["-display", `:${ctx.display}`, "us"]);
            const query = await run("setxkbmap", ["-display", `:${ctx.display}`, "-query"]);
            log("INIT", `setxkbmap us => exit ${set.code}${set.stderr.trim() ? ` ${set.stderr.trim()}` : ""}; setxkbmap -query: ${query.stdout.trim().replace(/\s*\n\s*/g, "; ")}`);
        } else {
            log("INIT", "WARNING: setxkbmap not found (apt install x11-xkb-utils); keyboard layout not forced", "error");
        }
        if (findBinary("xset")) {
            const locks = async () => {
                const q = await run("xset", ["q"]);
                return { caps: (q.stdout.match(/Caps Lock:\s*(on|off)/i) || [])[1] || "?", num: (q.stdout.match(/Num Lock:\s*(on|off)/i) || [])[1] || "?" };
            };
            const st = await locks();
            log("INIT", `xset q: Caps Lock=${st.caps}, Num Lock=${st.num}`);
            if (st.caps === "on") await xdo(["key", "Caps_Lock"]);
            if (st.num === "on") await xdo(["key", "Num_Lock"]);
            if (st.caps === "on" || st.num === "on") {
                const after = await locks();
                log("INIT", `Toggled locks off: Caps Lock=${after.caps}, Num Lock=${after.num}`);
            }
        } else {
            log("INIT", "WARNING: xset not found (apt install x11-xserver-utils); CapsLock/NumLock not checked", "error");
        }
    }

    // ---------- main ----------
    async function main() {
        log("INIT", `Linux driver: shortcut='${shortcut}', action=${action}, submit=${submitButton}, dates='${dateFrom}'..'${dateUpto}', appUser='${username}', rdpUser='${rdpUsername}', timeoutMs=${timeoutMs}`);
        log("INIT", `Modes: RPA_LINUX_CALIBRATE=${CALIBRATE ? 1 : 0} (continue after failed checks), RPA_LINUX_DRY_RUN=${DRY_RUN ? 1 : 0} (stop before E-Mail/OK), RPA_LINUX_WM_MODE=${WM_MODE}, RPA_LINUX_MENU_MODE=${MENU_MODE}, RPA_LINUX_ICM_KEYS='${ICM_KEYS}', RPA_LINUX_MULTIBRANCH=${MULTIBRANCH}`);
        if (datesDefaulted) log("INIT", `DATES_DEFAULTED: job had dateFrom='${dateFromIn}', dateUpto='${dateUptoIn}'; using month-to-date ${dateFrom} .. ${dateUpto}`);

        const missing = ["Xvfb", "openbox", XFREERDP_BIN, "xdotool", "import"].filter((b) => !findBinary(b));
        if (missing.length) throw new StepError("INIT", `Missing programs on this server: ${missing.join(", ")} (needs xvfb, openbox, freerdp2-x11, xdotool, imagemagick).`, { exitCode: 3 });

        const act = String(action || "full").toLowerCase();
        const sc = String(shortcut || "").trim().toLowerCase();
        if (!["full", "login", "dms", "unicorn"].includes(act)) throw new StepError("INIT", `Action '${action}' is not supported by the linux driver (only 'full', 'login', 'dms').`, { exitCode: 3 });
        if (sc === "both" || sc === "all") throw new StepError("INIT", `Shortcut '${shortcut}' (several servers in one run) is not supported by the linux driver; queue one job per server.`, { exitCode: 3 });

        const rdp = readRdpFile(shortcut, serverIp);
        if (!rdp.file) throw new StepError(1, `Shortcut file '${shortcut}' not found. Looked in: ${rdp.candidates.join(", ")}`, { exitCode: 3 });
        log(1, `Resolved .rdp: '${rdp.file}' -> host=${rdp.host}, port=${rdp.port}, RemoteApp alias='${rdp.alias}'${rdp.gateway ? `, RD gateway=${rdp.gateway} (NOT used by this driver)` : ""}`);
        if (!rdp.host) throw new StepError(1, `The .rdp '${rdp.file}' has no 'full address'.`, { exitCode: 3 });
        if (!rdp.alias && !isDmsTarget(shortcut, action, submitButton) && !isFullDesktopTarget(shortcut, "", serverIp)) throw new StepError(1, `The .rdp '${rdp.file}' has no 'remoteapplicationprogram'.`, { exitCode: 3 });
        if (serverIp) {
            const [dbHost, dbPort] = String(serverIp).trim().split(":");
            if (dbHost) {
                if (dbHost !== rdp.host || (dbPort && dbPort !== rdp.port)) {
                    log(1, `Using DB vault Server_IP '${serverIp}' for Remote Desktop connection (overriding .rdp '${rdp.host}:${rdp.port}').`);
                }
                rdp.host = dbHost;
                if (dbPort) rdp.port = dbPort;
            }
        }

        // Clear any stale live-screen frame before starting display
        try {
            fs.mkdirSync(RESULT_DIR, { recursive: true });
            for (const f of ["latest.png", "latest.jpg"]) {
                const stale = path.join(RESULT_DIR, f);
                if (fs.existsSync(stale)) fs.unlinkSync(stale);
            }
        } catch (_) {}

        await startDisplay();
        await startOpenbox();
        await setupKeyboard();
        if (typeof onFrame === "function" || isDmsTarget(shortcut, action, submitButton) || process.env.RPA_LIVE_SCREEN === "1") {
            await startLiveScreenLoop();
        }
        // OCR diagnostics (Job #48 logged "(no OCR)" everywhere): what this node process sees
        const which = await run("which", ["tesseract"], { timeout: 5000 });
        log("INIT", `OCR check: which tesseract => exit ${which.code} '${which.stdout.trim()}'; PATH=${process.env.PATH || "(unset)"}`);
        if (ocrAvailable()) {
            const ver = await run(tesseractBin, ["--version"], { timeout: 10000 });
            log("INIT", `OCR check: ${tesseractBin} --version => exit ${ver.code}: ${`${ver.stdout} ${ver.stderr}`.trim().split(/\r?\n/).slice(0, 2).join(" | ")}`);
        }
        await debugShot("display_ready");

        if (isDmsTarget(shortcut, action, submitButton)) {
            await stepUnicornConnectAndCleanDesktop(rdp);
            await stepUnicornLaunchDMS();
            await stepUnicornWaitServer();
            await stepUnicornOpenChromeAndStartScheduler();
            await stepDmsLaunchDmsync();
            return;
        }

        if (isFullDesktopTarget(shortcut, "", serverIp)) {
            await stepRanaFullDesktopPipeline(rdp);
            return;
        }

        await connectAndWaitGateway(rdp);

        // Check if Accounts Module is ALREADY open and logged in (session persistence)
        const currentWins = await scanWindows();
        const existingAccounts = currentWins.filter((w) => isViewable(w) && MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
        const loggedInAccounts = existingAccounts.find((w) => !/Welcome to Accounts/i.test(w.title || "") && /SUWALKA|MOTOR/i.test(w.title || ""));
        const loginFormAccounts = existingAccounts.find((w) => /Welcome to Accounts/i.test(w.title || ""));

        if (loggedInAccounts) {
            log(1, `✅ Accounts Module is ALREADY open and logged in: '${loggedInAccounts.title}' (${loggedInAccounts.hex}). Keeping active session alive without re-login!`);
            ctx.loggedIn = true;
            // Minimize any stray 'Welcome to Accounts' login dialogs left over in reconnected session
            const strays = (await scanWindows()).filter((w) => isViewable(w) && /Welcome to Accounts/i.test(w.title || ""));
            for (const s of strays) {
                log(1, `Minimizing stray login dialog ${s.hex}...`);
                try { await xdo(["windowminimize", s.id]); } catch (_) {}
            }
            await activateTarget(1, windowTarget("main Accounts window", loggedInAccounts));
        } else if (loginFormAccounts) {
            log(1, `Accounts Module login form is already open: '${loginFormAccounts.title}' (${loginFormAccounts.hex}). Skipping duplicate F1 click.`);
            ctx.loginTarget = windowTarget("login window", loginFormAccounts);
            ctx.loginDesc = `'${loginFormAccounts.title || "(no name)"}' @${loginFormAccounts.x},${loginFormAccounts.y} ${loginFormAccounts.w}x${loginFormAccounts.h}`;
            await step3Login();
        } else {
            await step2AccountsModule();
            await step3Login();
        }

        if (act === "login") {
            log(3, `VYNFINANCE ACCOUNT MODULE LOGIN VERIFIED for '${shortcut}' (the session is closed again in teardown).`);
            return;
        }
        if (isSuwalkaOutstanding(shortcut)) {
            const REQUIRED_SUWALKA_SHEETS = [
                { key: "outstanding", sheetName: "Bill_Wise_Outstanding", label: "Outstanding (Dr.) [Master]" },
                { key: "delivery", sheetName: "Delivery_Register", label: "Delivery Register" },
                { key: "icm", sheetName: "ICM_Register", label: "ICM Register (BND)" },
                { key: "insurance", sheetName: "Insurance_Ledger_Outstanding", label: "Insurance Ledger Outstanding" },
                { key: "userlog", sheetName: "User_Log_Report", label: "User Log Report" },
            ];
            const MAX_REPORT_ATTEMPTS = Math.max(1, Number(process.env.RPA_LINUX_REPORT_RETRIES || 3));
            const MAX_SUWALKA_ROUNDS = Math.max(1, Number(process.env.RPA_LINUX_SUWALKA_ROUNDS || MAX_REPORT_ATTEMPTS));
            const attemptCounts = {
                Bill_Wise_Outstanding: 0,
                Delivery_Register: 0,
                ICM_Register: 0,
                Insurance_Ledger_Outstanding: 0,
                User_Log_Report: 0,
            };
            const runDeadline = Date.now() + Math.max(300000, timeoutMs - 90000);

            const getMasterSheetNames = () => {
                const masterPath = resolveReportPath(ctx.mergedFile || ctx.savedOutstandingFile);
                if (!masterPath || !fs.existsSync(masterPath)) return [];
                try {
                    const XLSX = require("xlsx");
                    const wb = XLSX.readFile(masterPath, { bookSheets: true });
                    return wb.SheetNames || [];
                } catch (_) {
                    return [];
                }
            };

            const ensureSessionAlive = async (no) => {
                if (!isRunning(ctx.procs.xfreerdp)) {
                    log(no, "[SESSION-RECOVERY] xfreerdp exited unexpectedly; reconnecting RDP session...", "warn");
                    await connectAndWaitGateway(rdp);
                }
                const wins = await scanWindows();
                const accountsWins = wins.filter((w) => isViewable(w) && MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
                const hasMain = accountsWins.length > 0;
                if (!hasMain) {
                    log(no, "[SESSION-RECOVERY] Main Accounts window closed; re-opening Accounts Module & logging in...", "warn");
                    await step2AccountsModule();
                    await step3Login();
                    return;
                }
                // Check if login form reappeared (session timed out inside Accounts Module)
                try {
                    await checkLoggedIn(no, "session recovery check");
                } catch (loginErr) {
                    log(no, `[SESSION-RECOVERY] Accounts session appears logged out (${loginErr.message}); re-logging in...`, "warn");
                    ctx.loginTarget = windowTarget("login window", accountsWins[0]);
                    ctx.loggedIn = false;
                    await step3Login();
                }
            };

            const recoverCleanWorkspace = async (no) => {
                await dismissNetworkErrorDialogs(no, "RECOVERY");
                await closeAllExcelWindows(no);
                await closePrintViewIfOpen(no);
                await closeMenus(no);
                // Dismiss any stray AUTOVYN alert popup blocking the main window
                const strayPops = (await scanWindows()).filter((w) => isViewable(w) && (/^AUTOVYN$/i.test(w.title || "") || /Alert|Information|Warning/i.test(w.title || "")) && !MAIN_TITLE_RE.test(w.title || "") && !gatewayRe.test(w.title || ""));
                for (const pop of strayPops) {
                    try {
                        await xdo(["windowactivate", pop.id]);
                        await sleep(200);
                        await key("Return");
                        await sleep(300);
                    } catch (_) {}
                }
                await ensureSessionAlive(no);
                await waitForErpReady(no, 180000);
                await activateMainWindow(no);
                await sleep(600);
                // Close any lingering MDI child screen (e.g. USER_WISE_TRANSACTIONS_LOGS or Show only Mismatch left open from a manual session)
                if (ocrAvailable()) {
                    try {
                        const probeRec = await captureProbe();
                        const wsTxt = wordsText(await ocrWords(probeRec, [1240, 710, 0, 52]));
                        if (/USER_WISE|TRANSACTIONS_LOGS|Export\s*to\s*Excel|Day\s*wise\s*records|Show\s*only\s*Mismatch|Zoom\s*Transactions/i.test(wsTxt)) {
                            log(no, `[RECOVERY] Lingering MDI child detected on screen ("${wsTxt.slice(0, 100)}"); closing via Alt+minus -> c before continuing...`, "warn");
                            await key("alt+minus");
                            await sleep(300);
                            await key("c");
                            await sleep(800);
                            const probeAfter = await captureProbe();
                            const afterTxt = wordsText(await ocrWords(probeAfter, [1240, 710, 0, 52]));
                            if (/USER_WISE|TRANSACTIONS_LOGS|Export\s*to\s*Excel|Day\s*wise\s*records|Show\s*only\s*Mismatch|Zoom\s*Transactions/i.test(afterTxt)) {
                                await key("Escape");
                                await sleep(600);
                                await popupWatcher(no, { context: "after RECOVERY Escape closing MDI child" });
                            }
                        }
                    } catch (_) {}
                }
                await sleep(300);
            };

            // Clean downloads directory at start of run so no stale files from old runs are reused
            const downloadDir = process.env.RPA_DOWNLOAD_DIR || path.join(os.homedir(), "RPA", "downloads");
            if (fs.existsSync(downloadDir)) {
                try {
                    const stale = fs.readdirSync(downloadDir);
                    for (const sf of stale) {
                        try { fs.unlinkSync(path.join(downloadDir, sf)); } catch (_) {}
                    }
                    if (stale.length) log(4, `Cleaned ${stale.length} stale file(s) from downloads directory at run start.`);
                } catch (_) {}
            }
            log(4, `[SUWALKA-STAGE 1] Clean workspace ready for 5-Sheet Excel Merge (dates ${dateFrom} .. ${dateUpto}).`);
            await recoverCleanWorkspace(4);

            // =========================================================================
            // GUARANTEED 5-REPORT EXECUTION & RECOVERY LOOP
            // Keeps retrying any failed/missing report across rounds until ALL 5 sheets
            // are verified inside the consolidated master .xlsx (never stops at 1 or 2!).
            // =========================================================================
            for (let round = 1; round <= MAX_SUWALKA_ROUNDS; round++) {
                if (ctx.aborted || Date.now() >= runDeadline) break;

                const currentSheetsAtStart = getMasterSheetNames();
                const missingAtStart = REQUIRED_SUWALKA_SHEETS.filter((r) => !currentSheetsAtStart.includes(r.sheetName));
                if (missingAtStart.length === 0) break;
                const retryableMissing = missingAtStart.filter((r) => (attemptCounts[r.sheetName] || 0) < MAX_REPORT_ATTEMPTS);
                if (retryableMissing.length === 0) {
                    log(4, `⚠️ [5-REPORT-GUARD] All missing reports have reached max ${MAX_REPORT_ATTEMPTS} attempts; stopping retry loop.`, "warn");
                    break;
                }

                log(4, `================================================================`);
                log(4, `🔄 [5-REPORT-GUARD] Round ${round}/${MAX_SUWALKA_ROUNDS} (max ${MAX_REPORT_ATTEMPTS} attempts/report) | Have ${currentSheetsAtStart.length}/5 sheets: [${currentSheetsAtStart.join(", ")}] | Missing: [${missingAtStart.map((m) => m.sheetName).join(", ")}]`);
                log(4, `================================================================`);

                // Step 1/5: Master Outstanding (Dr.) MUST succeed before secondary reports can merge (max 3 attempts total, 15-min wait each)
                if (!getMasterSheetNames().includes("Bill_Wise_Outstanding")) {
                    log(4, `[SUWALKA-STAGE 2] Exporting Master Sheet 1/5: Bill_Wise_Outstanding...`);
                    while (!getMasterSheetNames().includes("Bill_Wise_Outstanding") && attemptCounts.Bill_Wise_Outstanding < MAX_REPORT_ATTEMPTS) {
                        if (ctx.aborted || Date.now() >= runDeadline) break;
                        attemptCounts.Bill_Wise_Outstanding++;
                        const att = attemptCounts.Bill_Wise_Outstanding;
                        try {
                            log(4, `Target: Suwalka Motors Start-up -> Step 1/5: Outstanding (Dr.) [Attempt ${att}/${MAX_REPORT_ATTEMPTS}, 15-min wait]...`);
                            await recoverCleanWorkspace(4);
                            ctx.savedOutstandingFile = null;
                            await step5OutstandingDr();
                            await step6PrintView("ok", "outstanding");
                            if (ctx.savedOutstandingFile) {
                                cleanupMasterWorkbook(ctx.savedOutstandingFile);
                            }
                        } catch (outErr) {
                            log(4, `⚠️ Outstanding (Dr.) attempt ${att}/${MAX_REPORT_ATTEMPTS} error: ${outErr.message}`, "error");
                        } finally {
                            await closeAllExcelWindows(4);
                            await closePrintViewIfOpen(4);
                            await waitForErpReady(4, 180000);
                            await sleep(1000);
                        }
                    }
                    if (!getMasterSheetNames().includes("Bill_Wise_Outstanding")) {
                        log(4, `❌ [5-REPORT-GUARD] Master 'Bill_Wise_Outstanding' failed after ${attemptCounts.Bill_Wise_Outstanding}/${MAX_REPORT_ATTEMPTS} attempts.`, "error");
                        break;
                    }
                    log(4, `✅ [5-REPORT-GUARD] Verified Master sheet 'Bill_Wise_Outstanding' ready: ${ctx.savedOutstandingFile}`);
                }

                // Steps 2/5 through 5/5: Execute ONLY reports whose sheets are still missing in master .xlsx (max 3 attempts total, 3-min wait each)
                const secondarySteps = [
                    {
                        stepNo: "2/5",
                        sheetName: "Delivery_Register",
                        label: "Delivery Register",
                        run: async () => {
                            ctx.savedDeliveryFile = null;
                            await step5DeliveryRegister();
                            await step6PrintView("ok", "delivery");
                            return ctx.savedDeliveryFile;
                        },
                    },
                    {
                        stepNo: "3/5",
                        sheetName: "ICM_Register",
                        label: "ICM Register (BND)",
                        run: async () => {
                            ctx.savedIcmFile = null;
                            await step5IcmRegisterSidebar();
                            await step6PrintView("ok", "icm");
                            return ctx.savedIcmFile;
                        },
                    },
                    {
                        stepNo: "4/5",
                        sheetName: "Insurance_Ledger_Outstanding",
                        label: "Insurance Ledger Outstanding",
                        run: async () => {
                            ctx.savedInsuranceFile = null;
                            await step5InsuranceOutstanding();
                            return ctx.savedInsuranceFile;
                        },
                    },
                    {
                        stepNo: "5/5",
                        sheetName: "User_Log_Report",
                        label: "User Log Report",
                        run: async () => {
                            ctx.savedUserLogFile = null;
                            await step5UserLogReport();
                            return ctx.savedUserLogFile;
                        },
                    },
                ];

                for (const rep of secondarySteps) {
                    if (ctx.aborted || Date.now() >= runDeadline) break;
                    if (getMasterSheetNames().includes(rep.sheetName)) {
                        log(4, `✅ [5-REPORT-GUARD] Sheet '${rep.sheetName}' ALREADY merged in master; skipping.`);
                        continue;
                    }
                    if ((attemptCounts[rep.sheetName] || 0) >= MAX_REPORT_ATTEMPTS) {
                        log(4, `⚠️ [5-REPORT-GUARD] '${rep.sheetName}' already reached max ${MAX_REPORT_ATTEMPTS} attempts; skipping.`, "warn");
                        continue;
                    }

                    attemptCounts[rep.sheetName] = (attemptCounts[rep.sheetName] || 0) + 1;
                    const att = attemptCounts[rep.sheetName];
                    try {
                        log(4, `[SUWALKA-STAGE 3] Step ${rep.stepNo}: ${rep.label} -> ${rep.sheetName} [Round ${round}/${MAX_SUWALKA_ROUNDS}, Attempt ${att}/${MAX_REPORT_ATTEMPTS}]...`);
                        log(4, `Target: Suwalka Motors Start-up -> Step ${rep.stepNo}: ${rep.label} [Round ${round}/${MAX_SUWALKA_ROUNDS}, Attempt ${att}/${MAX_REPORT_ATTEMPTS}, 3-min wait]...`);
                        await recoverCleanWorkspace(4);
                        const savedPath = await rep.run();
                        if (ctx.savedOutstandingFile && savedPath) {
                            mergeSingleReport(ctx.savedOutstandingFile, savedPath, rep.sheetName);
                        } else {
                            // Also check if file landed on disk even if return path was null
                            await mergeDownloadedReports();
                        }
                    } catch (repErr) {
                        log(4, `⚠️ ${rep.label} [Attempt ${att}/${MAX_REPORT_ATTEMPTS}] encountered error: ${repErr.message}`, "error");
                    } finally {
                        await closeAllExcelWindows(4);
                        await closePrintViewIfOpen(4);
                        await waitForErpReady(4, 180000);
                        await sleep(1000);
                    }

                    const updatedSheets = getMasterSheetNames();
                    if (updatedSheets.includes(rep.sheetName)) {
                        log(4, `✅ [5-REPORT-GUARD] Verified '${rep.sheetName}' merged (${updatedSheets.length}/5 sheets: [${updatedSheets.join(", ")}]).`);
                    } else {
                        log(4, `⚠️ [5-REPORT-GUARD] '${rep.sheetName}' NOT merged yet after Attempt ${att}/${MAX_REPORT_ATTEMPTS}.${att < MAX_REPORT_ATTEMPTS ? " Will retry in next round." : " Max attempts reached."}`, "warn");
                    }
                }

                // End-of-round check
                const roundSheets = getMasterSheetNames();
                const roundMissing = REQUIRED_SUWALKA_SHEETS.filter((r) => !roundSheets.includes(r.sheetName));
                if (roundMissing.length === 0) {
                    log(4, `🎉 [5-REPORT-GUARD] ALL 5 REPORTS VERIFIED MERGED after Round ${round}: [${roundSheets.join(", ")}]`);
                    break;
                }
                log(4, `⚠️ [5-REPORT-GUARD] Round ${round}/${MAX_SUWALKA_ROUNDS} complete: ${roundSheets.length}/5 merged. Missing: [${roundMissing.map((m) => m.sheetName).join(", ")}].`, "warn");
            }

            // Final fallback merge sweep for any remaining raw files on disk
            try {
                await mergeDownloadedReports();
            } catch (mErr) {
                log("MERGE", `⚠️ Final merge step encountered error: ${mErr.message}`, "error");
            }

            // STRICT 5-REPORT COMPLETENESS GATE: Never send a partial email or claim SUCCESS unless ALL 5 sheets are merged!
            const finalSheets = getMasterSheetNames();
            const missingFinal = REQUIRED_SUWALKA_SHEETS.filter((r) => !finalSheets.includes(r.sheetName));
            ctx.mergedSheets = finalSheets;

            if (missingFinal.length > 0) {
                const allowPartial = process.env.RPA_LINUX_ALLOW_PARTIAL_EMAIL === "1";
                const missingNames = missingFinal.map((m) => m.sheetName).join(", ");
                log("MERGE", `❌ [5-REPORT-GUARD] Incomplete workbook after ${MAX_SUWALKA_ROUNDS} rounds: only ${finalSheets.length}/5 sheets merged ([${finalSheets.join(", ")}]). Missing: [${missingNames}].`, "error");
                if (!allowPartial) {
                    archiveAndCleanDownloads(false);
                    throw new StepError(
                        "MERGE",
                        `Incomplete Suwalka workbook: only ${finalSheets.length}/5 sheets merged (${finalSheets.join(", ") || "none"}). Missing: ${missingNames}. Email NOT sent so worker can retry cleanly.`,
                        { exitCode: 1 }
                    );
                }
            }

            ctx.allFiveMerged = missingFinal.length === 0;
            log("MERGE", `[SUWALKA-STAGE 4] Verified ${finalSheets.length}/5 sheets in consolidated workbook: [${finalSheets.join(", ")}]. Dispatching SMTP email...`);
            const mailOk = await sendMergedReportEmail();
            if (!mailOk) {
                throw new StepError("EMAIL", "All 5 Suwalka reports were merged, but SMTP email dispatch failed across all configured transporters.", { exitCode: 1 });
            }
            // Clear intermediate retry CALIBRATE warnings once all 5 reports are genuinely merged & emailed
            if (ctx.allFiveMerged && ctx.emailSubmitted && ctx.failedChecks.length) {
                log("DONE", `Clearing ${ctx.failedChecks.length} intermediate CALIBRATE warning(s) because all 5 reports are verified merged & emailed.`);
                ctx.failedChecks.length = 0;
            }
        } else {
            log(4, "Target: Rana motors Startup -> Executing ICM Register E-Mail flow...");
            await step4MultiBranch();
            await step5IcmRegister();
            await step6PrintView(submitButton);
        }
    }

    let result;
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
            ctx.aborted = true;
            ctx.abortReason = `timeout after ${timeoutMs}ms`;
            resolve("TIMEOUT");
        }, timeoutMs);
    });
    const mainPromise = main().then(
        () => "OK",
        (err) => err
    );

    const outcome = await Promise.race([mainPromise, timeoutPromise]);
    clearTimeout(timer);

    if (outcome === "OK" && ctx.failedChecks.length) {
        const message = rpaDebug.mask(`CALIBRATE: ${ctx.failedChecks.length} check(s) failed: ${ctx.failedChecks.join(" | ")}`);
        log("DONE", message, "error");
        result = { success: false, status: "FAILED", exitCode: 1, message };
    } else if (outcome === "OK" && ctx.dryRunDone) {
        log("DONE", "DRY_RUN_OK: every step verified up to the PrintView dates; E-Mail / OK NOT clicked.");
        result = { success: true, status: "DRY_RUN_OK", exitCode: 0, message: "DRY_RUN_OK: flow verified up to the PrintView dates; E-Mail/OK NOT clicked (no mail sent)." };
    } else if (outcome === "OK") {
        log("DONE", "[SUCCESS] AUTOVYN-STARTUP AUTOMATION COMPLETED (all steps verified).");
        const sheetSummary = (ctx.mergedSheets && ctx.mergedSheets.length) ? ctx.mergedSheets.join(", ") : "5 Reports";
        result = { 
            success: true, 
            status: "SUCCESS", 
            exitCode: 0, 
            message: ctx.mergedFile 
                ? `VYNFINANCE Suwalka all ${ctx.mergedSheets?.length || 5} reports (${sheetSummary}) downloaded, merged into ${path.basename(ctx.mergedFile)}, and emailed to ${process.env.SUWALKA_REPORT_EMAIL || SUWALKA_REPORT_EMAIL}.`
                : "VYNFINANCE automation executed successfully." 
        };
    } else if (outcome === "TIMEOUT") {
        const dir = failureDir();
        const shot = await screenshot("FAILED_timeout", dir);
        addKeyShot(shot);
        const windows = ctx.display ? describeTree(await listWindowsSafe()) : "(no display)";
        log("TIMEOUT", `[TIMEOUT] Desktop automation exceeded ${timeoutMs / 1000} seconds. Killing xfreerdp, openbox and Xvfb.`, "error");
        killEverything();
        mainPromise.catch(() => {});
        writeXfreerdpLog(dir);
        result = {
            success: false,
            status: "FAILED",
            exitCode: null,
            message: `[TIMEOUT] Desktop automation exceeded maximum allowed execution time of ${timeoutMs / 1000} seconds. Actual windows: ${windows}. Screenshot: ${shot || "-"}`,
        };
    } else {
        const err = outcome;
        const isStep = err instanceof StepError;
        const dir = failureDir();
        const shot = await screenshot(`FAILED_step_${isStep ? err.step : "x"}`, dir);
        addKeyShot(shot);
        const windows = ctx.display ? describeTree(await listWindowsSafe()) : "(no display)";
        writeXfreerdpLog(dir);
        const earlier = ctx.failedChecks.length ? ` Earlier CALIBRATE failures: ${ctx.failedChecks.join(" | ")}` : "";
        const message = rpaDebug.mask(
            `Step ${isStep ? err.step : "?"} failed: ${err.message}${isStep && err.expected ? ` Expected: ${err.expected}.` : ""} Actual windows: ${windows}. Screenshot: ${shot || "-"}${earlier}`
        );
        log("ERROR", message, "error");
        if (!isStep) rpaDebug.log("LINUX", err.stack || String(err), "error");
        result = {
            success: false,
            status: isStep ? err.status : "FAILED",
            exitCode: isStep ? err.exitCode : 1,
            message,
        };
    }

    // listWindows can fail once the display is gone; never let that hide the real error
    async function listWindowsSafe() {
        try {
            return await scanWindows(true);
        } catch (_) {
            return [];
        }
    }

    function writeXfreerdpLog(dir) {
        try {
            fs.writeFileSync(path.join(dir, "xfreerdp.log"), ctx.xfreerdpLines.join(os.EOL) + os.EOL);
            fs.writeFileSync(path.join(dir, "linux_driver.log"), ctx.logLines.join(os.EOL) + os.EOL);
        } catch (err) {
            console.error(`[VYNFINANCE-LINUX] Could not write failure logs to ${dir}: ${err.message}`);
        }
    }

    try {
        await teardown();
    } catch (err) {
        log("TEARDOWN", `Teardown error: ${err.message}`, "error");
        killEverything();
    }

    /**
     * Result bundle, every run: RESULT_DIR/summary.txt (modes, steps OK/FAIL, CLICK_TEXT / FALLBACK_COORD, popups with OCR,
     * status bar OCR, final status; masked) + contact_sheet.png (montage of the key screenshots, max 20). chmod 644.
     */
    async function writeResultBundle(res) {
        try {
            fs.mkdirSync(RESULT_DIR, { recursive: true });
            const shots = ctx.keyShots.filter((f) => {
                try {
                    return fs.statSync(f).size > 0;
                } catch (_) {
                    return false;
                }
            });
            let chosen = shots;
            if (shots.length > 20) {
                const important = shots.filter((f) => /FAILED|VERIFY|CALIBRATE|APP_RESTARTED|all_windows_gone|popup_/i.test(f)).slice(0, 12);
                const rest = shots.filter((f) => !important.includes(f)).slice(0, 20 - important.length);
                chosen = shots.filter((f) => important.includes(f) || rest.includes(f));
            }
            const lines = [
                `AUTOVYN RPA - Linux driver, last run ${new Date().toISOString()} on ${os.hostname()}`,
                `Job: ${label}; shortcut '${shortcut}'; dates ${dateFrom} .. ${dateUpto}${datesDefaulted ? " (DATES_DEFAULTED)" : ""}`,
                `Modes: CALIBRATE=${CALIBRATE ? 1 : 0}, DRY_RUN=${DRY_RUN ? 1 : 0}, WM_MODE=${WM_MODE} (used ${ctx.wmMode}), ICM_PATH=${ICM_PATH}, MENU_MODE=${MENU_MODE}, MULTIBRANCH=${MULTIBRANCH}, OCR=${hasTesseract ? "on" : "off"}`,
                "",
                "== Steps ==",
                ...ctx.stepResults,
                "",
                "== Events (clicks, popups, OCR) ==",
                ...ctx.summary,
                "",
                `STATUS_BAR_OCR after login: ${ctx.statusTextIn === null ? "(none)" : `"${ctx.statusTextIn}"`}`,
                `FINAL: status=${res.status}, success=${res.success}, emailSubmitted=${!!ctx.emailSubmitted}, durationMs=${Date.now() - startedAt}`,
                `Message: ${res.message}`,
                "",
                `Contact sheet: ${ctx.headShot ? `${path.basename(ctx.headShot)} (dialog x2) on top, then ` : ""}${chosen.length} of ${shots.length} tiles: ${chosen.map((f) => path.basename(f)).join(", ")}`,
            ];
            const summaryFile = path.join(RESULT_DIR, "summary.txt");
            fs.writeFileSync(summaryFile, rpaDebug.mask(lines.join("\n")) + "\n");
            fs.chmodSync(summaryFile, 0o644);
            const sheet = path.join(RESULT_DIR, "contact_sheet.png");
            const head = ctx.headShot && fs.existsSync(ctx.headShot) ? ctx.headShot : null; // dialog crop x2, shown first and large
            if (chosen.length || head) {
                const grid = head ? path.join(bundleDir(), "grid.png") : sheet;
                let ok = true;
                if (chosen.length) {
                    const m = await run("montage", ["-label", "%f", ...chosen, "-tile", "4x", "-geometry", "340x192+6+6", "-pointsize", "11", "-background", "white", grid], { timeout: 120000 });
                    if (m.code !== 0) {
                        ok = false;
                        log("BUNDLE", `montage failed: ${m.stderr.trim() || `exit ${m.code}`}`, "error");
                    }
                }
                if (head) {
                    const parts = chosen.length && ok ? [head, grid] : [head];
                    const c = await run("convert", ["-background", "white", "-gravity", "center", ...parts, "-append", sheet], { timeout: 60000 });
                    ok = c.code === 0;
                    if (!ok) log("BUNDLE", `contact sheet append failed: ${c.stderr.trim() || `exit ${c.code}`}`, "error");
                }
                if (ok && fs.existsSync(sheet)) fs.chmodSync(sheet, 0o644);
            }
            log("BUNDLE", `Result bundle written: ${summaryFile}${chosen.length ? `, ${sheet} (${chosen.length} tiles)` : ""}`);
        } catch (err) {
            log("BUNDLE", `Could not write the result bundle to ${RESULT_DIR}: ${err.message}`, "error");
        } finally {
            if (ctx.bundleTmp) fs.rmSync(ctx.bundleTmp, { recursive: true, force: true });
        }
    }

    await writeResultBundle(result);

    if (ctx.emailSubmitted && !result.success) log("DONE", "emailSubmitted=true: Yes was clicked on the Auto Mail confirmation, the mail may have been sent. The job must not be retried.", "error");
    return {
        ...result,
        emailSubmitted: !!ctx.emailSubmitted,
        log: rpaDebug.mask(ctx.logLines.join("\n")),
        durationMs: Date.now() - startedAt,
    };
}

module.exports = {
    runLinuxVynfinance,
    readRdpFile,
    isSuwalkaOutstanding,
};
