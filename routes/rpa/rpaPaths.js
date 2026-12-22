/**
 * RPA folder resolution per machine.
 *
 * .env RPA_*_DIR values are per machine (Windows PC: D:\ERP\RPA\..., Linux server: /home/.../RPA/...).
 * A value in the other OS's format (e.g. "D:\ERP\RPA\input" on Linux) is ignored with a warning and
 * <backend_live>/RPA/<name> is used, so path.resolve never builds ".../backend_live/D:\ERP\RPA\input".
 * Unset on Windows keeps the old default (D:\ERP\RPA\<name>); unset elsewhere = <backend_live>/RPA/<name>.
 */

const os = require("os");
const path = require("path");

const PROJECT_ROOT = path.resolve(__dirname, "../..");
const warned = new Set();

function looksWindowsPath(value) {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function looksPosixPath(value) {
    return value.startsWith("/") && !value.startsWith("//");
}

/**
 * @param {string} envKey         e.g. "RPA_INPUT_DIR"
 * @param {string} name           sub path under <backend_live>/RPA, e.g. "input" or "downloads/attendance"
 * @param {string} windowsDefault old default used on Windows when the variable is unset
 */
function resolveRpaDir(envKey, name, windowsDefault) {
    const raw = String(process.env[envKey] || "").trim();
    const isWindows = os.platform() === "win32";
    const fallback = path.join(PROJECT_ROOT, "RPA", ...name.split("/"));

    if (!raw) return isWindows && windowsDefault ? path.resolve(windowsDefault) : fallback;

    const wrongFormat = isWindows ? looksPosixPath(raw) : looksWindowsPath(raw);
    if (wrongFormat) {
        if (!warned.has(envKey)) {
            warned.add(envKey);
            console.warn(`[RPA-PATHS] ⚠️ ${envKey}='${raw}' is a ${isWindows ? "Linux" : "Windows"} path but this machine is '${os.platform()}'. Using '${fallback}' instead. Fix ${envKey} in this machine's .env.`);
        }
        return fallback;
    }
    return path.resolve(raw);
}

/** Resolve all known RPA folders once (prints the wrong-format warnings at startup). */
function checkRpaPaths() {
    return {
        RPA_INPUT_DIR: resolveRpaDir("RPA_INPUT_DIR", "input", "D:\\ERP\\RPA\\input"),
        RPA_PROCESSING_DIR: resolveRpaDir("RPA_PROCESSING_DIR", "processing", "D:\\ERP\\RPA\\processing"),
        RPA_PROCESSED_DIR: resolveRpaDir("RPA_PROCESSED_DIR", "processed", "D:\\ERP\\RPA\\processed"),
        RPA_FAILED_DIR: resolveRpaDir("RPA_FAILED_DIR", "failed", "D:\\ERP\\RPA\\failed"),
        RPA_ATTENDANCE_DOWNLOAD_DIR: resolveRpaDir("RPA_ATTENDANCE_DOWNLOAD_DIR", "downloads/attendance", "D:\\ERP\\RPA\\downloads\\attendance"),
    };
}

module.exports = {
    PROJECT_ROOT,
    resolveRpaDir,
    checkRpaPaths,
    looksWindowsPath,
    looksPosixPath,
};
