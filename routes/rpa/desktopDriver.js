/**
 * Desktop RPA driver selection (single source of truth).
 *
 * .env: RPA_DESKTOP_DRIVER=auto | linux | windows | off   (missing / empty = auto)
 *   auto    -> win32: windows, linux: linux, anything else (macOS ...): off
 *   linux   -> linux driver (Xvfb + openbox + xfreerdp + xdotool); off (with an error) when not on Linux
 *   windows -> PowerShell driver (scripts/vynfinance_automation.ps1); off (with an error) when not on Windows
 *   off     -> this machine never claims or runs VYNFINANCE_DESKTOP jobs (Excel jobs still run)
 */

const os = require("os");

const VALID_FLAGS = ["auto", "linux", "windows", "off"];
const REQUIRED_PLATFORM = { windows: "win32", linux: "linux" };

function resolveDesktopDriver(flag = process.env.RPA_DESKTOP_DRIVER, platform = os.platform()) {
    const raw = String(flag ?? "").trim();
    const value = raw.toLowerCase() || "auto";
    const result = { driver: "off", flag: raw || "(unset, auto)", platform, error: null };

    if (!VALID_FLAGS.includes(value)) {
        result.error = `RPA_DESKTOP_DRIVER='${raw}' is not valid (use auto | linux | windows | off). Desktop automation is OFF on this machine.`;
        return result;
    }
    if (value === "off") return result;
    if (value === "auto") {
        result.driver = platform === "win32" ? "windows" : platform === "linux" ? "linux" : "off";
        return result;
    }
    if (platform !== REQUIRED_PLATFORM[value]) {
        result.error = `RPA_DESKTOP_DRIVER=${value} cannot run on platform '${platform}'. Desktop automation is OFF on this machine.`;
        return result;
    }
    result.driver = value;
    return result;
}

/** 'linux' | 'windows' | 'off' */
function getDesktopDriver() {
    return resolveDesktopDriver().driver;
}

function describeDesktopDriver() {
    const info = resolveDesktopDriver();
    return `Desktop driver: ${info.driver} (flag=${info.flag}, platform=${info.platform})`;
}

/** Startup line (+ a clear error for a wrong / invalid flag). Never throws. */
function logDesktopDriver(prefix = "[RPA-WORKER]") {
    const info = resolveDesktopDriver();
    console.log(`${prefix} ${describeDesktopDriver()}`);
    if (info.error) console.error(`${prefix} ❌ ${info.error}`);
    return info;
}

const { execSync } = require("child_process");

function hasLinuxDesktopTools() {
    if (os.platform() !== "linux") return false;
    try {
        execSync("which xfreerdp && which Xvfb && which openbox && which xdotool", { stdio: "ignore" });
        return true;
    } catch (_) {
        return false;
    }
}

module.exports = {
    getDesktopDriver,
    resolveDesktopDriver,
    describeDesktopDriver,
    logDesktopDriver,
    hasLinuxDesktopTools,
};
