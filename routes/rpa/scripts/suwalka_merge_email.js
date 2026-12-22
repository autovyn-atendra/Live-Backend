const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
const nodemailer = require("nodemailer");

const DEFAULT_RECIPIENT = process.env.SUWALKA_REPORT_EMAIL || "atendra@autovyn.com";
const REMOVE_TABS_RE = /^(SUMMARY|FINANCE|Branch|DSE|TL)$/i;

function findLatestMatching(dir, regex, minMtimeMs = 0) {
    if (!dir || !fs.existsSync(dir)) return null;
    const files = fs
        .readdirSync(dir)
        .filter((f) => regex.test(f) && /\.(xlsx|csv)$/i.test(f))
        .map((f) => {
            const full = path.join(dir, f);
            const st = fs.statSync(full);
            return { full, mtimeMs: st.mtimeMs, size: st.size };
        })
        .filter((x) => x.size > 0 && x.mtimeMs >= minMtimeMs)
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files.length ? files[0].full : null;
}

function mergeSuwalkaReports({
    downloadDir,
    files = {},
    runStartMs = 0,
    log = (msg) => console.log(`[SUWALKA-MERGE] ${msg}`),
} = {}) {
    const outPath =
        (files.outstanding && fs.existsSync(files.outstanding) ? files.outstanding : null) ||
        findLatestMatching(downloadDir, /Suwalka_Veh_Outstanding/i, runStartMs);

    if (!outPath || !fs.existsSync(outPath)) {
        log(`Master Outstanding file not found in ${downloadDir}`);
        return { mergedFile: null, sheets: [] };
    }

    const delvPath =
        (files.delivery && fs.existsSync(files.delivery) ? files.delivery : null) ||
        findLatestMatching(downloadDir, /Suwalka_Delivery_Register/i, runStartMs);
    const icmPath =
        (files.icm && fs.existsSync(files.icm) ? files.icm : null) ||
        findLatestMatching(downloadDir, /Suwalka_ICM_Register/i, runStartMs);
    const insuPath =
        (files.insurance && fs.existsSync(files.insurance) ? files.insurance : null) ||
        findLatestMatching(downloadDir, /Suwalka_Insurance_Ledger_Outstanding/i, runStartMs);
    const userLogPath =
        (files.userLog && fs.existsSync(files.userLog) ? files.userLog : null) ||
        findLatestMatching(downloadDir, /Suwalka_User_Log_Report/i, runStartMs);

    log(
        `Reports found:\n` +
            `  1. Bill_Wise_Outstanding:        ${outPath}\n` +
            `  2. Delivery_Register:            ${delvPath || "(missing)"}\n` +
            `  3. ICM_Register:                 ${icmPath || "(missing)"}\n` +
            `  4. Insurance_Ledger_Outstanding: ${insuPath || "(missing)"}\n` +
            `  5. User_Log_Report:              ${userLogPath || "(missing)"}`
    );

    const wbMaster = XLSX.readFile(outPath);

    // 1. Remove unwanted default tabs
    for (const s of wbMaster.SheetNames.slice()) {
        if (REMOVE_TABS_RE.test(s.trim())) {
            delete wbMaster.Sheets[s];
            wbMaster.SheetNames = wbMaster.SheetNames.filter((n) => n !== s);
        }
    }

    // 2. Ensure first sheet is named Bill_Wise_Outstanding
    if (wbMaster.SheetNames.length > 0 && wbMaster.SheetNames[0] !== "Bill_Wise_Outstanding") {
        const oldName = wbMaster.SheetNames[0];
        if (!wbMaster.Sheets["Bill_Wise_Outstanding"]) {
            wbMaster.Sheets["Bill_Wise_Outstanding"] = wbMaster.Sheets[oldName];
            delete wbMaster.Sheets[oldName];
            wbMaster.SheetNames[0] = "Bill_Wise_Outstanding";
        }
    }

    // 3. Append secondary reports
    const secondary = [
        { filePath: delvPath, sheetName: "Delivery_Register" },
        { filePath: icmPath, sheetName: "ICM_Register" },
        { filePath: insuPath, sheetName: "Insurance_Ledger_Outstanding" },
        { filePath: userLogPath, sheetName: "User_Log_Report" },
    ];

    for (const item of secondary) {
        if (!item.filePath || !fs.existsSync(item.filePath)) continue;
        try {
            const wbSec = XLSX.readFile(item.filePath);
            const first = wbSec.SheetNames[0];
            if (!first || !wbSec.Sheets[first]) continue;
            const target = item.sheetName.slice(0, 31);
            if (wbMaster.SheetNames.includes(target)) {
                delete wbMaster.Sheets[target];
                wbMaster.SheetNames = wbMaster.SheetNames.filter((n) => n !== target);
            }
            XLSX.utils.book_append_sheet(wbMaster, wbSec.Sheets[first], target);
            log(`Appended sheet '${target}' from ${path.basename(item.filePath)}`);
        } catch (err) {
            log(`Warning: failed reading ${item.filePath}: ${err.message}`);
        }
    }

    // 4. Write genuine .xlsx master file
    const finalXlsx = outPath.replace(/\.(xlsx|csv)(\.csv)?$/i, ".xlsx");
    XLSX.writeFile(wbMaster, finalXlsx);
    log(`Merged workbook saved: ${finalXlsx} (${wbMaster.SheetNames.length} sheets: [${wbMaster.SheetNames.join(", ")}])`);
    return { mergedFile: finalXlsx, sheets: wbMaster.SheetNames };
}

async function sendSuwalkaEmail({
    mergedFile,
    sheets = [],
    dateFrom = "",
    dateUpto = "",
    recipient = DEFAULT_RECIPIENT,
    log = (msg) => console.log(`[SUWALKA-EMAIL] ${msg}`),
} = {}) {
    if (!mergedFile || !fs.existsSync(mergedFile)) {
        log(`Cannot send email: file missing (${mergedFile})`);
        return { sent: false, error: "File not found" };
    }

    const fileName = path.basename(mergedFile);
    const fileSizeKb = Math.round(fs.statSync(mergedFile).size / 1024);
    const todayStr = new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
    const subject = `Suwalka Motors - Daily RPA Consolidated Report (${todayStr}) [${sheets.length || 5} Reports Merged]`;
    const sheetListHtml = (sheets.length ? sheets : ["Bill_Wise_Outstanding", "Delivery_Register", "ICM_Register", "Insurance_Ledger_Outstanding", "User_Log_Report"])
        .map((s) => `<li>${s}</li>`)
        .join("");

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 8px;">
            <h2 style="color: #1a73e8; margin-top: 0;">Autovyn RPA - Suwalka Motors Daily Report</h2>
            <p style="font-size: 14px; color: #333;">Dear Team,</p>
            <p style="font-size: 14px; color: #333;">Please find attached the consolidated daily reports automatically compiled and downloaded from VYNFINANCE ERP.</p>
            <div style="background-color: #f8f9fa; padding: 15px; border-left: 4px solid #1a73e8; margin: 20px 0; border-radius: 4px;">
                <ul style="margin: 0; padding-left: 20px; font-size: 13px; color: #444;">
                    <li><strong>Company:</strong> Suwalka Motors Private Limited</li>
                    <li><strong>Included Sheets (${sheets.length}):</strong><ol style="margin: 5px 0 10px 0; color: #1a73e8; font-weight: bold;">${sheetListHtml}</ol></li>
                    <li><strong>Date Range:</strong> ${dateFrom} to ${dateUpto}</li>
                    <li><strong>Generated At:</strong> ${new Date().toLocaleString("en-IN")}</li>
                    <li><strong>Attachment:</strong> ${fileName} (${fileSizeKb} KB)</li>
                </ul>
            </div>
        </div>
    `;

    const transporters = [
        nodemailer.createTransport({
            service: "gmail",
            auth: { user: "AUTOVYN.MAILER@gmail.com", pass: "lamdgvthpjetawtr" },
        }),
        nodemailer.createTransport({
            service: "gmail",
            auth: { user: "automailerautovyn@gmail.com", pass: "azucvdumhwegelzg" },
        }),
    ];

    for (const tr of transporters) {
        try {
            const info = await tr.sendMail({
                from: `"Autovyn RPA" <${tr.options.auth.user}>`,
                to: recipient,
                subject,
                html,
                attachments: [{ filename: fileName, path: mergedFile }],
            });
            log(`Email sent to ${recipient} (MessageId: ${info.messageId})`);
            return { sent: true, messageId: info.messageId };
        } catch (err) {
            log(`Transporter ${tr.options.auth.user} failed: ${err.message}`);
        }
    }
    return { sent: false, error: "All email transporters failed" };
}

module.exports = { mergeSuwalkaReports, sendSuwalkaEmail };
