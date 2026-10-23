const { dbname } = require("../utils/dbconfig");

// ============================================================================
// 1. HEADCOUNT & OVERVIEW STATS (Active, Depts, Designations, New Hires, Trends)
// ============================================================================
exports.getDashboardData = async (req, res) => {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const { range = 6, location = "", month = "", year = new Date().getFullYear(), login_loc, loc_code, Loc_code } = req.body;
        const branchInput = login_loc || loc_code || Loc_code;
        let loginLocFilter = "";
        if (branchInput) {
            const locArray = Array.isArray(branchInput)
                ? branchInput
                : String(branchInput).split(',').map(s => s.trim()).filter(Boolean);
            if (locArray.length > 0) {
                const locValues = locArray.map(l => `'${String(l).replace(/'/g, "''")}'`).join(",");
                loginLocFilter = `AND EM.LOCATION IN (${locValues})`;
            }
        }

        // Get current date info
        const currentDate = new Date();
        const currentYear = currentDate.getFullYear();
        const currentMonth = currentDate.getMonth() + 1;

        // Calculate months based on range
        const months = [];
        for (let i = range - 1; i >= 0; i--) {
            const date = new Date(currentYear, currentMonth - 1 - i, 1);
            months.push({
                month: date.toLocaleString('default', { month: 'short' }),
                year: date.getFullYear(),
                monthNum: date.getMonth() + 1
            });
        }

        // Base URL for photos
        const BASE_URL = process.env.DOC_BASE_URL || process.env.NEXT_PUBLIC_imagepath || "https://erp.autovyn.com/backend/fetch?filePath=";

        // Query 1: Total Employees (Strictly matching user's active employee query)
        const [totalEmployeesResult] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
`);
        const totalEmployees = totalEmployeesResult[0]?.count || 0;

        // Query 2: Active Employees
        const [activeEmployeesResult] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
`);
        const activeEmployees = activeEmployeesResult[0]?.count || 0;

        // Query 3: Total Departments
        const [departmentsResult] = await sequelize.query(`
SELECT COUNT(DISTINCT DIVISION) as count FROM EMPLOYEEMASTER EM
WHERE DIVISION IS NOT NULL AND DIVISION != '' AND DIVISION != '0'
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
`);
        const departments = departmentsResult[0]?.count || 0;

        // Query 4: Total Designations
        const [designationsResult] = await sequelize.query(`
SELECT COUNT(DISTINCT EMPLOYEEDESIGNATION) as count FROM EMPLOYEEMASTER EM
WHERE EMPLOYEEDESIGNATION IS NOT NULL AND EMPLOYEEDESIGNATION != ''
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL) 
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
${loginLocFilter}
`);
        const designations = designationsResult[0]?.count || 0;

        // Query 5: New Hires This Month
        const currentMonthStart = `${currentYear}-${String(currentMonth).padStart(2, '0')}-01`;
        const [newHiresResult] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE CAST(EM.CURRENTJOINDATE AS DATE) >= '${currentMonthStart}'
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
`);
        const newHires = newHiresResult[0]?.count || 0;

        // Get previous month's data for percentages
        const prevMonthStart = new Date(currentYear, currentMonth - 2, 1);
        const prevMonthStartStr = `${prevMonthStart.getFullYear()}-${String(prevMonthStart.getMonth() + 1).padStart(2, '0')}-01`;
        const [prevTotalResult] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
`);
        const [prevActiveResult] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
`);
        const [prevNewHiresResult] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE CAST(EM.CURRENTJOINDATE AS DATE) >= '${prevMonthStartStr}'
AND CAST(EM.CURRENTJOINDATE AS DATE) < '${currentMonthStart}'
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
`);

        // Calculate percentages
        const totalPercentage = prevTotalResult[0]?.count && prevTotalResult[0]?.count > 0 ?
            ((totalEmployees - prevTotalResult[0]?.count) / prevTotalResult[0]?.count * 100).toFixed(1) : 0;
        const activePercentage = prevActiveResult[0]?.count && prevActiveResult[0]?.count > 0 ?
            ((activeEmployees - prevActiveResult[0]?.count) / prevActiveResult[0]?.count * 100).toFixed(1) : 0;
        const newHiresPercentage = prevNewHiresResult[0]?.count && prevNewHiresResult[0]?.count > 0 ?
            ((newHires - prevNewHiresResult[0]?.count) / prevNewHiresResult[0]?.count * 100).toFixed(1) :
            (newHires > 0 ? 100 : 0);

        // Query 6: Employee Overview - Monthly trend based on range
        const monthlyTrend = [];
        for (const monthData of months) {
            const monthEnd = new Date(monthData.year, monthData.monthNum, 0);
            const monthEndStr = `${monthData.year}-${String(monthData.monthNum).padStart(2, '0')}-${String(monthEnd.getDate()).padStart(2, '0')}`;
            const [totalUpToMonth] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
AND (EM.CURRENTJOINDATE <= '${monthEndStr}' OR EM.CURRENTJOINDATE IS NULL)
${loginLocFilter}
`);
            const [totalactive] = await sequelize.query(`
SELECT COUNT(*) as count FROM EMPLOYEEMASTER EM
WHERE (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
AND (EM.CURRENTJOINDATE <= '${monthEndStr}' OR EM.CURRENTJOINDATE IS NULL)
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE > '${monthEndStr}' OR EM.LASTWOR_DATE = '')
${loginLocFilter}
`);
            monthlyTrend.push({
                month: monthData.month,
                total: totalUpToMonth[0]?.count || 0,
                active: totalactive[0]?.count || 0
            });
        }

        // Query 7: Employees by Department
        let departmentWhereClause = "";
        let departmentJoinDateFilter = "";
        if (location) {
            departmentWhereClause = `AND M85.Misc_Name = '${location}'`;
        }
        if (month) {
            const monthNum = getMonthNumber(month);
            const monthYear = year || new Date().getFullYear();
            const monthEnd = new Date(monthYear, monthNum, 0);
            const monthEndStr = `${monthYear}-${String(monthNum).padStart(2, '0')}-${String(monthEnd.getDate()).padStart(2, '0')}`;
            departmentJoinDateFilter = `
AND (EM.CURRENTJOINDATE <= '${monthEndStr}' OR EM.CURRENTJOINDATE IS NULL)
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE > '${monthEndStr}' OR EM.LASTWOR_DATE = '')
`;
        } else {
            departmentJoinDateFilter = `AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')`;
        }

        const [employeesByDepartment] = await sequelize.query(`
SELECT
    ISNULL(M68.Misc_Name, 'Unassigned') as department,
    COUNT(*) as count
FROM EMPLOYEEMASTER EM
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
LEFT JOIN MISC_MST M85 ON M85.Misc_Type = 85 AND M85.Misc_Code = EM.LOCATION AND (ISNULL(M85.Export_Type, 0) < 3)
WHERE (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${loginLocFilter}
${departmentWhereClause}
${departmentJoinDateFilter}
GROUP BY M68.Misc_Name
ORDER BY count DESC
`);

        // Query 8: Recent Joiners
        const [recentJoinersRaw] = await sequelize.query(`
SELECT TOP 6
    EM.EMPCODE,
    EM.EMPFIRSTNAME,
    EM.EMPLASTNAME,
    EM.EMPLOYEEDESIGNATION,
    M68.Misc_Name as DEPARTMENT,
    M85.Misc_Name as LOCATION,
    EM.CURRENTJOINDATE,
    ED.DOC_PATH as photoPath
FROM EMPLOYEEMASTER EM
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
LEFT JOIN MISC_MST M85 ON M85.Misc_Type = 85 AND M85.Misc_Code = EM.LOCATION AND (ISNULL(M85.Export_Type, 0) < 3)
LEFT JOIN EMP_DOCS ED ON ED.EMP_CODE = EM.EMPCODE AND ED.columndoc_type = 'EMPLOYEE' AND ED.Seq_No = 1 AND (ISNULL(ED.export_type, 0) < 3)
WHERE (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
${loginLocFilter}
ORDER BY EM.CURRENTJOINDATE DESC
`);

        const recentJoiners = recentJoinersRaw.map(emp => {
            let photoUrl = null;
            if (emp.photoPath && emp.photoPath.trim() !== '') {
                let cleanPath = emp.photoPath.replace(/\\/g, '/');
                cleanPath = cleanPath.replace(/^\/+/, '');
                const encodedPath = encodeURIComponent(cleanPath);
                photoUrl = `${BASE_URL}${encodedPath}`;
            }
            return {
                empcode: emp.EMPCODE,
                name: `${emp.EMPFIRSTNAME || ''} ${emp.EMPLASTNAME || ''}`.trim(),
                designation: emp.EMPLOYEEDESIGNATION,
                department: emp.DEPARTMENT,
                location: emp.LOCATION,
                joiningDate: emp.CURRENTJOINDATE,
                photoUrl: photoUrl
            };
        });

        // Query 9: Employees by Location
        const [employeesByLocation] = await sequelize.query(`
SELECT
    ISNULL(M85.Misc_Name, 'Unknown') as location,
    COUNT(*) as count
FROM EMPLOYEEMASTER EM
LEFT JOIN MISC_MST M85 ON M85.Misc_Type = 85 AND M85.Misc_Code = EM.LOCATION AND (ISNULL(M85.Export_Type, 0) < 3)
WHERE (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
${loginLocFilter}
GROUP BY M85.Misc_Name
ORDER BY count DESC
`);

        const [allLocations] = await sequelize.query(`
SELECT DISTINCT
    M85.Misc_Name as location
FROM EMPLOYEEMASTER EM
LEFT JOIN MISC_MST M85 ON M85.Misc_Type = 85 AND M85.Misc_Code = EM.LOCATION AND (ISNULL(M85.Export_Type, 0) < 3)
WHERE M85.Misc_Name IS NOT NULL
${loginLocFilter}
ORDER BY M85.Misc_Name ASC
`);

        res.status(200).send({
            success: true,
            data: {
                stats: {
                    totalEmployees,
                    activeEmployees,
                    departments,
                    designations,
                    newHires,
                    locations: employeesByLocation.length,
                    percentages: {
                        total: totalPercentage,
                        active: activePercentage,
                        newHires: newHiresPercentage
                    }
                },
                monthlyTrend,
                employeesByDepartment,
                recentJoiners,
                employeesByLocation,
                allLocations
            }
        });

    } catch (err) {
        console.error("Dashboard API Error:", err);
        res.status(500).send({
            success: false,
            message: "Error fetching dashboard data",
            error: err.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

function getMonthNumber(monthName) {
    const months = {
        'Jan': 1, 'Feb': 2, 'Mar': 3, 'Apr': 4, 'May': 5, 'Jun': 6,
        'Jul': 7, 'Aug': 8, 'Sep': 9, 'Oct': 10, 'Nov': 11, 'Dec': 12
    };
    return months[monthName] || 0;
}

// ============================================================================
// 2. MULTI-DAY ATTENDANCE GRAPH, SHIFTS & DEPARTMENT BLOCKS (From hrmsreport)
// ============================================================================
exports.getAttendanceDashboardData = async (req, res) => {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const { Loc_code, selectedDate, shiftstarttime, dept_code, from_date, to_date } = req.body;

        let date = selectedDate;
        if (!date) {
            const today = new Date();
            date = today.toISOString().split("T")[0];
        }

        let startDate = from_date;
        let endDate = to_date || date;
        if (!startDate) {
            const d = new Date(endDate);
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, "0");
            startDate = `${y}-${m}-01`;
        }
        if (new Date(startDate) > new Date(endDate)) {
            const tmp = startDate;
            startDate = endDate;
            endDate = tmp;
        }

        // Clean direct LOCATION IN filter
        let locFilter = "";
        const locInput = Loc_code || req.body.login_loc || req.body.loc_code;
        if (locInput) {
            const locArray = Array.isArray(locInput)
                ? locInput
                : String(locInput).split(",").map(s => s.trim()).filter(Boolean);
            if (locArray.length > 0) {
                const locValues = locArray.map(l => `'${String(l).replace(/'/g, "''")}'`).join(",");
                locFilter = `AND EM.LOCATION IN (${locValues})`;
            }
        }

        const shiftVal = req.body.shift || req.body.shiftstarttime;
        let shiftFilter = "";
        if (shiftVal !== undefined && shiftVal !== null && shiftVal !== "") {
            shiftFilter = `AND EM.EMP_SHIFT = '${String(shiftVal).replace(/'/g, "''")}'`;
        }

        let deptFilter = "";
        if (dept_code && dept_code !== "") {
            deptFilter = `AND EM.Division = '${dept_code}'`;
        }

        // Query 1: Shifts (From Misc_Mst where Misc_Type = 90 matched with active employees)
        const shiftQuery = `
SELECT DISTINCT
    M.Misc_Code,
    M.Misc_Name,
    M.Misc_Add1,
    M.Misc_Add2,
    CONCAT(M.Misc_Name, ' (', ISNULL(M.Misc_Add1, ''), ' - ', ISNULL(M.Misc_Add2, ''), ')') AS ShiftTitle
FROM Misc_Mst M WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK)
    ON EM.EMP_SHIFT = M.Misc_Code
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND M.Misc_Type = 90
  AND (ISNULL(M.Export_Type, 0) < 3)
  ${locFilter}
ORDER BY M.Misc_Name, M.Misc_Code;
`;

        // Cap day-wise graph at yesterday (1 day before today)
        const todayObj = new Date();
        const todayStr = todayObj.toISOString().split("T")[0];
        const yesterdayObj = new Date(todayObj);
        yesterdayObj.setDate(todayObj.getDate() - 1);
        const yesterdayStr = yesterdayObj.toISOString().split("T")[0];

        let graphEndDate = endDate;
        if (graphEndDate >= todayStr) {
            graphEndDate = yesterdayStr;
        }

        // Query 2: Day-wise attendance graph data (Strictly matching user queries)
        const graphQuery = `
SELECT
    CONVERT(VARCHAR(10), A.dateoffice, 120) AS DATE_LABEL,
    DATENAME(WEEKDAY, A.dateoffice) AS DAY_NAME,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.status))) = 'P' THEN A.Emp_Code END) AS PRESENT,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.status))) = 'A' THEN A.Emp_Code END) AS ABSENT,
    COUNT(DISTINCT CASE WHEN M.Misc_Type = 92 AND M.Assessable_Column IS NOT NULL THEN A.Emp_Code END) AS ON_LEAVE,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.status))) = 'WO' THEN A.Emp_Code END) AS WEEKLY_OFF,
    COUNT(DISTINCT A.Emp_Code) AS TOTAL
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK)
    ON A.Emp_Code = EM.EMPCODE
LEFT JOIN Misc_Mst M WITH (NOLOCK)
    ON M.Misc_Code = A.mipunch_reason
   AND M.Misc_Type = 92
   AND M.Assessable_Column IS NOT NULL
   AND (ISNULL(M.Export_Type, 0) < 3)
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND A.dateoffice >= :startDate AND A.dateoffice < DATEADD(DAY, 1, :endDate)
  ${locFilter}
  ${deptFilter}
  ${shiftFilter}
GROUP BY CONVERT(VARCHAR(10), A.dateoffice, 120), DATENAME(WEEKDAY, A.dateoffice)
ORDER BY DATE_LABEL ASC;
`;

        // Query 3: Department Stats Blocks
        const deptStatsQuery = `
;WITH AT_DEDUP AS (
    SELECT
      AT.*,
      M.Assessable_Column,
      ROW_NUMBER() OVER (
        PARTITION BY AT.Emp_Code, CAST(AT.DATEOFFICE AS DATE)
        ORDER BY 
          CASE WHEN ISNULL(M.Assessable_Column, 0) >= 1 THEN 0 ELSE 1 END,
          CASE WHEN AT.IN1 IS NOT NULL THEN 0 ELSE 1 END,
          CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.flag, '')))) = 'P' OR UPPER(LTRIM(RTRIM(ISNULL(AT.status, '')))) = 'P' THEN 0 ELSE 1 END,
          AT.DATEOFFICE DESC
      ) AS rn
    FROM attendancetable AT WITH (NOLOCK)
    LEFT JOIN Misc_Mst M WITH (NOLOCK)
      ON AT.mipunch_reason = M.Misc_Code AND M.Misc_Type = 92 AND (ISNULL(M.Export_Type, 0) < 3)
    WHERE CAST(AT.DATEOFFICE AS DATE) = :selectedDate
)
SELECT
    MM.Misc_Code AS DEPT_CODE,
    MM.Misc_Name AS DEPT_NAME,
    COUNT(EM.EmpCode) AS TOTAL,
    COUNT(
      CASE
        WHEN ISNULL(AT.Assessable_Column, 0) >= 1 THEN NULL
        WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.STATUS, '')))) = 'WO' OR UPPER(LTRIM(RTRIM(ISNULL(AT.FLAG, '')))) = 'WO' THEN NULL
        WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.FLAG, '')))) = 'P' OR UPPER(LTRIM(RTRIM(ISNULL(AT.STATUS, '')))) = 'P' THEN 1
      END
    ) AS PRESENT,
    COUNT(
      CASE
        WHEN ISNULL(AT.Assessable_Column, 0) >= 1 THEN NULL
        WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.STATUS, '')))) = 'WO' OR UPPER(LTRIM(RTRIM(ISNULL(AT.FLAG, '')))) = 'WO' THEN NULL
        WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.FLAG, '')))) = 'A' OR UPPER(LTRIM(RTRIM(ISNULL(AT.STATUS, '')))) = 'A' OR AT.Emp_Code IS NULL THEN 1
      END
    ) AS ABSENT,
    COUNT(
      CASE
        WHEN ISNULL(AT.Assessable_Column, 0) >= 1 THEN 1
      END
    ) AS ON_LEAVE
FROM MISC_MST MM
LEFT JOIN EmployeeMaster EM
    ON EM.Division = MM.Misc_Code
    AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
    AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
    ${locFilter}
    ${shiftFilter}
LEFT JOIN AT_DEDUP AT
    ON LTRIM(RTRIM(CONVERT(varchar(50), AT.Emp_Code))) = LTRIM(RTRIM(CONVERT(varchar(50), EM.EmpCode)))
    AND AT.rn = 1
WHERE
    MM.Misc_Type = 68
    AND ISNULL(MM.Export_Type,0) < 3
GROUP BY MM.Misc_Code, MM.Misc_Name
ORDER BY MM.Misc_Name
`;

        // Query 4: Employee List for Department
        const employeeQuery = `
;WITH AT_DEDUP AS (
    SELECT
      AT.*,
      M.Assessable_Column,
      M.Misc_Name AS LEAVE_NAME,
      ROW_NUMBER() OVER (
        PARTITION BY AT.Emp_Code, CAST(AT.DATEOFFICE AS DATE)
        ORDER BY 
          CASE WHEN ISNULL(M.Assessable_Column, 0) >= 1 THEN 0 ELSE 1 END,
          CASE WHEN AT.IN1 IS NOT NULL THEN 0 ELSE 1 END,
          CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.flag, '')))) = 'P' OR UPPER(LTRIM(RTRIM(ISNULL(AT.status, '')))) = 'P' THEN 0 ELSE 1 END,
          AT.DATEOFFICE DESC
      ) AS rn
    FROM attendancetable AT WITH (NOLOCK)
    LEFT JOIN Misc_Mst M WITH (NOLOCK)
      ON AT.mipunch_reason = M.Misc_Code AND M.Misc_Type = 92 AND (ISNULL(M.Export_Type, 0) < 3)
    WHERE CAST(AT.DATEOFFICE AS DATE) = :selectedDate
)
SELECT
    EM.EmpCode                                        AS EMP_CODE,
    EM.EmpFirstName                                   AS EMP_NAME,
    EM.EMPLOYEEDesignation                            AS DESIGNATION,
    EM.EmployeeType                                   AS EMPLOYEE_TYPE,
    DEPT.Misc_Name                                    AS DEPARTMENT,
    CONVERT(VARCHAR(8), AT.IN1, 108)                  AS LOGIN_TIME,
    CONVERT(VARCHAR(8), AT.OUT1, 108)                 AS LOGOUT_TIME,
    AT.STATUS                                         AS ATTENDANCE_STATUS,
    CASE
        WHEN ISNULL(AT.Assessable_Column, 0) >= 1 THEN 'LEAVE'
        WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.STATUS, '')))) = 'WO' OR UPPER(LTRIM(RTRIM(ISNULL(AT.FLAG, '')))) = 'WO' THEN 'WEEKLY OFF'
        WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.FLAG, '')))) = 'P' OR UPPER(LTRIM(RTRIM(ISNULL(AT.STATUS, '')))) = 'P' THEN 'PRESENT'
        WHEN UPPER(LTRIM(RTRIM(ISNULL(AT.FLAG, '')))) = 'A' OR UPPER(LTRIM(RTRIM(ISNULL(AT.STATUS, '')))) = 'A' OR AT.Emp_Code IS NULL THEN 'ABSENT'
        ELSE 'ABSENT'
    END                                                AS PUNCH_STATUS,
    ED.DOC_PATH                                       AS PHOTO_PATH
FROM EmployeeMaster EM
LEFT JOIN AT_DEDUP AT
       ON LTRIM(RTRIM(CONVERT(varchar(50), AT.Emp_Code))) = LTRIM(RTRIM(CONVERT(varchar(50), EM.EmpCode)))
      AND AT.rn = 1
LEFT JOIN MISC_MST DEPT
       ON DEPT.Misc_Type = 68
      AND DEPT.Misc_Code = EM.Division
      AND ISNULL(DEPT.Export_Type,0) < 3
LEFT JOIN EMP_DOCS ED
       ON ED.EMP_CODE = EM.EmpCode
      AND ED.columndoc_type = 'EMPLOYEE'
      AND ED.Seq_No = 1
      AND ISNULL(ED.export_type,0) < 3
WHERE 1=1
    AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
    AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
    ${locFilter}
    ${deptFilter}
    ${shiftFilter}
ORDER BY EM.EmpFirstName
`;

        // Query 5: Pending Leaves
        const pendingLeaveListQuery = `
SELECT
    EM.EmpCode                                      AS EMP_CODE,
    CONCAT(EM.EmpFirstName, ' ', EM.EmpLastName)     AS EMP_NAME,
    DEPT.Misc_Name                                  AS DEPARTMENT,
    CAST(AT.DATEOFFICE AS DATE)                     AS LEAVE_DATE,
    AT.Leave_applied_on                             AS APPLIED_ON,
    LM.Misc_Name                                   AS LEAVE_TYPE,
    'Pending'                                       AS STATUS
FROM attendancetable AT
INNER JOIN EmployeeMaster EM
    ON AT.Emp_Code = EM.EmpCode
    AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
    AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
    ${locFilter}
    ${shiftFilter}
LEFT JOIN MISC_MST DEPT
    ON DEPT.Misc_Type = 68
    AND DEPT.Misc_Code = EM.Division
    AND ISNULL(DEPT.Export_Type,0) < 3
LEFT JOIN MISC_MST LM
    ON LM.Misc_Type = 92
    AND LM.Misc_Code = AT.mipunch_reason
WHERE (AT.leaveaprdate IS NULL OR AT.leaveaprdate = '')
  AND AT.Leave_applied_on IS NOT NULL
  AND CAST(AT.DATEOFFICE AS DATE) >= :selectedDate
ORDER BY AT.DATEOFFICE ASC
`;

        const [shifts] = await sequelize.query(shiftQuery, { replacements: { selectedDate: date } });
        const [graphData] = await sequelize.query(graphQuery, { replacements: { startDate, endDate: graphEndDate } });
        const [deptStats] = await sequelize.query(deptStatsQuery, { replacements: { selectedDate: date } });
        const [pendingLeaves] = await sequelize.query(pendingLeaveListQuery, { replacements: { selectedDate: date } });

        const [employees] = await sequelize.query(employeeQuery, { replacements: { selectedDate: date } });

        // Date range absent & present metrics matching user queries
        const rangeSummaryQuery = `
SELECT 
    COUNT(CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'A' THEN 1 END) AS totalRangeAbsent,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'A' THEN A.Emp_Code END) AS uniqueRangeAbsent,
    COUNT(CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'P' THEN 1 END) AS totalRangePresent,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'P' THEN A.Emp_Code END) AS uniqueRangePresent
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON A.Emp_Code = EM.EMPCODE
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND CAST(A.dateoffice AS DATE) >= :startDate
  AND CAST(A.dateoffice AS DATE) <= :endDate
  ${locFilter}
  ${shiftFilter}
`;
        const todaySummaryQuery = `
SELECT 
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'P' THEN A.Emp_Code END) AS todayPresent,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'A' THEN A.Emp_Code END) AS todayAbsent,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.status))) = 'WO' OR UPPER(LTRIM(RTRIM(A.flag))) = 'WO' THEN A.Emp_Code END) AS todayWO
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON A.Emp_Code = EM.EMPCODE
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND A.dateoffice >= :selectedDate AND A.dateoffice < DATEADD(DAY, 1, :selectedDate)
  ${locFilter}
  ${shiftFilter}
`;
        const [rangeSummary] = await sequelize.query(rangeSummaryQuery, { replacements: { startDate, endDate } });
        const [todaySummary] = await sequelize.query(todaySummaryQuery, { replacements: { selectedDate: date } });

        const rangeStats = {
            startDate,
            endDate,
            selectedDate: date,
            todayPresent: todaySummary[0]?.todayPresent || 0,
            todayAbsent: todaySummary[0]?.todayAbsent || 0,
            todayWO: todaySummary[0]?.todayWO || 0,
            totalRangeAbsent: rangeSummary[0]?.totalRangeAbsent || 0,
            uniqueRangeAbsent: rangeSummary[0]?.uniqueRangeAbsent || 0,
            totalRangePresent: rangeSummary[0]?.totalRangePresent || 0,
            uniqueRangePresent: rangeSummary[0]?.uniqueRangePresent || 0
        };

        const BASE_URL = process.env.DOC_BASE_URL || process.env.NEXT_PUBLIC_imagepath || "https://erp.autovyn.com/backend/fetch?filePath=";
        const employeeList = employees.map(emp => ({
            ...emp,
            PHOTO_URL: emp.PHOTO_PATH ? `${BASE_URL}${emp.PHOTO_PATH}` : null,
        }));
        const employeesData = {
            all: employeeList,
            present: employeeList.filter(e => e.PUNCH_STATUS === "PRESENT"),
            absent: employeeList.filter(e => e.PUNCH_STATUS === "ABSENT"),
            rangeStats
        };

        res.status(200).json({
            success: true,
            date: date,
            result: {
                shifts,
                graphData,
                deptStats,
                employees: employeesData,
                pendingLeaves,
                rangeStats
            },
        });

    } catch (err) {
        console.error("getAttendanceDashboardData Error:", err);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

// ============================================================================
// 3. ATTENDANCE STATUS BREAKDOWN (Ontime, Early, Late, Absent, Leave, WO)
// ============================================================================
exports.getAttendanceStatusDashboard = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const data = req.body;
        const selectedDate = data.selectedDate;
        const region = data.region;
        const channel = data.channel;
        const Cluster = data.Cluster;
        const location = data.location;
        const section = data.section;
        const department = data.department;
        const designation = data.designation;
        const emptype = data.emptype;
        const empcode = data.empcode;
        const LeftEmp = data.LeftEmp;

        if (!selectedDate) {
            return res.status(400).json({
                success: false,
                message: "selectedDate is required",
            });
        }

        let employeeWhere = `(EM.EXPORT_TYPE < 3 OR EM.EXPORT_TYPE IS NULL)\n`;
        const replacements = { selectedDate };

        if (region) employeeWhere += `AND EM.SAL_REGION IN (${region})\n`;
        if (channel) employeeWhere += `AND EM.CHANNEL IN (${channel})\n`;
        if (Cluster) employeeWhere += `AND EM.CLUSTER IN (${Cluster})\n`;
        if (location) {
            const locArr = Array.isArray(location)
                ? location
                : String(location).split(",").map((s) => s.trim()).filter(Boolean);
            if (locArr.length > 0) {
                const lList = locArr.map((x) => `'${String(x).replace(/'/g, "''")}'`).join(",");
                employeeWhere += `AND EM.LOCATION IN (${lList})\n`;
            }
        }
        if (section) employeeWhere += `AND EM.SECTION IN (${section})\n`;
        if (department) employeeWhere += `AND EM.DIVISION IN (${department})\n`;
        if (designation) {
            const desigList = designation.split(",").map((d) => `'${d.trim().replace(/'/g, "''")}'`).join(",");
            employeeWhere += `AND EM.EMPLOYEEDESIGNATION IN (${desigList})\n`;
        }
        if (emptype) employeeWhere += `AND EM.EMPTYPE IN (${emptype})\n`;
        if (empcode) {
            const empList = empcode.split(",").map((e) => `'${e.trim().replace(/'/g, "''")}'`).join(",");
            employeeWhere += `AND EM.EMPCODE IN (${empList})\n`;
        }

        if (LeftEmp == 1) {
            employeeWhere += `
AND (
EM.LASTWOR_DATE IS NULL
OR EM.LASTWOR_DATE = ''
OR EM.LASTWOR_DATE > @SelectedDate
)
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
`;
        } else {
            employeeWhere += `
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
`;
        }

        let attendanceLocationFilter = "";
        const locInput = data.Loc_code || data.login_loc || data.loc_code;
        if (locInput) {
            const locArray = Array.isArray(locInput)
                ? locInput
                : String(locInput).split(",").map(s => s.trim()).filter(Boolean);
            if (locArray.length > 0) {
                const locList = locArray.map((x) => `'${String(x).replace(/'/g, "''")}'`).join(",");
                attendanceLocationFilter = `\nAND EM.LOCATION IN (${locList})\n`;
            }
        }

        if (data.dept_code) {
            employeeWhere += `\nAND EM.DIVISION = '${String(data.dept_code).replace(/'/g, "''")}'\n`;
        }

        const shiftVal = data.shift || data.shiftstarttime;
        if (shiftVal !== undefined && shiftVal !== null && shiftVal !== "") {
            employeeWhere += `\nAND EM.EMP_SHIFT = '${String(shiftVal).replace(/'/g, "''")}'\n`;
        }

        const query = `
DECLARE @SelectedDate DATE = :selectedDate;
;WITH AT_DEDUP AS (
    SELECT
        A.Emp_Code,
        A.dateoffice,
        A.mipunch_reason,
        A.flag,
        A.status,
        A.IN1,
        A.IN2,
        A.OUT1,
        A.SHIFTSTARTTIME,
        A.PRESENTVALUE,
        A.ABSENTVALUE,
        A.WO_VALUE,
        M.Assessable_Column,
        M.Misc_Name AS LEAVE_NAME,
        ROW_NUMBER() OVER (
            PARTITION BY A.Emp_Code, CAST(A.dateoffice AS DATE)
            ORDER BY
                CASE WHEN ISNULL(M.Assessable_Column, 0) >= 1 THEN 0 ELSE 1 END,
                CASE WHEN A.IN1 IS NOT NULL THEN 0 ELSE 1 END,
                CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(A.flag, '')))) = 'P' OR UPPER(LTRIM(RTRIM(ISNULL(A.status, '')))) = 'P' THEN 0 ELSE 1 END,
                A.dateoffice DESC
        ) AS rn
    FROM attendancetable A WITH (NOLOCK)
    LEFT JOIN Misc_Mst M WITH (NOLOCK)
        ON A.mipunch_reason = M.Misc_Code
       AND M.Misc_Type = 92
       AND (ISNULL(M.Export_Type, 0) < 3)
    WHERE A.dateoffice >= @SelectedDate AND A.dateoffice < DATEADD(DAY, 1, @SelectedDate)
),
EMP_DEDUP AS (
    SELECT
        EM.EMPCODE,
        EM.TITLE,
        EM.EMPFIRSTNAME,
        EM.EMPLASTNAME,
        EM.SAL_REGION,
        EM.CHANNEL,
        EM.CLUSTER,
        EM.LOCATION,
        EM.SECTION,
        EM.DIVISION,
        EM.EMPLOYEEDESIGNATION,
        ROW_NUMBER() OVER (
            PARTITION BY EM.EMPCODE 
            ORDER BY 
                CASE WHEN EM.Export_Type < 3 OR EM.Export_Type IS NULL THEN 0 ELSE 1 END,
                EM.CURRENTJOINDATE DESC
        ) AS emp_rn
    FROM EMPLOYEEMASTER EM WITH (NOLOCK)
    WHERE ${employeeWhere}
      ${attendanceLocationFilter}
),
EmployeeData AS
(
    SELECT
        EM.EMPCODE,
        CONCAT(
            ISNULL(EM.TITLE, ''),
            ' ',
            ISNULL(EM.EMPFIRSTNAME, ''),
            ' ',
            ISNULL(EM.EMPLASTNAME, '')
        ) AS EmployeeName,
        EM.SAL_REGION,
        EM.CHANNEL,
        EM.CLUSTER,
        EM.LOCATION,
        (
            SELECT TOP 1 MISC_NAME
            FROM MISC_MST
            WHERE MISC_TYPE = 85
            AND MISC_CODE = EM.LOCATION
        ) AS LOCATION_NAME,
        EM.SECTION,
        EM.DIVISION,
        (
            SELECT TOP 1 MISC_NAME
            FROM MISC_MST
            WHERE MISC_TYPE = 68
            AND MISC_CODE = EM.DIVISION
            AND ISNULL(EXPORT_TYPE, 0) < 3
        ) AS DEPARTMENT_NAME,
        EM.EMPLOYEEDESIGNATION,
        AT.DATEOFFICE,
        AT.STATUS,
        AT.FLAG,
        AT.IN1,
        AT.IN2,
        AT.OUT1,
        AT.SHIFTSTARTTIME,
        AT.PRESENTVALUE,
        AT.ABSENTVALUE,
        AT.WO_VALUE,
        AT.Assessable_Column,
        AT.LEAVE_NAME,
        DATEADD(
            MINUTE,
            (
                FLOOR(ISNULL(AT.SHIFTSTARTTIME, 0)) * 60
                +
                ROUND(
                    (
                        ISNULL(AT.SHIFTSTARTTIME, 0)
                        -
                        FLOOR(ISNULL(AT.SHIFTSTARTTIME, 0))
                    ) * 100,
                    0
                )
            ),
            CAST(@SelectedDate AS DATETIME)
        ) AS ShiftStartDateTime
    FROM EMP_DEDUP EM
    INNER JOIN AT_DEDUP AT
        ON LTRIM(RTRIM(CONVERT(varchar(50), AT.Emp_Code))) = LTRIM(RTRIM(CONVERT(varchar(50), EM.EMPCODE)))
       AND AT.rn = 1
    WHERE EM.emp_rn = 1
),
StatusData AS
(
    SELECT
        *,
        CASE
            WHEN UPPER(LTRIM(RTRIM(ISNULL(STATUS, '')))) = 'WO' OR UPPER(LTRIM(RTRIM(ISNULL(FLAG, '')))) = 'WO' THEN 'WEEKLY OFF'
            WHEN ISNULL(Assessable_Column, 0) >= 1 THEN 'LEAVE'
            WHEN UPPER(LTRIM(RTRIM(ISNULL(FLAG, '')))) = 'P' OR UPPER(LTRIM(RTRIM(ISNULL(STATUS, '')))) = 'P' THEN
                CASE
                    WHEN IN1 IS NOT NULL AND CAST(IN1 AS TIME) < CAST(ShiftStartDateTime AS TIME) THEN 'EARLY'
                    WHEN IN1 IS NOT NULL AND CAST(IN1 AS TIME) = CAST(ShiftStartDateTime AS TIME) THEN 'ONTIME'
                    WHEN IN1 IS NOT NULL AND CAST(IN1 AS TIME) > CAST(ShiftStartDateTime AS TIME) THEN 'LATE'
                    ELSE 'PRESENT'
                END
            WHEN UPPER(LTRIM(RTRIM(ISNULL(FLAG, '')))) = 'A' THEN 'ABSENT'
            ELSE 'OTHER'
        END AS AttendanceStatus
    FROM EmployeeData
)
SELECT
    EMPCODE,
    EmployeeName,
    SAL_REGION,
    CHANNEL,
    CLUSTER,
    LOCATION,LOCATION_NAME,
    SECTION,
    DIVISION,
    DEPARTMENT_NAME,
    EMPLOYEEDESIGNATION,
    DATEOFFICE,
    STATUS,
    FLAG,
    IN1,
    IN2,
    OUT1,
    SHIFTSTARTTIME,
    ShiftStartDateTime,
    AttendanceStatus,
    LEAVE_NAME
FROM StatusData
ORDER BY
    DIVISION,
    EmployeeName;
`;

        const [rows] = await sequelize.query(query, { replacements });

        const summary = {
            total: rows.length,
            ontime: rows.filter((x) => x.AttendanceStatus === "ONTIME").length,
            early: rows.filter((x) => x.AttendanceStatus === "EARLY").length,
            late: rows.filter((x) => x.AttendanceStatus === "LATE").length,
            absent: rows.filter((x) => x.AttendanceStatus === "ABSENT").length,
            onLeave: rows.filter((x) => x.AttendanceStatus === "LEAVE").length,
            weeklyOff: rows.filter((x) => x.AttendanceStatus === "WEEKLY OFF").length,
        };

        const departmentMap = {};
        rows.forEach((row) => {
            const department = row.DEPARTMENT_NAME || row.DIVISION || "Unknown";
            if (!departmentMap[department]) {
                departmentMap[department] = {
                    department,
                    total: 0,
                    ontime: 0,
                    early: 0,
                    late: 0,
                    absent: 0,
                    onLeave: 0,
                    weeklyOff: 0,
                };
            }
            const item = departmentMap[department];
            item.total++;
            switch (row.AttendanceStatus) {
                case "ONTIME": item.ontime++; break;
                case "EARLY": item.early++; break;
                case "LATE": item.late++; break;
                case "ABSENT": item.absent++; break;
                case "LEAVE": item.onLeave++; break;
                case "WEEKLY OFF": item.weeklyOff++; break;
            }
        });
        const departmentData = Object.values(departmentMap);

        const statusData = [
            { status: "On Time", count: summary.ontime },
            { status: "Early Coming", count: summary.early },
            { status: "Late Coming", count: summary.late },
            { status: "Absent", count: summary.absent },
            { status: "On Leave", count: summary.onLeave },
            { status: "Weekly Off", count: summary.weeklyOff },
        ];

        const locationMap = {};
        rows.forEach((row) => {
            const locName = row.LOCATION_NAME || row.LOCATION || "Unknown";
            if (!locationMap[locName]) {
                locationMap[locName] = {
                    location: locName,
                    total: 0,
                    ontime: 0,
                    early: 0,
                    late: 0,
                    absent: 0,
                    onLeave: 0,
                    weeklyOff: 0,
                };
            }
            const item = locationMap[locName];
            item.total++;
            switch (row.AttendanceStatus) {
                case "ONTIME": item.ontime++; break;
                case "EARLY": item.early++; break;
                case "LATE": item.late++; break;
                case "ABSENT": item.absent++; break;
                case "LEAVE": item.onLeave++; break;
                case "WEEKLY OFF": item.weeklyOff++; break;
            }
        });
        const locationData = Object.values(locationMap);

        return res.status(200).json({
            success: true,
            result: {
                date: selectedDate,
                summary,
                statusData,
                departmentData,
                employees: rows,
                locationData,
            },
        });
    } catch (error) {
        console.error("getAttendanceStatusDashboard ERROR:", error);
        return res.status(500).json({
            success: false,
            message: "Error fetching attendance status dashboard",
            error: error.message,
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

// ============================================================================
// 3.1 TODAY ATTENDANCE SUMMARY (Dedicated single API for Present, Absent & WO)
// ============================================================================
exports.getTodayAttendanceSummary = async (req, res) => {
    let sequelize;
    try {
        const companyCode = req.headers.compcode;
        sequelize = await dbname(req, companyCode);
        const { selectedDate = new Date().toISOString().split("T")[0], Loc_code, login_loc, loc_code } = req.body;

        const branchInput = Loc_code || login_loc || loc_code;
        let locationFilter = "";
        if (branchInput) {
            const locArray = Array.isArray(branchInput)
                ? branchInput
                : String(branchInput).split(",").map(s => s.trim()).filter(Boolean);
            if (locArray.length > 0) {
                const locValues = locArray.map(l => `'${String(l).replace(/'/g, "''")}'`).join(",");
                locationFilter = `AND EM.LOCATION IN (${locValues})`;
            }
        }

        const shiftVal = req.body.shift || req.body.shiftstarttime;
        let shiftFilter = "";
        if (shiftVal !== undefined && shiftVal !== null && shiftVal !== "") {
            shiftFilter = `AND EM.EMP_SHIFT = '${String(shiftVal).replace(/'/g, "''")}'`;
        }

        const query = `
SELECT 
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'A' THEN A.Emp_Code END) AS todayAbsent,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.flag))) = 'P' THEN A.Emp_Code END) AS todayPresent,
    COUNT(DISTINCT CASE WHEN UPPER(LTRIM(RTRIM(A.status))) = 'WO' OR UPPER(LTRIM(RTRIM(A.flag))) = 'WO' THEN A.Emp_Code END) AS todayWO
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON A.Emp_Code = EM.EMPCODE
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND A.dateoffice >= :selectedDate AND A.dateoffice < DATEADD(DAY, 1, :selectedDate)
  ${locationFilter}
  ${shiftFilter}
`;

        const [results] = await sequelize.query(query, { replacements: { selectedDate } });
        const summary = results[0] || { todayAbsent: 0, todayPresent: 0, todayWO: 0 };

        return res.status(200).json({
            success: true,
            data: {
                todayAbsent: Number(summary.todayAbsent || 0),
                todayPresent: Number(summary.todayPresent || 0),
                todayWO: Number(summary.todayWO || 0),
                selectedDate
            }
        });
    } catch (err) {
        console.error("getTodayAttendanceSummary Error:", err);
        return res.status(500).json({ success: false, error: err.message });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

// ============================================================================
// 4.1 SALARY CARDS SUMMARY (Dedicated single API for Gross, EarnGross, Deductions, NetPay)
// ============================================================================
exports.getSalaryCardsSummary = async (req, res) => {
    let sequelize;
    try {
        const companyCode = req.headers.compcode;
        sequelize = await dbname(req, companyCode);
        const { loc_code, login_loc, Loc_code, month, year, from_date, to_date } = req.body;

        const branchInput = loc_code || login_loc || Loc_code;
        let locFilter = "";
        if (branchInput) {
            const locArray = Array.isArray(branchInput)
                ? branchInput
                : String(branchInput).split(",").map(s => s.trim()).filter(Boolean);
            const locInts = locArray.map(l => parseInt(l, 10)).filter(n => !isNaN(n));
            if (locInts.length > 0) {
                locFilter = `AND E.Loc_code IN (${locInts.join(",")})`;
            }
        }

        // Determine target month and year
        let targetMonth = month;
        let targetYear = year;
        if (!targetMonth || !targetYear) {
            if (from_date && String(from_date).includes("-")) {
                const parts = String(from_date).split("-");
                targetYear = parseInt(parts[0], 10);
                targetMonth = parseInt(parts[1], 10);
            } else if (to_date && String(to_date).includes("-")) {
                const parts = String(to_date).split("-");
                targetYear = parseInt(parts[0], 10);
                targetMonth = parseInt(parts[1], 10);
            } else {
                const now = new Date();
                targetYear = now.getFullYear();
                targetMonth = now.getMonth();
                if (targetMonth < 1) {
                    targetMonth = 12;
                    targetYear -= 1;
                }
            }
        }
        targetMonth = parseInt(targetMonth, 10);
        targetYear = parseInt(targetYear, 10);

        const monthStart = `${targetYear}-${String(targetMonth).padStart(2, '0')}-01`;
        const nextM = targetMonth === 12 ? 1 : targetMonth + 1;
        const nextY = targetMonth === 12 ? targetYear + 1 : targetYear;
        const nextMonthStart = `${nextY}-${String(nextM).padStart(2, '0')}-01`;

        // Previous month calculation
        const prevM = targetMonth === 1 ? 12 : targetMonth - 1;
        const prevY = targetMonth === 1 ? targetYear - 1 : targetYear;
        const prevMonthStart = `${prevY}-${String(prevM).padStart(2, '0')}-01`;

        const query = `
SELECT
    SUM(ISNULL(S.Gross, 0))            AS Total_Gross,
    SUM(ISNULL(S.Gross_Earn, 0))       AS Total_Gross_Earn,
    SUM(ISNULL(S.Final_Payment, 0))    AS Total_Final_Payment,
    SUM(ISNULL(S.Deducation, 0))       AS Total_Deducation,
    COUNT(DISTINCT S.Emp_Code)         AS EmpCount
FROM SALARYFILE S WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER E WITH (NOLOCK)
    ON E.EMPCODE = S.Emp_Code
WHERE S.SalMnth = :month
  AND S.salyear = :year
  AND (
        E.LASTWOR_DATE IS NULL
        OR (
            E.LASTWOR_DATE >= :monthStart
            AND E.LASTWOR_DATE < :nextMonthStart
        )
      )
  ${locFilter}
`;

        const [currRows] = await sequelize.query(query, {
            replacements: { month: targetMonth, year: targetYear, monthStart, nextMonthStart }
        });
        const [prevRows] = await sequelize.query(query, {
            replacements: { month: prevM, year: prevY, monthStart: prevMonthStart, nextMonthStart: monthStart }
        });

        const curr = currRows[0] || {};
        const prev = prevRows[0] || {};

        const grossSalary = Math.round(Number(curr.Total_Gross || 0));
        const grossEarn = Math.round(Number(curr.Total_Gross_Earn || 0));
        const deductions = Math.round(Number(curr.Total_Deducation || 0));
        const netPay = Math.round(Number(curr.Total_Final_Payment || 0));
        const empCount = Number(curr.EmpCount || 0);
        const avgGross = empCount > 0 ? Math.round(grossSalary / empCount) : 0;
        const avgGrossEarn = empCount > 0 ? Math.round(grossEarn / empCount) : 0;

        const prevGross = Math.round(Number(prev.Total_Gross || 0));
        const prevNet = Math.round(Number(prev.Total_Final_Payment || 0));

        const monthNames = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const prevMonthLabel = monthNames[prevM] || `M${prevM}`;

        const grossDiffPct = prevGross > 0 ? (((grossSalary - prevGross) / prevGross) * 100).toFixed(1) : "0.0";
        const netDiffPct = prevNet > 0 ? (((netPay - prevNet) / prevNet) * 100).toFixed(1) : "0.0";
        const deductionPct = grossSalary > 0 ? ((deductions / grossSalary) * 100).toFixed(1) : "0.0";

        const grossDiffVal = Number(grossDiffPct);
        const netDiffVal = Number(netDiffPct);
        const grossSign = grossDiffVal > 0 ? '+' : '';
        const netSign = netDiffVal > 0 ? '+' : '';

        return res.status(200).json({
            success: true,
            data: {
                GrossSalary: grossSalary,
                GrossEarn: grossEarn,
                DeductionAmount: deductions,
                NetPay: netPay,
                EmpCount: empCount,
                AvgGross: avgGross,
                AvgGrossEarn: avgGrossEarn,
                grossDiffText: `${grossSign}${grossDiffPct}% vs ${prevMonthLabel}`,
                netDiffText: `${netSign}${netDiffPct}% vs ${prevMonthLabel}`,
                deductionPct: `${deductionPct}% of gross`,
                prevMonthLabel,
                month: targetMonth,
                year: targetYear
            }
        });
    } catch (err) {
        console.error("getSalaryCardsSummary Error:", err);
        return res.status(500).json({ success: false, error: err.message });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

// ============================================================================
// 4. CEO SALARY DASHBOARD (Live read-only from SALARYFILE)
// ============================================================================
exports.getCeoSalaryDashboard = async (req, res) => {
    let sequelize;
    try {
        const companyCode = req.headers.compcode;
        sequelize = await dbname(req, companyCode);
        const { loc_code, month, year, range = 6, from_date, to_date } = req.body;

        let loginLocFilter = "";
        const branchInput = loc_code || req.body.Loc_code || req.body.login_loc;
        if (branchInput) {
            const locArray = Array.isArray(branchInput)
                ? branchInput
                : String(branchInput).split(',').map(s => s.trim()).filter(Boolean);
            const locInts = locArray.map(l => parseInt(l, 10)).filter(n => !isNaN(n));
            if (locInts.length > 0) {
                loginLocFilter = `AND EM.Loc_code IN (${locInts.join(",")})`;
            }
        }

        let deptFilter = "";
        const deptInput = req.body.dept_code || req.body.department;
        if (deptInput) {
            deptFilter = `AND (EM.DIVISION = '${String(deptInput).replace(/'/g, "''")}' OR S.Div_Desc = '${String(deptInput).replace(/'/g, "''")}')`;
        }

        let endYear = year ? parseInt(year, 10) : null;
        let endMonth = month ? parseInt(month, 10) : null;
        if (!endYear || !endMonth) {
            if (from_date && String(from_date).includes("-")) {
                const parts = String(from_date).split("-");
                endYear = parseInt(parts[0], 10);
                endMonth = parseInt(parts[1], 10);
            } else {
                const now = new Date();
                endYear = now.getFullYear();
                endMonth = now.getMonth();
                if (endMonth === 0) {
                    endMonth = 12;
                    endYear -= 1;
                }
            }
        }

        // Previous 6 months ending at selected endMonth, endYear
        const reqRange = parseInt(range, 10) || 6;
        const periods = [];
        for (let i = reqRange - 1; i >= 0; i--) {
            let m = endMonth - i;
            let y = endYear;
            while (m <= 0) {
                m += 12;
                y -= 1;
            }
            periods.push({ year: y, month: m });
        }

        const periodConds = periods.map(p => {
            const mStr = String(p.month).padStart(2, '0');
            const nextM = p.month === 12 ? 1 : p.month + 1;
            const nextY = p.month === 12 ? p.year + 1 : p.year;
            const nextMStr = String(nextM).padStart(2, '0');
            return `(S.salyear = ${p.year} AND S.SalMnth = ${p.month} AND (EM.LASTWOR_DATE IS NULL OR (EM.LASTWOR_DATE >= '${p.year}-${mStr}-01' AND EM.LASTWOR_DATE < '${nextY}-${nextMStr}-01')))`;
        }).join(' OR\n   ');

        const [groupedRows] = await sequelize.query(`
            SELECT
                S.salyear,
                S.SalMnth,
                SUM(ISNULL(S.Gross, 0))            AS Total_Gross,
                SUM(ISNULL(S.Gross_Earn, 0))       AS Total_Gross_Earn,
                SUM(ISNULL(S.Final_Payment, 0))    AS Total_Final_Payment,
                SUM(ISNULL(S.Deducation, 0))       AS Total_Deducation,
                COUNT(DISTINCT S.Emp_Code)         AS EmpCount
            FROM SALARYFILE S WITH (NOLOCK)
            INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK)
                ON EM.EMPCODE = S.Emp_Code
            WHERE (${periodConds})
            ${loginLocFilter}
            ${deptFilter}
            GROUP BY S.salyear, S.SalMnth
            ORDER BY S.salyear, S.SalMnth;
        `);

        const monthShortNames = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const monthRowMap = {};
        (groupedRows || []).forEach(r => {
            monthRowMap[`${r.salyear}_${r.SalMnth}`] = r;
        });

        const sortedMonthWise = periods.map(p => {
            const shortName = monthShortNames[p.month] || `M${p.month}`;
            const key = `${p.year}_${p.month}`;
            const row = monthRowMap[key];

            return {
                month: `${shortName} '${String(p.year).slice(2)}`,
                monthShort: shortName,
                salyear: p.year,
                SalMnth: p.month,
                gross: row ? Math.round(Number(row.Total_Gross || 0)) : 0,
                grossEarn: row ? Math.round(Number(row.Total_Gross_Earn || 0)) : 0,
                deductions: row ? Math.round(Number(row.Total_Deducation || 0)) : 0,
                netPay: row ? Math.round(Number(row.Total_Final_Payment || 0)) : 0,
                empCount: row ? Number(row.EmpCount || 0) : 0
            };
        });

        const currentMonthRow = monthRowMap[`${endYear}_${endMonth}`] || {};
        const prevM = endMonth === 1 ? 12 : endMonth - 1;
        const prevY = endMonth === 1 ? endYear - 1 : endYear;
        const prevMonthRow = monthRowMap[`${prevY}_${prevM}`] || {};

        const grossSalary = Math.round(Number(currentMonthRow.Total_Gross || 0));
        const deductionAmount = Math.round(Number(currentMonthRow.Total_Deducation || 0));
        const netPay = Math.round(Number(currentMonthRow.Total_Final_Payment || 0));
        const empCount = Number(currentMonthRow.EmpCount || 0);
        const avgGross = empCount > 0 ? Math.round(grossSalary / empCount) : 0;

        const prevGross = Math.round(Number(prevMonthRow.Total_Gross || 0));
        const prevNet = Math.round(Number(prevMonthRow.Total_Final_Payment || 0));

        const grossDiffPct = prevGross > 0 ? (((grossSalary - prevGross) / prevGross) * 100).toFixed(1) : "0.0";
        const netDiffPct = prevNet > 0 ? (((netPay - prevNet) / prevNet) * 100).toFixed(1) : "0.0";
        const prevLabel = monthShortNames[prevM] || `M${prevM}`;

        const endMonthStart = `${endYear}-${String(endMonth).padStart(2, '0')}-01`;
        const endNextM = endMonth === 12 ? 1 : endMonth + 1;
        const endNextY = endMonth === 12 ? endYear + 1 : endYear;
        const endNextMonthStart = `${endNextY}-${String(endNextM).padStart(2, '0')}-01`;

        const [deptWiseRows] = await sequelize.query(`
            SELECT 
                ISNULL(M68.Misc_Name, ISNULL(S.Div_Desc, 'Unassigned')) AS Department,
                SUM(ISNULL(S.Gross, 0)) AS Amount,
                SUM(ISNULL(S.Gross_Earn, 0)) AS GrossEarnAmount,
                COUNT(DISTINCT S.Emp_Code) AS EmpCount
            FROM SALARYFILE S WITH (NOLOCK)
            INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK)
                ON EM.EMPCODE = S.Emp_Code
            LEFT JOIN MISC_MST M68 WITH (NOLOCK) 
                ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND ISNULL(M68.Export_Type, 0) < 3
            WHERE S.SalMnth = ${endMonth} AND S.salyear = ${endYear}
              AND (EM.LASTWOR_DATE IS NULL OR (EM.LASTWOR_DATE >= '${endMonthStart}' AND EM.LASTWOR_DATE < '${endNextMonthStart}'))
              ${loginLocFilter}
              ${deptFilter}
            GROUP BY ISNULL(M68.Misc_Name, ISNULL(S.Div_Desc, 'Unassigned'))
            ORDER BY Amount DESC;
        `);

        const [locWiseRows] = await sequelize.query(`
            SELECT 
                ISNULL(M85.Misc_Name, ISNULL(CONVERT(varchar(50), EM.Loc_code), 'Unknown')) AS Location,
                SUM(ISNULL(S.Gross, 0)) AS TotalSalary,
                SUM(ISNULL(S.Gross_Earn, 0)) AS TotalGrossEarn,
                COUNT(DISTINCT S.Emp_Code) AS EmpCount
            FROM SALARYFILE S WITH (NOLOCK)
            INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK)
                ON EM.EMPCODE = S.Emp_Code
            LEFT JOIN MISC_MST M85 WITH (NOLOCK) 
                ON M85.Misc_Type = 85 
               AND M85.Misc_Code = EM.Loc_code 
               AND ISNULL(M85.Export_Type, 0) < 3
            WHERE S.SalMnth = ${endMonth} AND S.salyear = ${endYear}
              AND (EM.LASTWOR_DATE IS NULL OR (EM.LASTWOR_DATE >= '${endMonthStart}' AND EM.LASTWOR_DATE < '${endNextMonthStart}'))
              ${loginLocFilter}
              ${deptFilter}
            GROUP BY ISNULL(M85.Misc_Name, ISNULL(CONVERT(varchar(50), EM.Loc_code), 'Unknown'))
            ORDER BY TotalSalary DESC;
        `);

        const palette = ['#3B82F6', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6', '#06B6D4', '#EC4899', '#14B8A6', '#6366F1', '#84CC16'];
        const totalDeptAmt = (deptWiseRows || []).reduce((sum, r) => sum + Number(r.Amount || 0), 0) || grossSalary || 0;

        const formattedDeptWise = (deptWiseRows || []).map((r, idx) => {
            const rawAmt = Math.round(Number(r.Amount || 0));
            return {
                Department: r.Department || 'Other',
                Amount: rawAmt,
                percentage: totalDeptAmt > 0 ? `${((rawAmt / totalDeptAmt) * 100).toFixed(1)}%` : "0.0%",
                color: palette[idx % palette.length]
            };
        });

        const formattedLocWise = (locWiseRows || []).map(r => ({
            Location: r.Location || 'Unknown',
            TotalSalary: Math.round(Number(r.TotalSalary || 0))
        }));

        const firstPeriod = sortedMonthWise[0] || {};
        const lastPeriod = sortedMonthWise[sortedMonthWise.length - 1] || {};

        return res.status(200).send({
            success: true,
            period: {
                year: endYear,
                month: endMonth,
                startYear: firstPeriod.salyear || endYear,
                startMonth: firstPeriod.SalMnth || endMonth,
                monthName: monthShortNames[endMonth],
                fromMonth: firstPeriod.monthShort || monthShortNames[endMonth],
                fromYear: firstPeriod.salyear || endYear,
                toMonth: monthShortNames[endMonth],
                toYear: endYear,
                displayRange: `${firstPeriod.monthShort || ''} ${firstPeriod.salyear || ''} - ${monthShortNames[endMonth]} ${endYear}`
            },
            SalaryCards: {
                GrossSalary: grossSalary,
                DeductionAmount: deductionAmount,
                NetPay: netPay,
                AvgGross: avgGross,
                EmpCount: empCount,
                prevGross: prevGross,
                prevNet: prevNet,
                grossDiffText: (prevGross > 0 && grossSalary > 0) ? `${Number(grossDiffPct) >= 0 ? '+' : ''}${grossDiffPct}% vs ${prevLabel}` : "",
                netDiffText: (prevNet > 0 && netPay > 0) ? `${Number(netDiffPct) >= 0 ? '+' : ''}${netDiffPct}% vs ${prevLabel}` : ""
            },
            MonthWiseSalary: sortedMonthWise,
            DepartmentWiseSalary: formattedDeptWise,
            LocationWiseSalary: formattedLocWise
        });

    } catch (err) {
        console.error("CeoSalaryDashboard Error:", err);
        return res.status(500).send({
            success: false,
            message: "Error fetching CEO salary dashboard",
            error: err.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

// ============================================================================
// 5. EMPLOYEE DRILLDOWNS (Active, Dept, Designation, New Hires, DesignationsList)
// ============================================================================
exports.getEmployeesByType = async (req, res) => {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const { type, value, login_loc, loc_code, Loc_code } = req.body;
        const currentDate = new Date();
        const currentYear = currentDate.getFullYear();
        const currentMonth = currentDate.getMonth() + 1;
        const currentMonthStart = `${currentYear}-${String(currentMonth).padStart(2, '0')}-01`;
        
        let locationFilter = "";
        const branchInput = login_loc || loc_code || Loc_code;
        if (branchInput) {
            const locArray = Array.isArray(branchInput)
                ? branchInput
                : String(branchInput).split(',').map(s => s.trim()).filter(Boolean);
            if (locArray.length > 0) {
                const locValues = locArray.map(l => `'${String(l).replace(/'/g, "''")}'`).join(",");
                locationFilter = `AND EM.LOCATION IN (${locValues})`;
            }
        }
    
        let whereClause = "";
        let orderByClause = "EM.EMPCODE ASC";
        let isDesignationList = false;
        switch (type) {
            case 'all':
                whereClause = `AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')`;
                orderByClause = "EM.EMPCODE ASC";
                break;
            case 'active':
                whereClause = `AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')`;
                orderByClause = "EM.EMPCODE ASC";
                break;
            case 'department':
                whereClause = `AND M68.Misc_Name = '${value}' AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')`;
                orderByClause = "EM.EMPCODE ASC";
                break;
            case 'designation':
                whereClause = `AND EM.EMPLOYEEDESIGNATION = '${value}' AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')`;
                orderByClause = "EM.EMPCODE ASC";
                break;
            case 'newhires':
                whereClause = `AND CAST(EM.CURRENTJOINDATE AS DATE) >= '${currentMonthStart}' AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')`;
                orderByClause = "EM.CURRENTJOINDATE DESC, EM.EMPCODE ASC";
                break;
            case 'designationslist':
                isDesignationList = true;
                break;
            default:
                whereClause = `AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')`;
                orderByClause = "EM.EMPCODE ASC";
        }

        if (type === 'present') {
            const selectedDate = req.body.selectedDate || new Date().toISOString().split("T")[0];
            const [presentEmployees] = await sequelize.query(`
SELECT
    EM.EMPCODE,
    MAX(LTRIM(RTRIM(CONCAT(EM.EMPFIRSTNAME, ' ', EM.EMPLASTNAME)))) as name,
    MAX(EM.EMPLOYEEDESIGNATION) as designation,
    MAX(M68.Misc_Name) as department,
    CONVERT(VARCHAR(8), MIN(A.IN1), 108) as login_time,
    CONVERT(VARCHAR(8), MAX(A.OUT1), 108) as logout_time,
    'PRESENT' as status
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON A.Emp_Code = EM.EMPCODE
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND A.dateoffice >= :selectedDate AND A.dateoffice < DATEADD(DAY, 1, :selectedDate)
  AND UPPER(LTRIM(RTRIM(A.flag))) = 'P'
  ${locationFilter}
GROUP BY EM.EMPCODE
ORDER BY EM.EMPCODE ASC
`, { replacements: { selectedDate } });
            return res.status(200).send({
                success: true,
                data: presentEmployees,
                total: presentEmployees.length,
                type: 'present'
            });
        }

        if (type === 'absent') {
            const selectedDate = req.body.selectedDate || new Date().toISOString().split("T")[0];
            const [absentEmployees] = await sequelize.query(`
SELECT
    EM.EMPCODE,
    MAX(LTRIM(RTRIM(CONCAT(EM.EMPFIRSTNAME, ' ', EM.EMPLASTNAME)))) as name,
    MAX(EM.EMPLOYEEDESIGNATION) as designation,
    MAX(M68.Misc_Name) as department,
    'ABSENT' as status
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON A.Emp_Code = EM.EMPCODE
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND A.dateoffice >= :selectedDate AND A.dateoffice < DATEADD(DAY, 1, :selectedDate)
  AND UPPER(LTRIM(RTRIM(A.flag))) = 'A'
  ${locationFilter}
GROUP BY EM.EMPCODE
ORDER BY EM.EMPCODE ASC
`, { replacements: { selectedDate } });
            return res.status(200).send({
                success: true,
                data: absentEmployees,
                total: absentEmployees.length,
                type: 'absent'
            });
        }

        if (type === 'weekly_off') {
            const selectedDate = req.body.selectedDate || new Date().toISOString().split("T")[0];
            const [woEmployees] = await sequelize.query(`
SELECT
    EM.EMPCODE,
    MAX(LTRIM(RTRIM(CONCAT(EM.EMPFIRSTNAME, ' ', EM.EMPLASTNAME)))) as name,
    MAX(EM.EMPLOYEEDESIGNATION) as designation,
    MAX(M68.Misc_Name) as department,
    'WEEKLY OFF' as status
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON A.Emp_Code = EM.EMPCODE
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND A.dateoffice >= :selectedDate AND A.dateoffice < DATEADD(DAY, 1, :selectedDate)
  AND (UPPER(LTRIM(RTRIM(A.status))) = 'WO' OR UPPER(LTRIM(RTRIM(A.flag))) = 'WO')
  ${locationFilter}
GROUP BY EM.EMPCODE
ORDER BY EM.EMPCODE ASC
`, { replacements: { selectedDate } });
            return res.status(200).send({
                success: true,
                data: woEmployees,
                total: woEmployees.length,
                type: 'weekly_off'
            });
        }

        if (type === 'range_absent_unique') {
            const startDate = req.body.from_date || req.body.startDate || '2026-10-01';
            const endDate = req.body.to_date || req.body.endDate || '2026-10-21';
            const [uniqueAbsent] = await sequelize.query(`
SELECT
    EM.EMPCODE,
    LTRIM(RTRIM(CONCAT(EM.EMPFIRSTNAME, ' ', EM.EMPLASTNAME))) as name,
    EM.EMPLOYEEDESIGNATION as designation,
    M68.Misc_Name as department,
    COUNT(A.dateoffice) as absent_days,
    'ABSENT' as status
FROM attendancetable A WITH (NOLOCK)
INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON A.Emp_Code = EM.EMPCODE
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  AND CAST(A.dateoffice AS DATE) >= :startDate
  AND CAST(A.dateoffice AS DATE) <= :endDate
  AND (UPPER(LTRIM(RTRIM(A.flag))) = 'A' OR UPPER(LTRIM(RTRIM(A.status))) = 'A')
  ${locationFilter}
GROUP BY EM.EMPCODE, EM.EMPFIRSTNAME, EM.EMPLASTNAME, EM.EMPLOYEEDESIGNATION, M68.Misc_Name
ORDER BY absent_days DESC, EM.EMPCODE ASC
`, { replacements: { startDate, endDate } });
            return res.status(200).send({
                success: true,
                data: uniqueAbsent,
                total: uniqueAbsent.length,
                type: 'range_absent_unique'
            });
        }

        if (type === 'designationslist') {
            const [designations] = await sequelize.query(`
SELECT
    EM.EMPLOYEEDESIGNATION as designation,
    COUNT(*) as count
FROM EMPLOYEEMASTER EM
WHERE (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')
AND EM.EMPLOYEEDESIGNATION IS NOT NULL
AND EM.EMPLOYEEDESIGNATION != ''
${locationFilter}
GROUP BY EM.EMPLOYEEDESIGNATION
ORDER BY EM.EMPLOYEEDESIGNATION ASC
`);
            return res.status(200).send({
                success: true,
                data: designations,
                total: designations.length,
                type: 'designationslist'
            });
        }

        const [employees] = await sequelize.query(`
SELECT
    EM.EMPCODE,
    LTRIM(RTRIM(CONCAT(EM.EMPFIRSTNAME, ' ', EM.EMPLASTNAME))) as name,
    EM.EMPLOYEEDESIGNATION as designation,
    M68.Misc_Name as department,
    EM.CORPORATEMAILID as email,
    EM.MOBILENO as mobile,
    CAST(EM.CURRENTJOINDATE AS DATE) as joiningDate,
    CASE
        WHEN EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' THEN 'Active'
        ELSE 'Inactive'
    END as status
FROM EMPLOYEEMASTER EM
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
WHERE (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
${whereClause}
${locationFilter}
ORDER BY ${orderByClause}
`);
        res.status(200).send({
            success: true,
            data: employees,
            total: employees.length,
            type: type
        });
    } catch (err) {
        console.error("Get Employees By Type API Error:", err);
        res.status(500).send({
            success: false,
            message: "Error fetching data",
            error: err.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

// ============================================================================
// 6. EMPLOYEE PROFILE DETAILS (Profile Modal)
// ============================================================================
exports.getEmployeeDetails = async (req, res) => {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const { empcode } = req.body;
        if (!empcode) {
            return res.status(400).send({
                success: false,
                message: "Employee code is required"
            });
        }

        const BASE_URL = process.env.DOC_BASE_URL || process.env.NEXT_PUBLIC_imagepath || "https://erp.autovyn.com/backend/fetch?filePath=";

        const [employeeDetails] = await sequelize.query(`
SELECT
    EM.EMPCODE,
    EM.EMPFIRSTNAME,
    EM.EMPLASTNAME,
    EM.GENDER,
    EM.DOB,
    EM.MARITALSTATUS,
    EM.BLOODGROUP,
    EM.CORPORATEMAILID,
    EM.MOBILENO,
    EM.EMERGENCYNO,
    EM.PANNO,
    EM.UAN_No,
    EM.UID_NO as AADHARNO,
    EM.PFNUMBER,
    EM.ESINUMBER,
    EM.CURRENTADDRESS1,
    EM.CURRENTADDRESS2,
    EM.CCITY,
    EM.CPINCODE,
    EM.CSTATE,
    EM.PERMANENTADDRESS1,
    EM.PERMANENTADDRESS2,
    EM.PCITY,
    EM.PPINCODE,
    EM.PSTATE,
    EM.FATHERNAME,
    EM.MOTHERNAME,
    EM.SPOUSENAME,
    EM.SPOUSECONTACTNO,
    EM.EMPLOYEEDESIGNATION,
    EM.CURRENTJOINDATE,
    EM.PAYMENTMODE,
    EM.BANKNAME,
    EM.BANKACCOUNTNO,
    EM.IFSC_CODE,
    ED.DOC_PATH as photoPath,
    M68.Misc_Name as DEPARTMENT,
    M85.Misc_Name as LOCATION,
    M91.Misc_Name as REGION,
    M81.Misc_Name as SECTION,
    M90.ShiftName as EMP_SHIFT
FROM EMPLOYEEMASTER EM
LEFT JOIN EMP_DOCS ED
    ON ED.EMP_CODE = EM.EMPCODE
    AND ED.columndoc_type = 'EMPLOYEE'
    AND ED.Seq_No = 1
    AND (ISNULL(ED.export_type, 0) < 3)
LEFT JOIN MISC_MST M68 ON M68.Misc_Type = 68 AND M68.Misc_Code = EM.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
LEFT JOIN MISC_MST M85 ON M85.Misc_Type = 85 AND M85.Misc_Code = EM.LOCATION AND (ISNULL(M85.Export_Type, 0) < 3)
LEFT JOIN MISC_MST M91 ON M91.Misc_Type = 91 AND M91.Misc_Code = EM.Sal_Region AND (ISNULL(M91.Export_Type, 0) < 3)
LEFT JOIN MISC_MST M81 ON M81.Misc_Type = 81 AND M81.Misc_Code = EM.SECTION AND (ISNULL(M81.Export_Type, 0) < 3)
OUTER APPLY (SELECT TOP 1 CONCAT(Misc_Add1,'-',Misc_Add2) AS ShiftName FROM Misc_Mst WHERE Misc_Type=90 AND Misc_Code=EM.EMP_SHIFT) M90
WHERE EM.EMPCODE = '${empcode}'
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
`);

        const [salaryData] = await sequelize.query(`
SELECT TOP 1
    ISNULL(Gross,0) AS Salary
FROM SALARYFILE
WHERE Emp_Code='${empcode}'
ORDER BY SalYear DESC, SalMnth DESC
`);

        if (!employeeDetails || employeeDetails.length === 0) {
            return res.status(404).send({
                success: false,
                message: "Employee not found"
            });
        }

        const emp = employeeDetails[0];
        let photoUrl = null;
        if (emp.photoPath && emp.photoPath.trim() !== '') {
            let cleanPath = emp.photoPath.replace(/\\/g, '/');
            cleanPath = cleanPath.replace(/^\/+/, '');
            const encodedPath = encodeURIComponent(cleanPath);
            photoUrl = `${BASE_URL}${encodedPath}`;
        }

        const formatDate = (dateString) => {
            if (!dateString) return 'N/A';
            const date = new Date(dateString);
            const day = String(date.getDate()).padStart(2, '0');
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const year = date.getFullYear();
            return `${day}-${month}-${year}`;
        };

        const professionalInfo = {
            employeeCode: emp.EMPCODE,
            designation: emp.EMPLOYEEDESIGNATION || 'N/A',
            department: emp.DEPARTMENT || 'N/A',
            location: emp.LOCATION || 'N/A',
            region: emp.REGION || 'N/A',
            section: emp.SECTION || 'N/A',
            shift: emp.EMP_SHIFT || 'N/A',
            joiningDate: formatDate(emp.CURRENTJOINDATE),
            paymentMode: emp.PAYMENTMODE || 'N/A',
            bankName: emp.BANKNAME || 'N/A',
            bankAccountNo: emp.BANKACCOUNTNO || 'N/A',
            ifscCode: emp.IFSC_CODE || 'N/A',
            salary: salaryData?.[0]?.Salary || 0
        };

        const personalInfo = {
            name: `${emp.EMPFIRSTNAME || ''} ${emp.EMPLASTNAME || ''}`.trim(),
            gender: emp.GENDER === 'Male' ? '👨 Male' : emp.GENDER === 'Female' ? '👩 Female' : emp.GENDER || 'N/A',
            dateOfBirth: formatDate(emp.DOB),
            bloodGroup: emp.BLOODGROUP || 'N/A',
            maritalStatus: emp.MARITALSTATUS === '1' ? 'Married' : emp.MARITALSTATUS === '0' ? 'Unmarried' : 'N/A',
            email: emp.CORPORATEMAILID || 'N/A',
            mobile: emp.MOBILENO || 'N/A',
            emergencyNo: emp.EMERGENCYNO || 'N/A',
            panNo: emp.PANNO || 'N/A',
            aadharNo: emp.AADHARNO || 'N/A',
            pfNumber: emp.PFNUMBER || 'N/A',
            esiNumber: emp.ESINUMBER || 'N/A',
            uanNo: emp.UAN_No || 'N/A',
            fatherName: emp.FATHERNAME || 'N/A',
            motherName: emp.MOTHERNAME || 'N/A',
            spouseName: emp.SPOUSENAME || 'N/A',
            spouseContact: emp.SPOUSECONTACTNO || 'N/A'
        };

        const addressInfo = {
            current: {
                address: `${emp.CURRENTADDRESS1 || ''} ${emp.CURRENTADDRESS2 || ''}`.trim(),
            },
            permanent: {
                address: `${emp.PERMANENTADDRESS1 || ''} ${emp.PERMANENTADDRESS2 || ''}`.trim(),
            }
        };

        res.status(200).send({
            success: true,
            data: {
                photoUrl,
                professionalInfo,
                personalInfo,
                addressInfo
            }
        });
    } catch (err) {
        console.error("Employee Details API Error:", err);
        res.status(500).send({
            success: false,
            message: "Error fetching employee details",
            error: err.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

// ============================================================================
// 7. EMPLOYEE HISTORY (Audit Changes)
// ============================================================================
exports.getEmployeeHistory = async function (req, res) {
    let sequelize;
    try {
        const companyCode = req.headers.compcode;
        const { SRNO, IsSalaryView } = req.body;
        if (!SRNO) {
            return res.status(400).json({
                success: false,
                message: "SRNO is required",
            });
        }
        const salaryFields = [
            "BANKNAME",
            "ACCOUNT_TYPE",
            "BRANCH",
            "PAYMENTMODE",
            "BANKACCOUNTNO",
            "ifsc_code",
            "Emp_Ac_Name",
            "Sal_Hold",
        ];
        sequelize = await dbname(req, companyCode);
        const [historyRows] = await sequelize.query(`
SELECT *
FROM EMPLOYEEMASTER_HST
WHERE SRNO = ${SRNO}
ORDER BY CREATED_ON ASC
`);
        const [currentRows] = await sequelize.query(`
SELECT *
FROM EMPLOYEEMASTER
WHERE SRNO = ${SRNO}
`);
        if (!currentRows.length) {
            return res.status(404).json({
                success: false,
                message: "Employee not found",
            });
        }
        const ignoreColumns = [
            "CREATED_ON",
            "CREATED_BY",
            "LASTMODI_ON",
            "LASTMODI_BY",
            "VALIDFROM",
            "VALIDTO",
            "UTD",
            "TIMESTAMP"
        ];
        const logs = [];
        const getChanges = (oldRow, newRow) => {
            const changes = {};
            Object.keys(newRow).forEach((key) => {
                if (ignoreColumns.includes(key.toUpperCase())) return;
                if (!IsSalaryView && salaryFields.includes(key.toUpperCase())) {
                    return;
                }
                const oldValue =
                    oldRow[key] === null || oldRow[key] === undefined
                        ? ""
                        : String(oldRow[key]);
                const newValue =
                    newRow[key] === null || newRow[key] === undefined
                        ? ""
                        : String(newRow[key]);
                if (oldValue !== newValue) {
                    changes[key] = {
                        old: oldRow[key],
                        new: newRow[key],
                    };
                }
            });
            return changes;
        };

        for (let i = 0; i < historyRows.length - 1; i++) {
            const oldRecord = historyRows[i];
            const newRecord = historyRows[i + 1];
            const changes = getChanges(oldRecord, newRecord);
            if (Object.keys(changes).length > 0) {
                logs.push({
                    updated_by: newRecord.LASTMODI_BY || newRecord.CREATED_BY || "SYSTEM",
                    updated_at: newRecord.LASTMODI_ON,
                    changes,
                });
            }
        }

        if (historyRows.length > 0) {
            const lastHistory = historyRows[historyRows.length - 1];
            const currentRecord = currentRows[0];
            const changes = getChanges(lastHistory, currentRecord);
            if (Object.keys(changes).length > 0) {
                logs.push({
                    updated_by: currentRecord.LASTMODI_BY || currentRecord.CREATED_BY || "SYSTEM",
                    updated_at: currentRecord.LASTMODI_ON,
                    changes,
                });
            }
        }

        const sortedLogs = logs
            .filter(log => log.updated_at)
            .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());

        return res.status(200).json({
            success: true,
            data: sortedLogs,
        });
    } catch (error) {
        console.error("Employee History Error:", error);
        return res.status(500).json({
            success: false,
            message: error.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};
