/**
 * Autovyn ERP Attendance Report Download Worker (Visual Mode)
 *
 * Runs the attendance report download task with visible browser (headless: false)
 * so you can watch the entire browser automation live on your screen.
 *
 * Usage:
 *   npm run rpa:attendance
 *   or
 *   node routes/rpa/attendance.worker.js
 */

require("dotenv").config();
const { getAttendanceReport } = require("./attendance.service");

function getTimestamp() {
    return new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false });
}

async function runAttendanceTask() {
    console.log(`\n================================================================`);
    console.log(`[RPA-ATTENDANCE ${getTimestamp()}] 🚀 Starting Visual Attendance Report Task...`);
    console.log(`================================================================`);
    console.log(`[RPA-ATTENDANCE] Mode: VISIBLE BROWSER (Chrome will open on your screen)`);
    console.log(`[RPA-ATTENDANCE] Target URL: https://devs.autovyn.com/autovyn/payroll/reports/Attendance_Report`);
    console.log(`[RPA-ATTENDANCE] Button: 'Download Attendance (Single Line)'`);

    try {
        const result = await getAttendanceReport({
            headless: false, // Force browser to open visibly on screen
        });

        console.log(`\n================================================================`);
        console.log(`[RPA-ATTENDANCE ${getTimestamp()}] ✅ TASK COMPLETED SUCCESSFULLY!`);
        console.log(`================================================================`);
        console.log(`[RPA-ATTENDANCE] File Name: ${result.fileName}`);
        console.log(`[RPA-ATTENDANCE] Saved To : ${result.filePath}`);
        console.log(`[RPA-ATTENDANCE] File Size: ${(result.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB (${result.fileSizeBytes} bytes)`);
        console.log(`================================================================\n`);
    } catch (err) {
        console.error(`\n[RPA-ATTENDANCE ${getTimestamp()}] ❌ Task failed with error:`, err.message);
        process.exitCode = 1;
    }
}

runAttendanceTask();
