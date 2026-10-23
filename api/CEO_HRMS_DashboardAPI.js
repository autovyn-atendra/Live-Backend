const express = require("express");
const router = express.Router();
const dash = require("../routes/CEO_HRMS_Dashboard");

// 1. Headcount & Top Overview Stats
router.post("/getDashboardData", dash.getDashboardData);

// 2. Attendance Multi-day Graph, Shifts & Department Blocks
router.post("/getAttendanceDashboardData", dash.getAttendanceDashboardData);

// 3. Attendance Status Breakdown (Ontime, Early, Late, Absent, Leave, Weekly Off)
router.post("/getAttendanceStatusDashboard", dash.getAttendanceStatusDashboard);
router.post("/getTodayAttendanceSummary", dash.getTodayAttendanceSummary);

// 4. CEO Salary Dashboard (Live read-only from SALARYFILE)
router.post("/getCeoSalaryDashboard", dash.getCeoSalaryDashboard);
router.post("/CeoSalaryDashboard", dash.getCeoSalaryDashboard);
router.post("/getSalaryCardsSummary", dash.getSalaryCardsSummary);

// 5. Employee Drilldowns & Profile
router.post("/getEmployeesByType", dash.getEmployeesByType);
router.post("/getEmployeeDetails", dash.getEmployeeDetails);
router.post("/getEmployeeHistory", dash.getEmployeeHistory);

module.exports = router;
