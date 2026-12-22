/**
 * ==============================================================================
 * AUTOVYN RPA - LOCAL WINDOWS VISUAL RUNNER (SUWALKA 5 REPORTS)
 * ==============================================================================
 * Runs the complete 5-report Suwalka Motors RDP automation VISUALLY on your
 * local Windows PC (using native mstsc.exe + PowerShell Win32 API), downloads
 * all 5 reports into <repo>/RPA/downloads via \\tsclient, merges them into a
 * single multi-sheet .xlsx workbook, and optionally emails it.
 *
 * Usage (from d:\RPA-ERP\backend_live):
 *   node routes/rpa/scripts/run_local_suwalka.js               # Full run + Merge + Email
 *   node routes/rpa/scripts/run_local_suwalka.js --no-email    # Full run + Merge only (no email)
 *   node routes/rpa/scripts/run_local_suwalka.js --debug       # Also save step screenshots (RPA_DEBUG=1)
 *
 * Emergency Stop while running:
 *   Press ESC key OR move mouse to top-left corner (0, 0).
 * ==============================================================================
 */

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../../.env") });

const args = process.argv.slice(2);
const noEmail = args.includes("--no-email");
const debugMode = args.includes("--debug");
const compArg = args.find((a) => a.startsWith("--comp="));
const compCode = compArg ? compArg.split("=")[1] : "devteam";
const fromArg = args.find((a) => a.startsWith("--from="));
const uptoArg = args.find((a) => a.startsWith("--upto="));

// Force local Windows visual driver for this runner (Linux server remains completely independent)
process.env.RPA_DESKTOP_DRIVER = "windows";
if (debugMode) process.env.RPA_DEBUG = "1";

const { runVynfinanceAutomation } = require("../vynfinance.service");

function defaultDates() {
    const now = new Date();
    const dd = String(now.getDate()).padStart(2, "0");
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const yy = String(now.getFullYear()).slice(-2);
    return { from: `01/${mm}/${yy}`, upto: `${dd}/${mm}/${yy}` };
}

(async () => {
    const def = defaultDates();
    const dateFrom = fromArg ? fromArg.split("=")[1] : def.from;
    const dateUpto = uptoArg ? uptoArg.split("=")[1] : def.upto;
    const downloadDir = path.resolve(__dirname, "../../../RPA/downloads");

    console.log("======================================================================");
    console.log("  AUTOVYN RPA - LOCAL WINDOWS VISUAL RUN (SUWALKA 5 REPORTS)");
    console.log("======================================================================");
    console.log(`  Company Code:  ${compCode}`);
    console.log(`  Date Range:    ${dateFrom} -> ${dateUpto}`);
    console.log(`  Download Dir:  ${downloadDir}`);
    console.log(`  Send Email:    ${noEmail ? "NO (--no-email)" : "YES"}`);
    console.log(`  Debug Shots:   ${debugMode ? "ON" : "OFF"}`);
    console.log("  Emergency Stop: Press ESC or move mouse to top-left (0, 0)");
    console.log("======================================================================\n");

    try {
        const result = await runVynfinanceAutomation({
            serverId: 1,
            shortcut: "Suwalka Motors Start-up.rdp",
            compCode,
            dateFrom,
            dateUpto,
            action: "full",
            submitButton: "ok",
            force: true,
            sendEmail: !noEmail,
            downloadDir,
        });

        console.log("\n======================================================================");
        console.log(`  FINAL STATUS:  ${result.status} (success=${result.success})`);
        console.log(`  MESSAGE:       ${result.message}`);
        if (result.mergedFile) {
            console.log(`  MERGED EXCEL:  ${result.mergedFile}`);
            console.log(`  SHEETS (${result.sheets.length}):   ${result.sheets.join(", ")}`);
        }
        console.log("======================================================================\n");
        process.exit(result.success ? 0 : 1);
    } catch (err) {
        console.error("\n[LOCAL-RUN ERROR]", err.stack || err.message);
        process.exit(1);
    }
})();
