/**
 * RPA deep diagnostic logging (RPA_DEBUG=1 only).
 *
 * With RPA_DEBUG unset / != "1" every function here is a no-op and nothing is written.
 * One run folder per job: <RPA_DEBUG_DIR or <RPA_INPUT_DIR>/../debug>/<JobId>_<yyyyMMdd_HHmmss>/run.log
 * (the PowerShell script appends to the same run.log and saves step_XX_*.png there).
 * Every line is masked with the registered secrets; never pass a password in a message.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { QueryTypes } = require("sequelize");
const { resolveRpaDir } = require("./rpaPaths");

const ENABLED = process.env.RPA_DEBUG === "1";
const MASK = "****";

let currentRun = null;
const secrets = new Set();

function isEnabled() {
    return ENABLED;
}

function pad(n, len = 2) {
    return String(n).padStart(len, "0");
}

// Local time with milliseconds: 2026-11-05 14:03:22.517
function stamp(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function baseDir() {
    const inputDir = resolveRpaDir("RPA_INPUT_DIR", "input", "D:\\ERP\\RPA\\input");
    if (process.env.RPA_DEBUG_DIR) return resolveRpaDir("RPA_DEBUG_DIR", "debug", path.join(path.dirname(inputDir), "debug"));
    return path.join(path.dirname(inputDir), "debug");
}

function folderName(label, suffix = "") {
    const d = new Date();
    return `${String(label).replace(/[^A-Za-z0-9_.-]/g, "_")}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${suffix}`;
}

/**
 * Folder for failure artifacts (screenshot, xfreerdp.log). Works WITHOUT RPA_DEBUG:
 * the open debug run folder when there is one, else <debug base>/<label>_<ts>_failure (created here).
 */
function artifactDir(label) {
    if (ENABLED && currentRun) return currentRun.dir;
    const dir = path.join(baseDir(), folderName(label || "desktop", "_failure"));
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
        console.error(`[RPA-DEBUG] Cannot create failure folder ${dir}: ${err.message}`);
    }
    return dir;
}

function addSecrets(list = []) {
    for (const s of list) {
        if (s && String(s).length > 2) secrets.add(String(s));
    }
}

function mask(text) {
    let clean = String(text ?? "");
    for (const s of secrets) clean = clean.split(s).join(MASK);
    return clean;
}

/**
 * Start (or return) the run folder for a job. label = Job_Id, or a worker id for runs not started by the worker.
 */
function startRun(label) {
    if (!ENABLED) return null;
    if (currentRun && currentRun.label === String(label)) return currentRun;
    const dir = path.join(baseDir(), folderName(label));
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
        console.error(`[RPA-DEBUG] Cannot create debug folder ${dir}: ${err.message}`);
    }
    currentRun = { label: String(label), dir, logFile: path.join(dir, "run.log") };
    log("DEBUG", `Debug run folder: ${dir}`);
    return currentRun;
}

function current() {
    return ENABLED ? currentRun : null;
}

function endRun() {
    if (!ENABLED) return;
    log("DEBUG", "Debug run closed.");
    currentRun = null;
}

/**
 * Write one line to console and to run.log (if a run is open). scope e.g. WORKER, SERVICE, PS-OUT.
 */
function log(scope, message, level = "info") {
    if (!ENABLED) return;
    const line = `${stamp()} [${scope}] ${mask(message)}`;
    if (level === "error") console.error(`[RPA-DEBUG] ${line}`);
    else if (level === "warn") console.warn(`[RPA-DEBUG] ${line}`);
    else console.log(`[RPA-DEBUG] ${line}`);
    if (currentRun) {
        try {
            fs.appendFileSync(currentRun.logFile, line + os.EOL);
        } catch (err) {
            console.error(`[RPA-DEBUG] run.log write failed: ${err.message}`);
        }
    }
}

// Line splitter for streamed stdout/stderr (keeps partial lines until the next chunk)
function lineLogger(scope) {
    let buffer = "";
    return {
        push(chunk) {
            if (!ENABLED) return;
            buffer += chunk.toString();
            const parts = buffer.split(/\r?\n/);
            buffer = parts.pop();
            for (const p of parts) if (p.trim()) log(scope, p);
        },
        flush() {
            if (!ENABLED) return;
            if (buffer.trim()) log(scope, buffer);
            buffer = "";
        },
    };
}

/**
 * Node-side environment (the PowerShell script logs the Windows session / desktop side).
 */
function logNodeEnvironment(extra = {}) {
    if (!ENABLED) return;
    let user = "";
    try {
        user = os.userInfo().username;
    } catch (err) {
        user = `unknown (${err.message})`;
    }
    const startedBy = process.env.pm_id !== undefined
        ? `pm2 (pm_id=${process.env.pm_id}, name=${process.env.name || "?"}, PM2_HOME=${process.env.PM2_HOME || "?"})`
        : process.env.npm_lifecycle_event
            ? `npm script '${process.env.npm_lifecycle_event}'`
            : "manual / other (no pm2 or npm env vars)";
    log("ENV", `Node ${process.version} on ${os.platform()} ${os.release()} (${os.arch()}), host=${os.hostname()}, user=${user}`);
    log("ENV", `Started by: ${startedBy}; pid=${process.pid}, ppid=${process.ppid}, execPath=${process.execPath}`);
    log("ENV", `argv=${JSON.stringify(process.argv)}; cwd=${process.cwd()}`);
    log("ENV", `RPA_DEBUG_DIR base=${baseDir()}; RPA_SHORTCUT_PATH=${process.env.RPA_SHORTCUT_PATH || "(unset)"}; RPA_DESKTOP_TIMEOUT_MS=${process.env.RPA_DESKTOP_TIMEOUT_MS || "(unset)"}`);
    for (const [key, value] of Object.entries(extra)) log("ENV", `${key}=${value}`);
}

/**
 * Read the desktop mutex row (dbo.RPA_Config LOCK_<name>) and warn when it looks stale or owned by a dead worker.
 * Read-only; errors are logged, never thrown.
 */
async function logDesktopLock(rpaModel, compCode, lockName = "AUTOVYN_DESKTOP_RPA", context = "", ttlSeconds = 300) {
    if (!ENABLED) return null;
    const lockKey = `LOCK_${lockName}`;
    try {
        const sequelize = await rpaModel.getSequelize(compCode);
        const rows = await sequelize.query(
            `SELECT Config_Value, Updated_At, DATEDIFF(SECOND, Updated_At, SYSUTCDATETIME()) AS Age_Seconds
             FROM dbo.RPA_Config WHERE Config_Key = :lockKey`,
            { replacements: { lockKey }, type: QueryTypes.SELECT }
        );
        const row = rows?.[0];
        if (!row) {
            log("LOCK", `${context}: ${lockKey} is FREE (no row in dbo.RPA_Config)`);
            return null;
        }
        const holder = String(row.Config_Value || "");
        log("LOCK", `${context}: ${lockKey} held by '${holder}', Updated_At=${row.Updated_At}, age=${row.Age_Seconds}s (ttl ${ttlSeconds}s)`);
        if (Number(row.Age_Seconds) > ttlSeconds) {
            log("LOCK", `WARNING: ${lockKey} is STALE (age ${row.Age_Seconds}s > ttl ${ttlSeconds}s); the next acquire will take it over.`, "warn");
        }
        // Worker ids are <hostname>-<pid>-<base36>; scheduler/controller ids are worker-<pid>-<ms>
        const m = holder.match(/^(.*)-(\d+)-[a-z0-9]+$/i);
        if (m) {
            const [, hostPart, pidText] = m;
            const pid = Number(pidText);
            const sameHost = hostPart === os.hostname() || hostPart === "worker";
            if (sameHost && pid && pid !== process.pid) {
                let alive = true;
                try {
                    process.kill(pid, 0);
                } catch (_) {
                    alive = false;
                }
                if (!alive) log("LOCK", `WARNING: ${lockKey} holder pid ${pid} is NOT running on this host (dead worker).`, "warn");
                else log("LOCK", `${lockKey} holder pid ${pid} is alive on this host.`);
            } else if (!sameHost) {
                log("LOCK", `${lockKey} holder is on another host (${hostPart}); cannot check if it is alive.`);
            }
        }
        return row;
    } catch (err) {
        log("LOCK", `${context}: could not read ${lockKey}: ${err.message}`, "error");
        return null;
    }
}

module.exports = {
    isEnabled,
    stamp,
    baseDir,
    artifactDir,
    addSecrets,
    mask,
    startRun,
    current,
    endRun,
    log,
    lineLogger,
    logNodeEnvironment,
    logDesktopLock,
    MASK,
};
