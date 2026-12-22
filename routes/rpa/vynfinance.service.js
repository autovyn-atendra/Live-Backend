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
const rpaDebug = require("./rpa.debug");
const { getDesktopDriver, describeDesktopDriver } = require("./desktopDriver");

const SCRIPT_PATH_PS1 = path.resolve(__dirname, "scripts/vynfinance_automation.ps1");
const DEFAULT_TIMEOUT_MS = parseInt(process.env.RPA_DESKTOP_TIMEOUT_MS, 10) || 3600000; // 60 minutes (supports up to 15-min per report across 5 reports)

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
 * @param {number|string} [options.jobId] - dbo.RPA_Jobs Job_Id (debug / failure artifact folder name only)
 * @param {Function} [options.onLog] - Callback for real-time progress logs
 * @param {Function} [options.onFrame] - Callback for live remote screen JPEG data URLs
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
        jobId = null,
        onLog = () => {},
        onFrame = () => {},
        onCursor = () => {},
    } = options;

    return new Promise(async (resolve, reject) => {
        let lockAcquired = false;
        let timeoutTimer = null;
        let rpaProc = null;
        // RPA_DEBUG=1 only (no-ops otherwise)
        const debugOn = rpaDebug.isEnabled();
        const debugStart = Date.now();
        let killedByTimeout = false;
        if (debugOn && !rpaDebug.current()) rpaDebug.startRun(`manual-${workerId}`);
        // RPA_DESKTOP_DRIVER (routes/rpa/desktopDriver.js): windows = PowerShell (unchanged), linux = Xvfb/xfreerdp, off = refuse
        const driver = getDesktopDriver();

        try {
            if (driver === "off") {
                const offMsg = `${describeDesktopDriver()}: desktop automation is disabled on this machine. Run the job on a worker with RPA_DESKTOP_DRIVER=windows or linux.`;
                onLog(`[ERROR] ${offMsg}`);
                rpaDebug.log("SERVICE", offMsg, "error");
                return resolve({
                    success: false,
                    status: "FAILED",
                    exitCode: null,
                    message: offMsg,
                    log: offMsg,
                    durationMs: null,
                });
            }

            const isDmsProcess = (String(shortcut || serverId || "") + " " + String(action || "") + " " + String(submitButton || "")).toLowerCase();
            const isTargetDms = /unicorn|dms/i.test(isDmsProcess);

            let dbServer = null;
            // 1. Resolve server details dynamically from Database Vault if omitted
            if ((!isTargetDms && !password) || !rdpPassword || !shortcut) {
                const targetKey = serverId || shortcut;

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
            if (options.emailProcesses === undefined && !dbServer && (serverId || shortcut)) {
                try {
                    dbServer = await rpaModel.getVynfinanceServerByShortcutOrId(serverId || shortcut, compCode);
                } catch (_) {}
            }
            const emailProcesses = options.emailProcesses !== undefined
                ? rpaModel.normalizeEmailProcesses(options.emailProcesses, ["ICM_DELV_DATE", "ICM_BND"])
                : (dbServer && Array.isArray(dbServer.email_processes) ? dbServer.email_processes : undefined);

            const checkDms = (String(shortcut || "") + " " + String(action || "") + " " + String(submitButton || "")).toLowerCase();
            const isDms = /unicorn|dms/i.test(checkDms);

            // 2. Strict validation
            if (!shortcut) {
                const errMsg = "Target shortcut/server name is required. Please specify a shortcut or configure a server in dbo.RPA_Vynfinance_Servers.";
                onLog(`[ERROR] ${errMsg}`);
                return reject(new Error(errMsg));
            }

            if (!rdpPassword || (!isDms && !password)) {
                const errMsg = `Credentials missing for server '${shortcut}'. Passwords must be configured in Database Vault (dbo.RPA_Vynfinance_Servers).`;
                onLog(`[ERROR] ${errMsg}`);
                return reject(new Error(errMsg));
            }

            if (debugOn) {
                rpaDebug.addSecrets([password, rdpPassword]);
                rpaDebug.log("SERVICE", `Resolved target: shortcut='${shortcut}', serverIp='${serverIp || ""}', appUser='${username || ""}', rdpUser='${rdpUsername || ""}', action=${action}, submit=${submitButton}, dateFrom='${dateFrom}', dateUpto='${dateUpto}', timeoutMs=${timeoutMs}, workerId=${workerId}, compCode=${compCode}, appPassword=${password ? rpaDebug.MASK : "(empty)"}, rdpPassword=${rdpPassword ? rpaDebug.MASK : "(empty)"}`);
                rpaDebug.logNodeEnvironment({
                    "Desktop driver": describeDesktopDriver(),
                    SCRIPT_PATH_PS1: `${SCRIPT_PATH_PS1} (exists=${fs.existsSync(SCRIPT_PATH_PS1)})`,
                    "PowerShell cwd": path.resolve(__dirname, "scripts"),
                });
                await rpaDebug.logDesktopLock(rpaModel, compCode, "AUTOVYN_DESKTOP_RPA", "Before acquire");
            }

            if (options.force) {
                await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", null, compCode);
                rpaDebug.log("LOCK", "force=true: released LOCK_AUTOVYN_DESKTOP_RPA before acquire (any holder).");
            }

            // 3. Acquire Desktop Mutex Lock (prevents multiple desktop jobs from corrupting input)
            const lockTtlSec = Math.max(Math.ceil(timeoutMs / 1000) + 120, 1200);
            lockAcquired = await rpaModel.acquireDesktopLock("AUTOVYN_DESKTOP_RPA", workerId, lockTtlSec, compCode);
            rpaDebug.log("LOCK", `acquireDesktopLock(LOCK_AUTOVYN_DESKTOP_RPA, holder='${workerId}', ttl=${lockTtlSec}s) => ${lockAcquired}`);
            if (!lockAcquired) {
                if (debugOn) await rpaDebug.logDesktopLock(rpaModel, compCode, "AUTOVYN_DESKTOP_RPA", "Acquire refused (BUSY)");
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

            // Linux driver: same inputs, same result shape { success, status, exitCode, message, log, durationMs }
            if (driver === "linux") {
                const linuxDriver = require("./linux/vynfinance_linux");
                let linuxResult;
                try {
                    linuxResult = await linuxDriver.runLinuxVynfinance({
                        username,
                        password,
                        rdpUsername,
                        rdpPassword,
                        serverIp,
                        shortcut,
                        dateFrom,
                        dateUpto,
                        submitButton,
                        action,
                        emailProcesses,
                        timeoutMs,
                        jobId,
                        workerId,
                        onLog,
                        onFrame,
                        onCursor,
                    });
                } finally {
                    if (lockAcquired) {
                        await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", workerId, compCode);
                        lockAcquired = false;
                        rpaDebug.log("LOCK", `Released LOCK_AUTOVYN_DESKTOP_RPA (holder '${workerId}') after the linux driver finished`);
                    }
                }
                rpaDebug.log("SERVICE", `Final contract (linux): success=${linuxResult.success}, status=${linuxResult.status}, exitCode=${linuxResult.exitCode}, message=${linuxResult.message}`);
                return resolve(linuxResult);
            }

            // 4. Spawn PowerShell with -UseStdin (Zero plain-text password CLI exposure)
            const psArgs = [
                "-NoProfile",
                "-ExecutionPolicy", "Bypass",
                "-File", SCRIPT_PATH_PS1,
                "-UseStdin",
            ];

            const spawnOptions = {
                cwd: path.resolve(__dirname, "scripts"),
                windowsHide: false, // GUI automation requires desktop visibility in the active user session
            };
            if (debugOn) {
                // The script reads these two only; without RPA_DEBUG the spawn options are unchanged
                spawnOptions.env = { ...process.env, RPA_DEBUG: "1", RPA_DEBUG_RUN_DIR: rpaDebug.current()?.dir || "" };
                rpaDebug.log("SERVICE", `Command line: powershell.exe ${psArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")} (cwd=${spawnOptions.cwd}); credentials go via stdin JSON, not the command line`);
            }

            rpaProc = spawn("powershell.exe", psArgs, spawnOptions);
            rpaDebug.log("SERVICE", `PowerShell spawned, pid=${rpaProc.pid}`);

            const localDownloadDir = options.downloadDir || path.resolve(__dirname, "../../RPA/downloads");
            if (!fs.existsSync(localDownloadDir)) fs.mkdirSync(localDownloadDir, { recursive: true });
            const psRunStartMs = Date.now() - 5000;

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
                DownloadDir: localDownloadDir,
            });

            rpaDebug.log("SERVICE", `stdin payload keys: ${Object.keys(JSON.parse(inputPayload)).join(", ")} (Password / RdpPassword masked, never logged)`);
            rpaProc.stdin.write(inputPayload);
            rpaProc.stdin.end();

            let stdoutLog = "";
            let stderrLog = "";
            let parsedResult = null;
            let suwalkaFiles = null;
            const debugStdout = rpaDebug.lineLogger("PS-OUT");
            const debugStderr = rpaDebug.lineLogger("PS-ERR");

            // 5. Execution Timeout Safety
            timeoutTimer = setTimeout(async () => {
                if (rpaProc && !rpaProc.killed) {
                    killedByTimeout = true;
                    rpaDebug.log("SERVICE", `TIMEOUT after ${Date.now() - debugStart}ms (limit ${timeoutMs}ms): killing PowerShell tree pid=${rpaProc.pid} and releasing the desktop lock`, "error");
                    const timeoutMsg = `[TIMEOUT] Desktop automation exceeded maximum allowed execution time of ${timeoutMs / 1000} seconds. Terminating process.`;
                    console.error(`[VYNFINANCE-RPA] ${timeoutMsg}`);
                    onLog(timeoutMsg, { raw: true });
                    try {
                        exec(`taskkill /pid ${rpaProc.pid} /T /F`, (killErr, killOut, killStdErr) => {
                            rpaDebug.log("SERVICE", `taskkill /pid ${rpaProc.pid} /T /F => ${killErr ? `error: ${killErr.message}` : "ok"} ${String(killOut || "").trim()} ${String(killStdErr || "").trim()}`);
                        });
                    } catch (killErr) {
                        rpaDebug.log("SERVICE", `taskkill threw: ${killErr.message}; sending SIGKILL`, "error");
                        rpaProc.kill("SIGKILL");
                    }
                    try {
                        await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", workerId, compCode);
                        rpaDebug.log("LOCK", `Timeout: released LOCK_AUTOVYN_DESKTOP_RPA (holder '${workerId}' only)`);
                    } catch (relErr) {
                        rpaDebug.log("LOCK", `Timeout: release failed: ${relErr.message}`, "error");
                    }
                }
            }, timeoutMs);

            rpaProc.stdout.on("data", (data) => {
                const text = data.toString();
                stdoutLog += text;
                debugStdout.push(text);

                // Check for structured machine-readable result envelope
                const lines = text.split("\n");
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;

                    if (trimmed.startsWith("::AUTOVYN_RESULT::")) {
                        try {
                            parsedResult = JSON.parse(trimmed.replace("::AUTOVYN_RESULT::", "").trim());
                        } catch (parseErr) {
                            rpaDebug.log("SERVICE", `Result envelope is not valid JSON (${parseErr.message}): ${trimmed}`, "error");
                        }
                    } else if (trimmed.startsWith("::SUWALKA_FILES::")) {
                        try {
                            suwalkaFiles = JSON.parse(trimmed.replace("::SUWALKA_FILES::", "").trim());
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
                debugStderr.push(text);
                const maskedErr = maskCredentials(text, secretsToMask);
                console.error(`[VYNFINANCE-RPA-ERR]: ${maskedErr}`);
            });

            rpaProc.on("close", async (code, signal) => {
                if (timeoutTimer) clearTimeout(timeoutTimer);
                debugStdout.flush();
                debugStderr.flush();
                rpaDebug.log("SERVICE", `PowerShell exited: code=${code}, signal=${signal || "-"}, durationMs=${Date.now() - debugStart}, killedByTimeout=${killedByTimeout}, resultEnvelope=${parsedResult ? JSON.stringify(parsedResult) : "MISSING"}`);

                // Release desktop lock immediately upon process exit
                if (lockAcquired) {
                    await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", workerId, compCode);
                    lockAcquired = false;
                    rpaDebug.log("LOCK", `Released LOCK_AUTOVYN_DESKTOP_RPA (holder '${workerId}') after process exit`);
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

                // Merge & optionally email Suwalka 5-report workbook on Windows local runs
                let mergedInfo = null;
                const isSuwalkaTarget = /suwalka|outstanding|startup1/i.test(String(shortcut || ""));
                if (isSuccess && isSuwalkaTarget) {
                    try {
                        const { mergeSuwalkaReports, sendSuwalkaEmail } = require("./scripts/suwalka_merge_email");
                        mergedInfo = mergeSuwalkaReports({
                            downloadDir: localDownloadDir,
                            files: suwalkaFiles || {},
                            runStartMs: psRunStartMs,
                        });
                        if (mergedInfo.mergedFile) {
                            finalMessage = `Suwalka local RDP merged ${mergedInfo.sheets.length} sheet(s) [${mergedInfo.sheets.join(", ")}] into ${mergedInfo.mergedFile}`;
                            if (options.sendEmail !== false) {
                                const mailRes = await sendSuwalkaEmail({
                                    mergedFile: mergedInfo.mergedFile,
                                    sheets: mergedInfo.sheets,
                                    dateFrom: dateFrom || "",
                                    dateUpto: dateUpto || "",
                                });
                                if (mailRes.sent) finalMessage += " and emailed successfully.";
                            } else {
                                console.log("[SUWALKA-EMAIL] Skipped (--no-email mode). Merged Excel ready locally at:", mergedInfo.mergedFile);
                            }
                        }
                    } catch (mergeErr) {
                        console.error("[SUWALKA-MERGE] Error:", mergeErr.message);
                    }
                }

                rpaDebug.log("SERVICE", `Final contract: success=${isSuccess}, status=${finalStatus}, exitCode=${code}, message=${finalMessage}`);
                resolve({
                    success: isSuccess,
                    status: finalStatus,
                    exitCode: code,
                    message: finalMessage,
                    log: cleanedLog,
                    mergedFile: mergedInfo?.mergedFile || null,
                    sheets: mergedInfo?.sheets || [],
                    durationMs: parsedResult?.durationMs || null,
                });
            });

            rpaProc.on("error", async (err) => {
                rpaDebug.log("SERVICE", `PowerShell process error: ${err.stack || err.message}`, "error");
                if (timeoutTimer) clearTimeout(timeoutTimer);
                if (lockAcquired) {
                    await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", workerId, compCode);
                    lockAcquired = false;
                }
                reject(err);
            });
        } catch (topErr) {
            rpaDebug.log("SERVICE", `Fatal error before/while starting PowerShell: ${topErr.stack || topErr.message}`, "error");
            if (timeoutTimer) clearTimeout(timeoutTimer);
            if (lockAcquired) {
                await rpaModel.releaseDesktopLock("AUTOVYN_DESKTOP_RPA", workerId, compCode);
            }
            reject(topErr);
        }
    });
}

module.exports = {
    runVynfinanceAutomation,
};
