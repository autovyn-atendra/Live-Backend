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

/**
 * ==============================================================================
 * AUTOVYN ERP - AUTOVYN-STARTUP RPA SERVICE (HARDENED & SECURED)
 * ==============================================================================
 * Bridges Autovyn Web ERP to the AUTOVYN-STARTUP desktop application automation.
 * 
 * Features:
 *   1. Secure Stdin Credential Delivery (Zero plain-text password CLI exposure)
 *   2. Desktop Concurrency Mutex (Prevents multiple RDP jobs on same screen)
 *   3. Strict Status Contract Validation (No false successes on abort/error)
 *   4. Clean Session Teardown (Only kills owned mstsc PID, not all sessions)
 *   5. Configurable Execution Timeout with Process-Tree Cleanup
 * ==============================================================================
 */

const path = require("path");
const fs = require("fs");
const { spawn, exec } = require("child_process");
const rpaModel = require("./rpa.model");

const SCRIPT_PATH_PS1 = path.resolve(__dirname, "scripts/vynfinance_automation.ps1");
const DEFAULT_TIMEOUT_MS = parseInt(process.env.RPA_DESKTOP_TIMEOUT_MS, 10) || 300000; // 5 minutes

/**
 * Mask sensitive credentials from log output
 */
function maskCredentials(text, secrets = []) {
    if (!text) return "";
    let clean = String(text);
    for (const secret of secrets) {
        if (secret && String(secret).length > 2) {
            clean = clean.split(secret).join("********");
        }
    }
    return clean;
}

/**
 * Run AUTOVYN-STARTUP Desktop RPA Automation
 *
 * @param {Object} options
 * @param {string} [options.shortcut] - Desktop shortcut or server name
 * @param {number|string} [options.serverId] - ID from dbo.RPA_Vynfinance_Servers
 * @param {string} [options.compCode] - Company code for database connection
 * @param {string} [options.username] - Application login username
 * @param {string} [options.password] - Application login password
 * @param {string} [options.rdpUsername] - RemoteApp login username
 * @param {string} [options.rdpPassword] - RemoteApp login password
 * @param {string} [options.dateFrom] - PrintView Date From (e.g. '01/10/26')
 * @param {string} [options.dateUpto] - PrintView Date Upto (e.g. '30/10/26')
 * @param {string} [options.submitButton] - Target button ('email' or 'ok')
 * @param {string} [options.action] - Action mode ('full' or 'filter')
 * @param {number} [options.timeoutMs] - Maximum execution time in milliseconds
 * @param {string} [options.workerId] - Worker ID claiming the desktop lock
 * @param {Function} [options.onLog] - Callback for real-time progress logs
 */
function runVynfinanceAutomation(options = {}) {
    let {
        username = null,
        password = null,
        rdpUsername = null,
        rdpPassword = null,
        serverIp = null,
        dateFrom = "",
        dateUpto = "",
        submitButton = "email",
        action = "full",
        shortcut = options.shortcut || options.shortcutPath || null,
        serverId = null,
        compCode = rpaModel.DEFAULT_COMP_CODE || "devteam",
        timeoutMs = DEFAULT_TIMEOUT_MS,
        workerId = `worker-${process.pid}-${Date.now()}`,
        onLog = () => {},
    } = options;

    return new Promise(async (resolve, reject) => {
        let lockAcquired = false;
        let timeoutTimer = null;
        let rpaProc = null;

        try {
            // 1. Resolve server details dynamically from Database Vault if omitted
            if (!password || !rdpPassword || !shortcut) {
                const targetKey = serverId || shortcut;
                let dbServer = null;

                if (targetKey) {
                    dbServer = await rpaModel.getVynfinanceServerByShortcutOrId(targetKey, compCode);
                } else {
                    const activeServers = await rpaModel.getVynfinanceServers(compCode);
                    if (activeServers && activeServers.length > 0) {
                        dbServer = activeServers[0];
                    }
                }

                if (dbServer) {
                    shortcut = shortcut || dbServer.shortcut_name || dbServer.server_name;
                    username = username || dbServer.app_username;
                    password = password || dbServer.app_password;
                    rdpUsername = rdpUsername || dbServer.rdp_username;
                    rdpPassword = rdpPassword || dbServer.rdp_password;
                    serverIp = serverIp || dbServer.server_ip;
                    submitButton = submitButton || dbServer.submit_action || "email";
                }
            }

            // 2. Strict validation
            if (!shortcut) {
                const errMsg = "Target shortcut/server name is required. Please specify a shortcut or configure a server in dbo.RPA_Vynfinance_Servers.";
                onLog(`[ERROR] ${errMsg}`);
                return reject(new Error(errMsg));
            }

            if (!password || !rdpPassword) {
                const errMsg = `Credentials missing for server '${shortcut}'. Passwords must be configured in Database Vault (dbo.RPA_Vynfinance_Servers).`;
                onLog(`[ERROR] ${errMsg}`);
                return reject(new Error(errMsg));
            }

            if (options.force) {
                await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compCode);
            }

            // 3. Acquire Desktop Mutex Lock (prevents multiple desktop jobs from corrupting input)
            lockAcquired = await rpaModel.acquireDesktopLock("AUTOVYN_DESKTOP_RPA", workerId, Math.min(Math.ceil(timeoutMs / 1000) + 30, 300), compCode);
            if (!lockAcquired) {
                const busyMsg = "Desktop automation is currently busy with another active job. Please wait for it to complete.";
                onLog(`[BUSY] ${busyMsg}`);
                return resolve({
                    success: false,
                    status: "BUSY",
                    exitCode: 423,
                    message: busyMsg,
                    log: busyMsg,
                });
            }

            const secretsToMask = [password, rdpPassword].filter(Boolean);
            onLog(`Launching AUTOVYN Desktop Automation (Target: ${shortcut}, Mode: ${action}, Submit: ${submitButton}, User: ${username || 'N/A'})...`, { step: 1 });

            // 4. Spawn PowerShell with -UseStdin (Zero plain-text password CLI exposure)
            const psArgs = [
                "-NoProfile",
                "-ExecutionPolicy", "Bypass",
                "-File", SCRIPT_PATH_PS1,
                "-UseStdin",
            ];

            rpaProc = spawn("powershell.exe", psArgs, {
                cwd: path.resolve(__dirname, "scripts"),
                windowsHide: false, // GUI automation requires desktop visibility in the active user session
            });

            // Write JSON payload securely to child stdin
            const inputPayload = JSON.stringify({
                Username: username || "",
                Password: password || "",
                RdpUsername: rdpUsername || "",
                RdpPassword: rdpPassword || "",
                ServerIp: serverIp || "",
                Shortcut: shortcut,
                DateFrom: dateFrom || "",
                DateUpto: dateUpto || "",
                SubmitButton: submitButton,
                Action: action,
            });

            rpaProc.stdin.write(inputPayload);
            rpaProc.stdin.end();

            let stdoutLog = "";
            let stderrLog = "";
            let parsedResult = null;

            // 5. Execution Timeout Safety
            timeoutTimer = setTimeout(async () => {
                if (rpaProc && !rpaProc.killed) {
                    const timeoutMsg = `[TIMEOUT] Desktop automation exceeded maximum allowed execution time of ${timeoutMs / 1000} seconds. Terminating process.`;
                    console.error(`[VYNFINANCE-RPA] ${timeoutMsg}`);
                    onLog(timeoutMsg, { raw: true });
                    try {
                        exec(`taskkill /pid ${rpaProc.pid} /T /F`);
                    } catch (_) {
                        rpaProc.kill("SIGKILL");
                    }
                    try {
                        await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compCode);
                    } catch (_) {}
                }
            }, timeoutMs);

            rpaProc.stdout.on("data", (data) => {
                const text = data.toString();
                stdoutLog += text;

                // Check for structured machine-readable result envelope
                const lines = text.split("\n");
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;

                    if (trimmed.startsWith("::AUTOVYN_RESULT::")) {
                        try {
                            parsedResult = JSON.parse(trimmed.replace("::AUTOVYN_RESULT::", "").trim());
                        } catch (_) {}
                    } else {
                        const maskedLine = maskCredentials(trimmed, secretsToMask);
                        console.log(maskedLine);
                        onLog(maskedLine, { raw: true });
                    }
                }
            });

            rpaProc.stderr.on("data", (data) => {
                const text = data.toString();
                stderrLog += text;
                const maskedErr = maskCredentials(text, secretsToMask);
                console.error(`[VYNFINANCE-RPA-ERR]: ${maskedErr}`);
            });

            rpaProc.on("close", async (code) => {
                if (timeoutTimer) clearTimeout(timeoutTimer);

                // Release desktop lock immediately upon process exit
                if (lockAcquired) {
                    await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compCode);
                    lockAcquired = false;
                }

                const cleanedLog = maskCredentials(stdoutLog, secretsToMask);

                // Determine final strict status contract
                let finalStatus = "FAILED";
                let isSuccess = false;
                let finalMessage = "";

                if (parsedResult && parsedResult.status) {
                    finalStatus = parsedResult.status;
                    isSuccess = (parsedResult.status === "SUCCESS" && code === 0);
                    finalMessage = parsedResult.error || (isSuccess ? "VYNFINANCE automation executed successfully." : `Automation ended with status: ${finalStatus}`);
                } else if (code === 0 && cleanedLog.includes("[SUCCESS]")) {
                    finalStatus = "SUCCESS";
                    isSuccess = true;
                    finalMessage = "VYNFINANCE automation executed successfully.";
                } else if (code === 2 || cleanedLog.includes("[EMERGENCY STOP]")) {
                    finalStatus = "CANCELLED";
                    isSuccess = false;
                    finalMessage = "Automation was cancelled by emergency stop (ESC key or mouse fail-safe).";
                } else {
                    finalStatus = "FAILED";
                    isSuccess = false;
                    finalMessage = stderrLog.trim() || `Process exited with code ${code}.`;
                }

                resolve({
                    success: isSuccess,
                    status: finalStatus,
                    exitCode: code,
                    message: finalMessage,
                    log: cleanedLog,
                    durationMs: parsedResult?.durationMs || null,
                });
            });

            rpaProc.on("error", async (err) => {
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (lockAcquired) {
                    await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compCode);
                    lockAcquired = false;
                }
                reject(err);
            });
        } catch (topErr) {
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (lockAcquired) {
                await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compCode);
            }
            reject(topErr);
        }
    });
}

module.exports = {
    runVynfinanceAutomation,
};
