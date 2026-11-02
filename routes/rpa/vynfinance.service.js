/**
 * ==============================================================================
 * AUTOVYN ERP - AUTOVYN-STARTUP RPA SERVICE
 * ==============================================================================
 * Bridges Autovyn Web ERP to the AUTOVYN-STARTUP desktop application automation.
 * 
 * Features:
 *   1. Direct Desktop Shortcut Launch (AUTOVYN-STARTUP_atendra)
 *   2. Native Win32 API Hardware-level Keystroke & Click Dispatch
 *   3. Real-time step logging and status tracking for web UI
 * ==============================================================================
 */

const path = require("path");
const fs = require("fs");
const { spawn, exec } = require("child_process");

const SCRIPT_PATH_PS1 = path.resolve(__dirname, "scripts/vynfinance_automation.ps1");
const DESKTOP_SHORTCUT_PATH = "C:\\Users\\pc\\Desktop\\AUTOVYN-STARTUP_atendra.rdp";

/**
 * Run AUTOVYN-STARTUP Desktop RPA Automation (Direct Desktop Icon Launch)
 * @param {Object} options
 * @param {string} options.username - Login username (default: 'admin')
 * @param {string} options.password - Login password (default: '11111')
 * @param {string} options.rdpPassword - RemoteApp password (default: 'user@123')
 * @param {string} options.dateFrom - PrintView Date From (e.g. '01/10/26')
 * @param {string} options.dateUpto - PrintView Date Upto (e.g. '30/10/26')
 * @param {string} options.submitButton - Target button ('email' or 'ok')
 * @param {string} options.action - Action mode ('full' or 'filter')
 * @param {Function} options.onLog - Callback for real-time progress logs
 */
function runVynfinanceAutomation(options = {}) {
    const {
        username = "admin",
        password = "$ecure@0273",
        rdpUsername = "atendra",
        rdpPassword = "user@123",
        dateFrom = "",
        dateUpto = "",
        submitButton = "email",
        action = "full",
        shortcut = "Suwalka Motors Start-up",
        onLog = () => {},
    } = options;

    return new Promise(async (resolve, reject) => {
        try {
            onLog(`Launching AUTOVYN RPA Automation (Target: ${shortcut}, Mode: ${action}, Submit: ${submitButton})...`, { step: 1 });

            // Execute native Windows PowerShell RPA script (Direct Desktop Icon - Zero Python)
            const psArgs = [
                "-NoProfile",
                "-ExecutionPolicy", "Bypass",
                "-File", SCRIPT_PATH_PS1,
                "-Username", username,
                "-Password", password,
                "-RdpUsername", rdpUsername,
                "-RdpPassword", rdpPassword,
                "-SubmitButton", submitButton,
                "-Action", action,
                "-Shortcut", shortcut,
            ];

            if (dateFrom) {
                psArgs.push("-DateFrom", dateFrom);
            }
            if (dateUpto) {
                psArgs.push("-DateUpto", dateUpto);
            }

            const rpaProc = spawn("powershell.exe", psArgs, {
                cwd: path.resolve(__dirname, "scripts"),
                windowsHide: true,
            });

            let fullLog = "";
            let isSuccess = false;

            rpaProc.stdout.on("data", (data) => {
                const text = data.toString();
                fullLog += text;
                process.stdout.write(text);

                // Send live log to web client
                const lines = text.split("\n").filter((l) => l.trim().length > 0);
                for (const line of lines) {
                    onLog(line.trim(), { raw: true });
                    if (
                        line.includes("AUTOVYN-STARTUP ICM REGISTER AUTOMATION COMPLETED") ||
                        line.includes("VYNFINANCE ACCOUNT MODULE LOGIN COMPLETED") ||
                        line.includes("Outstanding (Dr.) report generated") ||
                        line.includes("QUEUE FINISHED")
                    ) {
                        isSuccess = true;
                    }
                }
            });

            rpaProc.stderr.on("data", (data) => {
                const text = data.toString();
                fullLog += text;
                console.error(`[VYNFINANCE-RPA-ERR]: ${text}`);
            });

            rpaProc.on("close", (code) => {
                if (code === 0 || isSuccess) {
                    resolve({
                        success: true,
                        message: "VYNFINANCE automation executed successfully.",
                        log: fullLog,
                    });
                } else {
                    resolve({
                        success: false,
                        message: `VYNFINANCE automation finished with code ${code}.`,
                        log: fullLog,
                    });
                }
            });

            rpaProc.on("error", (err) => {
                reject(err);
            });
        } catch (topErr) {
            reject(topErr);
        }
    });
}

function launchRdpSession() {
    return Promise.resolve(true);
}

module.exports = {
    launchRdpSession,
    runVynfinanceAutomation,
};
