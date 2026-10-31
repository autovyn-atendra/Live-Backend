const { dbname } = require("../utils/dbconfig");
const ExcelJS = require("exceljs");

// Helper to build robust location filter supporting single branch, multiple branches,
// and matching against both LOCATION and Loc_code columns across EMPLOYEEMASTER
function buildLocationFilter(branchInput, tableAlias = "EM") {
    if (!branchInput) return "";
    const locArray = Array.isArray(branchInput)
        ? branchInput
        : String(branchInput).split(",").map(s => s.trim()).filter(Boolean);
    if (locArray.length === 0) return "";
    const locValues = locArray.map(l => `'${String(l).replace(/'/g, "''")}'`).join(",");
    return `AND (${tableAlias}.LOCATION IN (${locValues}) OR ${tableAlias}.Loc_code IN (${locValues}))`;
}

// ============================================================================
// 1. HEADCOUNT & OVERVIEW STATS (Active, Depts, Designations, New Hires, Trends)
// ============================================================================
exports.getDashboardData = async (req, res) => {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const { range = 6, location = "", month = "", year = new Date().getFullYear(), login_loc, loc_code, Loc_code } = req.body;
        const branchInput = login_loc || loc_code || Loc_code;
        const loginLocFilter = buildLocationFilter(branchInput, "EM");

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

        const locInput = Loc_code || req.body.login_loc || req.body.loc_code;
        const locFilter = buildLocationFilter(locInput, "EM");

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
WHERE (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' OR CAST(EM.LASTWOR_DATE AS DATE) >= :selectedDate)
  AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= :selectedDate)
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

        const LeftEmp = req.body.LeftEmp;
        const leftEmpRangeFilter = (LeftEmp == 1)
            ? "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' OR CAST(EM.LASTWOR_DATE AS DATE) >= CAST(atn.dateoffice AS DATE))"
            : "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')";
        const leftEmpDateFilter = (LeftEmp == 1)
            ? "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' OR CAST(EM.LASTWOR_DATE AS DATE) >= :selectedDate)"
            : "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')";

        // Query 2: Day-wise attendance graph data (Using attendanceReport logic)
        const graphQuery = `
;WITH DateRange AS (
    SELECT CAST(:startDate AS DATE) AS DateValue
    UNION ALL
    SELECT DATEADD(DAY, 1, DateValue)
    FROM DateRange
    WHERE DateValue < CAST(:endDate AS DATE)
),
DailyEmp AS (
    SELECT 
        CAST(atn.dateoffice AS DATE) AS dateoffice,
        atn.emp_code,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag,
        MIN(atn.in1) AS in1,
        MAX(atn.shiftstarttime) AS shiftstarttime,
        MAX(ISNULL(atn.latearrival, 0)) AS latearrival
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= :startDate 
      AND atn.dateoffice < DATEADD(DAY, 1, :endDate)
      AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
      AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= CAST(atn.dateoffice AS DATE))
      ${leftEmpRangeFilter}
      ${locFilter}
      ${deptFilter}
      ${shiftFilter}
    GROUP BY CAST(atn.dateoffice AS DATE), atn.emp_code
)
SELECT 
    CONVERT(VARCHAR(10), D.DateValue, 120) AS DATE_LABEL,
    DATENAME(WEEKDAY, D.DateValue) AS DAY_NAME,
    COUNT(DE.emp_code) AS TOTAL,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN D.DateValue >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 1 
                ELSE NULL 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 1 
                ELSE NULL 
            END
    END) AS PRESENT,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 1
    END) AS ON_LEAVE,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN D.DateValue >= CAST(GETDATE() AS DATE) THEN
            CASE WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 1 ELSE NULL END
        ELSE
            CASE WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 1 ELSE NULL END
    END) AS WEEKLY_OFF,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN D.DateValue >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN NULL 
                ELSE 1 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN NULL 
                ELSE 1 
            END
    END) AS ABSENT,
    COUNT(CASE 
        WHEN (
            (D.DateValue >= CAST(GETDATE() AS DATE) AND (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')))
            OR
            (D.DateValue < CAST(GETDATE() AS DATE) AND (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                  OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')))
        )
         AND DE.in1 IS NOT NULL
         AND (
             ISNULL(DE.latearrival, 0) > 0
             OR (ISNULL(DE.shiftstarttime, 0) > 0 AND CAST(DE.in1 AS TIME) > CAST(DATEADD(MINUTE, FLOOR(DE.shiftstarttime) * 60 + ROUND((DE.shiftstarttime - FLOOR(DE.shiftstarttime)) * 100, 0), CAST('00:00:00' AS DATETIME)) AS TIME))
             OR (ISNULL(DE.shiftstarttime, 0) = 0 AND CAST(DE.in1 AS TIME) > '09:30:00')
         ) THEN 1
    END) AS LATE
FROM DateRange D
LEFT JOIN DailyEmp DE ON DE.dateoffice = D.DateValue
LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status
GROUP BY D.DateValue
ORDER BY D.DateValue ASC
OPTION (MAXRECURSION 0);
`;

        // Query 3: Department Stats Blocks
        const deptStatsQuery = `
;WITH DailyEmp AS (
    SELECT 
        atn.emp_code,
        EM.Division,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= :selectedDate 
      AND atn.dateoffice < DATEADD(DAY, 1, :selectedDate)
      AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
      AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= CAST(atn.dateoffice AS DATE))
      ${leftEmpDateFilter}
      ${locFilter}
      ${deptFilter}
      ${shiftFilter}
    GROUP BY atn.emp_code, EM.Division
)
SELECT
    MM.Misc_Code AS DEPT_CODE,
    MM.Misc_Name AS DEPT_NAME,
    COUNT(DE.emp_code) AS TOTAL,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN CAST(:selectedDate AS DATE) >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 1 
                ELSE NULL 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 1 
                ELSE NULL 
            END
    END) AS PRESENT,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN CAST(:selectedDate AS DATE) >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN NULL 
                ELSE 1 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN NULL 
                ELSE 1 
            END
    END) AS ABSENT,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 1
    END) AS ON_LEAVE
FROM MISC_MST MM
INNER JOIN DailyEmp DE ON DE.Division = MM.Misc_Code
LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status
WHERE MM.Misc_Type = 68 AND ISNULL(MM.Export_Type, 0) < 3
GROUP BY MM.Misc_Code, MM.Misc_Name
ORDER BY MM.Misc_Name;
`;

        // Query 4: Employee List for Department
        const employeeQuery = `
;WITH DailyEmp AS (
    SELECT 
        atn.emp_code,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag,
        MIN(atn.in1) AS in1,
        MAX(atn.out1) AS out1
    FROM attendancetable atn WITH (NOLOCK)
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= :selectedDate 
      AND atn.dateoffice < DATEADD(DAY, 1, :selectedDate)
    GROUP BY atn.emp_code
)
SELECT
    EM.EmpCode                                        AS EMP_CODE,
    EM.EmpFirstName                                   AS EMP_NAME,
    EM.EMPLOYEEDesignation                            AS DESIGNATION,
    EM.EmployeeType                                   AS EMPLOYEE_TYPE,
    DEPT.Misc_Name                                    AS DEPARTMENT,
    CONVERT(VARCHAR(8), DE.in1, 108)                  AS LOGIN_TIME,
    CONVERT(VARCHAR(8), DE.out1, 108)                 AS LOGOUT_TIME,
    DE.status                                         AS ATTENDANCE_STATUS,
    CASE
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 'LEAVE'
        WHEN CAST(:selectedDate AS DATE) >= CAST(GETDATE() AS DATE) THEN
            CASE
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY OFF'
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 'PRESENT'
                ELSE 'ABSENT'
            END
        ELSE
            CASE
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY OFF'
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 'PRESENT'
                ELSE 'ABSENT'
            END
    END                                                AS PUNCH_STATUS,
    ED.DOC_PATH                                       AS PHOTO_PATH
FROM DailyEmp DE
INNER JOIN EmployeeMaster EM WITH (NOLOCK) ON EM.EmpCode = DE.emp_code
LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status
LEFT JOIN MISC_MST DEPT ON DEPT.Misc_Type = 68 AND DEPT.Misc_Code = EM.Division AND ISNULL(DEPT.Export_Type,0) < 3
LEFT JOIN EMP_DOCS ED ON ED.EMP_CODE = EM.EmpCode AND ED.columndoc_type = 'EMPLOYEE' AND ED.Seq_No = 1 AND ISNULL(ED.export_type,0) < 3
WHERE 1=1
  AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= :selectedDate)
  AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
  ${leftEmpDateFilter}
  ${locFilter}
  ${deptFilter}
  ${shiftFilter}
ORDER BY EM.EmpFirstName;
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
    AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' OR CAST(EM.LASTWOR_DATE AS DATE) >= :selectedDate)
    AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= :selectedDate)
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
;WITH DailyEmp AS (
    SELECT 
        CAST(atn.dateoffice AS DATE) AS dateoffice,
        atn.emp_code,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= :startDate 
      AND atn.dateoffice < DATEADD(DAY, 1, :endDate)
      AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
      AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= CAST(atn.dateoffice AS DATE))
      ${leftEmpRangeFilter}
      ${locFilter}
      ${deptFilter}
      ${shiftFilter}
    GROUP BY CAST(atn.dateoffice AS DATE), atn.emp_code
),
EmployeeDailyStatus AS (
    SELECT 
        DE.dateoffice,
        DE.emp_code AS EMPCODE,
        CASE
            WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 'LEAVE'
            WHEN DE.dateoffice >= CAST(GETDATE() AS DATE) THEN
                CASE
                    WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY_OFF'
                    WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 'PRESENT'
                    ELSE 'ABSENT'
                END
            ELSE
                CASE
                    WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY_OFF'
                    WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                          OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 'PRESENT'
                    ELSE 'ABSENT'
                END
        END AS AtnCategory
    FROM DailyEmp DE
    LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status
)
SELECT 
    COUNT(CASE WHEN AtnCategory = 'ABSENT' THEN 1 END) AS totalRangeAbsent,
    COUNT(DISTINCT CASE WHEN AtnCategory = 'ABSENT' THEN EMPCODE END) AS uniqueRangeAbsent,
    COUNT(CASE WHEN AtnCategory = 'PRESENT' THEN 1 END) AS totalRangePresent,
    COUNT(DISTINCT CASE WHEN AtnCategory = 'PRESENT' THEN EMPCODE END) AS uniqueRangePresent
FROM EmployeeDailyStatus;
`;
        const todaySummaryQuery = `
;WITH DailyEmp AS (
    SELECT 
        atn.emp_code,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag,
        MIN(atn.in1) AS in1,
        MAX(atn.shiftstarttime) AS shiftstarttime,
        MAX(ISNULL(atn.latearrival, 0)) AS latearrival
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= :selectedDate 
      AND atn.dateoffice < DATEADD(DAY, 1, :selectedDate)
      AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
      AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= CAST(atn.dateoffice AS DATE))
      ${leftEmpDateFilter}
      ${locFilter}
      ${deptFilter}
      ${shiftFilter}
    GROUP BY atn.emp_code
)
SELECT 
    COUNT(DE.emp_code) AS todayTotal,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN CAST(:selectedDate AS DATE) >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 1 
                ELSE NULL 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 1 
                ELSE NULL 
            END
    END) AS todayPresent,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 1
    END) AS todayLeave,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN CAST(:selectedDate AS DATE) >= CAST(GETDATE() AS DATE) THEN
            CASE WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 1 ELSE NULL END
        ELSE
            CASE WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 1 ELSE NULL END
    END) AS todayWO,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN CAST(:selectedDate AS DATE) >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN NULL 
                ELSE 1 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN NULL 
                ELSE 1 
            END
    END) AS todayAbsent,
    COUNT(CASE 
        WHEN (
            (CAST(:selectedDate AS DATE) >= CAST(GETDATE() AS DATE) AND (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')))
            OR
            (CAST(:selectedDate AS DATE) < CAST(GETDATE() AS DATE) AND (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                  OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')))
        )
         AND DE.in1 IS NOT NULL
         AND (
             ISNULL(DE.latearrival, 0) > 0
             OR (ISNULL(DE.shiftstarttime, 0) > 0 AND CAST(DE.in1 AS TIME) > CAST(DATEADD(MINUTE, FLOOR(DE.shiftstarttime) * 60 + ROUND((DE.shiftstarttime - FLOOR(DE.shiftstarttime)) * 100, 0), CAST('00:00:00' AS DATETIME)) AS TIME))
             OR (ISNULL(DE.shiftstarttime, 0) = 0 AND CAST(DE.in1 AS TIME) > '09:30:00')
         ) THEN 1
    END) AS todayLate
FROM DailyEmp DE
LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status;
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
            todayLeave: todaySummary[0]?.todayLeave || 0,
            todayLate: todaySummary[0]?.todayLate || 0,
            todayTotal: todaySummary[0]?.todayTotal || 0,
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
            employeeWhere += `${buildLocationFilter(location, "EM")}\n`;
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
OR CAST(EM.LASTWOR_DATE AS DATE) >= :selectedDate
)
AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= :selectedDate)
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
`;
        } else {
            employeeWhere += `
AND (
EM.LASTWOR_DATE IS NULL
OR EM.LASTWOR_DATE = ''
)
AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= :selectedDate)
AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
`;
        }

        const locInput = data.Loc_code || data.login_loc || data.loc_code;
        const attendanceLocationFilter = buildLocationFilter(locInput, "EM");

        if (data.dept_code) {
            employeeWhere += `\nAND EM.DIVISION = '${String(data.dept_code).replace(/'/g, "''")}'\n`;
        }

        const shiftVal = data.shift || data.shiftstarttime;
        if (shiftVal !== undefined && shiftVal !== null && shiftVal !== "") {
            employeeWhere += `\nAND EM.EMP_SHIFT = '${String(shiftVal).replace(/'/g, "''")}'\n`;
        }

        const query = `
DECLARE @SelectedDate DATE = :selectedDate;
;WITH DailyEmp AS (
    SELECT 
        atn.emp_code,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag,
        MIN(atn.in1) AS in1,
        MIN(atn.in2) AS in2,
        MAX(atn.out1) AS out1,
        MAX(atn.shiftstarttime) AS shiftstarttime,
        MAX(ISNULL(atn.latearrival, 0)) AS latearrival
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= @SelectedDate 
      AND atn.dateoffice < DATEADD(DAY, 1, @SelectedDate)
      AND ${employeeWhere}
      ${attendanceLocationFilter}
    GROUP BY atn.emp_code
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
        @SelectedDate AS DATEOFFICE,
        DE.STATUS,
        DE.FLAG,
        DE.IN1,
        DE.IN2,
        DE.OUT1,
        DE.SHIFTSTARTTIME,
        DE.latearrival,
        EAS.Present AS EAS_Present,
        EAS.HalfDay AS EAS_HalfDay,
        EAS.Relaxation AS EAS_Relaxation,
        EAS.WeekOff AS EAS_WeekOff,
        EAS.Leave AS EAS_Leave,
        EAS.Value AS EAS_Value,
        DATEADD(
            MINUTE,
            (
                FLOOR(ISNULL(DE.SHIFTSTARTTIME, 0)) * 60
                +
                ROUND(
                    (
                        ISNULL(DE.SHIFTSTARTTIME, 0)
                        -
                        FLOOR(ISNULL(DE.SHIFTSTARTTIME, 0))
                    ) * 100,
                    0
                )
            ),
            CAST(@SelectedDate AS DATETIME)
        ) AS ShiftStartDateTime
    FROM DailyEmp DE
    INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK) ON EM.EMPCODE = DE.emp_code
    LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.STATUS
),
StatusData AS
(
    SELECT
        *,
        CASE
            WHEN (EAS_Leave = 1 OR STATUS IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 'LEAVE'
            WHEN @SelectedDate >= CAST(GETDATE() AS DATE) THEN
                CASE
                    WHEN (FLAG = 'WO' OR STATUS = 'WO' OR (EAS_WeekOff = 1 AND STATUS NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY OFF'
                    WHEN (FLAG = 'P' OR (FLAG <> 'A' AND FLAG IS NOT NULL AND FLAG <> '' AND FLAG <> 'WO')) THEN
                        CASE
                            WHEN IN1 IS NOT NULL AND (
                                ISNULL(latearrival, 0) > 0
                                OR
                                (ISNULL(SHIFTSTARTTIME, 0) > 0 AND CAST(IN1 AS TIME) > CAST(ShiftStartDateTime AS TIME))
                                OR
                                (ISNULL(SHIFTSTARTTIME, 0) = 0 AND CAST(IN1 AS TIME) > '09:30:00')
                            ) THEN 'LATE'
                            WHEN IN1 IS NOT NULL AND (
                                (ISNULL(SHIFTSTARTTIME, 0) > 0 AND CAST(IN1 AS TIME) < CAST(ShiftStartDateTime AS TIME))
                                OR
                                (ISNULL(SHIFTSTARTTIME, 0) = 0 AND CAST(IN1 AS TIME) < '09:30:00')
                            ) THEN 'EARLY'
                            WHEN IN1 IS NOT NULL THEN 'ONTIME'
                            ELSE 'PRESENT'
                        END
                    ELSE 'ABSENT'
                END
            ELSE
                CASE
                    WHEN (STATUS = 'WO' OR (EAS_WeekOff = 1 AND STATUS NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY OFF'
                    WHEN (EAS_Present = 1 OR EAS_HalfDay = 1 OR EAS_Relaxation = 1 OR ISNULL(EAS_Value, 0) > 0 
                          OR STATUS IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN
                        CASE
                            WHEN IN1 IS NOT NULL AND (
                                ISNULL(latearrival, 0) > 0
                                OR
                                (ISNULL(SHIFTSTARTTIME, 0) > 0 AND CAST(IN1 AS TIME) > CAST(ShiftStartDateTime AS TIME))
                                OR
                                (ISNULL(SHIFTSTARTTIME, 0) = 0 AND CAST(IN1 AS TIME) > '09:30:00')
                            ) THEN 'LATE'
                            WHEN IN1 IS NOT NULL AND (
                                (ISNULL(SHIFTSTARTTIME, 0) > 0 AND CAST(IN1 AS TIME) < CAST(ShiftStartDateTime AS TIME))
                                OR
                                (ISNULL(SHIFTSTARTTIME, 0) = 0 AND CAST(IN1 AS TIME) < '09:30:00')
                            ) THEN 'EARLY'
                            WHEN IN1 IS NOT NULL THEN 'ONTIME'
                            ELSE 'PRESENT'
                        END
                    ELSE 'ABSENT'
                END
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
    NULL AS LEAVE_NAME
FROM StatusData
ORDER BY
    DIVISION,
    EmployeeName;
`;

        const [rows] = await sequelize.query(query, { replacements });

        const summary = {
            total: rows.length,
            present: rows.filter((x) => ["ONTIME", "EARLY", "LATE", "PRESENT"].includes(x.AttendanceStatus)).length,
            ontime: rows.filter((x) => x.AttendanceStatus === "ONTIME" || x.AttendanceStatus === "PRESENT").length,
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
        const locationFilter = buildLocationFilter(branchInput, "EM");

        const shiftVal = req.body.shift || req.body.shiftstarttime;
        let shiftFilter = "";
        if (shiftVal !== undefined && shiftVal !== null && shiftVal !== "") {
            shiftFilter = `AND EM.EMP_SHIFT = '${String(shiftVal).replace(/'/g, "''")}'`;
        }

        const LeftEmp = req.body.LeftEmp;
        const leftEmpFilter = (LeftEmp == 1)
            ? "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' OR CAST(EM.LASTWOR_DATE AS DATE) >= @SelectedDate)"
            : "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')";

        const query = `
DECLARE @SelectedDate DATE = :selectedDate;
;WITH DailyEmp AS (
    SELECT 
        atn.emp_code,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag,
        MIN(atn.in1) AS in1,
        MAX(atn.shiftstarttime) AS shiftstarttime,
        MAX(ISNULL(atn.latearrival, 0)) AS latearrival
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= @SelectedDate 
      AND atn.dateoffice < DATEADD(DAY, 1, @SelectedDate)
      AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
      AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= CAST(atn.dateoffice AS DATE))
      ${leftEmpFilter}
      ${locationFilter}
      ${shiftFilter}
    GROUP BY atn.emp_code
)
SELECT 
    COUNT(DE.emp_code) AS todayTotal,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN @SelectedDate >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 1 
                ELSE NULL 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 1 
                ELSE NULL 
            END
    END) AS todayPresent,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 1
    END) AS todayLeave,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN @SelectedDate >= CAST(GETDATE() AS DATE) THEN
            CASE WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 1 ELSE NULL END
        ELSE
            CASE WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 1 ELSE NULL END
    END) AS todayWO,
    COUNT(CASE 
        WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN NULL
        WHEN @SelectedDate >= CAST(GETDATE() AS DATE) THEN
            CASE 
                WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN NULL 
                ELSE 1 
            END
        ELSE
            CASE 
                WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN NULL
                WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN NULL 
                ELSE 1 
            END
    END) AS todayAbsent,
    COUNT(CASE 
        WHEN (
            (@SelectedDate >= CAST(GETDATE() AS DATE) AND (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')))
            OR
            (@SelectedDate < CAST(GETDATE() AS DATE) AND (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                  OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')))
        )
         AND DE.in1 IS NOT NULL
         AND (
             ISNULL(DE.latearrival, 0) > 0
             OR (ISNULL(DE.shiftstarttime, 0) > 0 AND CAST(DE.in1 AS TIME) > CAST(DATEADD(MINUTE, FLOOR(DE.shiftstarttime) * 60 + ROUND((DE.shiftstarttime - FLOOR(DE.shiftstarttime)) * 100, 0), CAST('00:00:00' AS DATETIME)) AS TIME))
             OR (ISNULL(DE.shiftstarttime, 0) = 0 AND CAST(DE.in1 AS TIME) > '09:30:00')
         ) THEN 1
    END) AS todayLate
FROM DailyEmp DE
LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status;
`;

        const [results] = await sequelize.query(query, { replacements: { selectedDate } });
        const summary = results[0] || { todayAbsent: 0, todayPresent: 0, todayWO: 0, todayLeave: 0, todayLate: 0, todayTotal: 0 };

        return res.status(200).json({
            success: true,
            data: {
                todayAbsent: Number(summary.todayAbsent || 0),
                todayPresent: Number(summary.todayPresent || 0),
                todayWO: Number(summary.todayWO || 0),
                todayLeave: Number(summary.todayLeave || 0),
                todayLate: Number(summary.todayLate || 0),
                todayTotal: Number(summary.todayTotal || 0),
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
            if (locArray.length > 0) {
                const locValues = locArray.map(l => `'${String(l).replace(/'/g, "''")}'`).join(",");
                locFilter = `AND (E.Loc_code IN (${locValues}) OR E.LOCATION IN (${locValues}))`;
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

        // Previous month calculation
        const prevM = targetMonth === 1 ? 12 : targetMonth - 1;
        const prevY = targetMonth === 1 ? targetYear - 1 : targetYear;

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
  AND (E.Export_Type < 3 OR E.Export_Type IS NULL)
  ${locFilter}
`;

        const [currRows] = await sequelize.query(query, {
            replacements: { month: targetMonth, year: targetYear }
        });
        const [prevRows] = await sequelize.query(query, {
            replacements: { month: prevM, year: prevY }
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
            if (locArray.length > 0) {
                const locValues = locArray.map(l => `'${String(l).replace(/'/g, "''")}'`).join(",");
                loginLocFilter = `AND (EM.Loc_code IN (${locValues}) OR EM.LOCATION IN (${locValues}))`;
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
            return `(S.salyear = ${p.year} AND S.SalMnth = ${p.month})`;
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
              AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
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
              AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
              ${loginLocFilter}
              ${deptFilter}
            GROUP BY ISNULL(M68.Misc_Name, ISNULL(S.Div_Desc, 'Unassigned'))
            ORDER BY Amount DESC;
        `);

        const [locWiseRows] = await sequelize.query(`
            SELECT 
                ISNULL(M85.Misc_Name, ISNULL(CONVERT(varchar(50), EM.LOCATION), ISNULL(CONVERT(varchar(50), EM.Loc_code), 'Unknown'))) AS Location,
                SUM(ISNULL(S.Gross, 0)) AS TotalSalary,
                SUM(ISNULL(S.Gross_Earn, 0)) AS TotalGrossEarn,
                COUNT(DISTINCT S.Emp_Code) AS EmpCount
            FROM SALARYFILE S WITH (NOLOCK)
            INNER JOIN EMPLOYEEMASTER EM WITH (NOLOCK)
                ON EM.EMPCODE = S.Emp_Code
            LEFT JOIN MISC_MST M85 WITH (NOLOCK) 
                ON M85.Misc_Type = 85 
               AND (M85.Misc_Code = EM.LOCATION OR M85.Misc_Code = CONVERT(varchar(50), EM.Loc_code))
               AND ISNULL(M85.Export_Type, 0) < 3
            WHERE S.SalMnth = ${endMonth} AND S.salyear = ${endYear}
              AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
              ${loginLocFilter}
              ${deptFilter}
            GROUP BY ISNULL(M85.Misc_Name, ISNULL(CONVERT(varchar(50), EM.LOCATION), ISNULL(CONVERT(varchar(50), EM.Loc_code), 'Unknown')))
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

        const branchInput = login_loc || loc_code || Loc_code;
        const locationFilter = buildLocationFilter(branchInput, "EM");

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

        if (type === 'present' || type === 'absent' || type === 'weekly_off' || type === 'on_leave' || type === 'leave' || type === 'late') {
            const selectedDate = req.body.selectedDate || new Date().toISOString().split("T")[0];
            const filterClause = type === 'present'
                ? "WHERE AtnCategory = 'PRESENT'"
                : type === 'absent'
                ? "WHERE AtnCategory = 'ABSENT'"
                : (type === 'weekly_off')
                ? "WHERE AtnCategory = 'WEEKLY OFF'"
                : (type === 'on_leave' || type === 'leave')
                ? "WHERE AtnCategory = 'LEAVE'"
                : "WHERE AtnCategory = 'PRESENT' AND isLate = 1";

            const statusLabel = type === 'present' ? 'PRESENT' : type === 'absent' ? 'ABSENT' : type === 'weekly_off' ? 'WEEKLY OFF' : (type === 'on_leave' || type === 'leave') ? 'LEAVE' : 'LATE';

            const LeftEmp = req.body.LeftEmp;
            const leftEmpFilter = (LeftEmp == 1)
                ? "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' OR CAST(EM.LASTWOR_DATE AS DATE) >= @SelectedDate)"
                : "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')";

            const [atnEmployees] = await sequelize.query(`
DECLARE @SelectedDate DATE = :selectedDate;
;WITH DailyEmp AS (
    SELECT 
        atn.emp_code,
        MAX(EM.EMPFIRSTNAME) AS EMPFIRSTNAME,
        MAX(EM.EMPLASTNAME) AS EMPLASTNAME,
        MAX(EM.EMPLOYEEDESIGNATION) AS EMPLOYEEDESIGNATION,
        MAX(EM.DIVISION) AS DIVISION,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag,
        MIN(atn.in1) AS in1,
        MAX(atn.out1) AS out1,
        MAX(atn.shiftstarttime) AS shiftstarttime,
        MAX(ISNULL(atn.latearrival, 0)) AS latearrival
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= @SelectedDate 
      AND atn.dateoffice < DATEADD(DAY, 1, @SelectedDate)
      AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
      AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= CAST(atn.dateoffice AS DATE))
      ${leftEmpFilter}
      ${locationFilter}
    GROUP BY atn.emp_code
),
EmployeeDailyStatus AS (
    SELECT 
        DE.emp_code AS EMPCODE,
        LTRIM(RTRIM(CONCAT(DE.EMPFIRSTNAME, ' ', DE.EMPLASTNAME))) as name,
        DE.EMPLOYEEDESIGNATION as designation,
        M68.Misc_Name as department,
        CONVERT(VARCHAR(8), DE.in1, 108) as login_time,
        CONVERT(VARCHAR(8), DE.out1, 108) as logout_time,
        CASE
            WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 'LEAVE'
            WHEN @SelectedDate >= CAST(GETDATE() AS DATE) THEN
                CASE
                    WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY OFF'
                    WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 'PRESENT'
                    ELSE 'ABSENT'
                END
            ELSE
                CASE
                    WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY OFF'
                    WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                          OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 'PRESENT'
                    ELSE 'ABSENT'
                END
        END AS AtnCategory,
        CASE 
            WHEN (
                (@SelectedDate >= CAST(GETDATE() AS DATE) AND (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')))
                OR
                (@SelectedDate < CAST(GETDATE() AS DATE) AND (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                      OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')))
            )             AND DE.in1 IS NOT NULL
             AND (
                ISNULL(DE.latearrival, 0) > 0
                OR (ISNULL(DE.shiftstarttime, 0) > 0 AND CAST(DE.in1 AS TIME) > CAST(DATEADD(MINUTE, FLOOR(DE.shiftstarttime) * 60 + ROUND((DE.shiftstarttime - FLOOR(DE.shiftstarttime)) * 100, 0), CAST('00:00:00' AS DATETIME)) AS TIME))
                OR (ISNULL(DE.shiftstarttime, 0) = 0 AND CAST(DE.in1 AS TIME) > '09:30:00')
             ) THEN 1 ELSE 0 
        END AS isLate
    FROM DailyEmp DE
    LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status
    LEFT JOIN MISC_MST M68 WITH (NOLOCK) ON M68.Misc_Type = 68 AND M68.Misc_Code = DE.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
)
SELECT 
    EMPCODE,
    name,
    designation,
    department,
    login_time,
    logout_time,
    '${statusLabel}' as status
FROM EmployeeDailyStatus
${filterClause}
ORDER BY EMPCODE ASC;
`, { replacements: { selectedDate } });

            return res.status(200).send({
                success: true,
                data: atnEmployees,
                total: atnEmployees.length,
                type: type
            });
        }

        if (type === 'range_absent_unique') {
            const startDate = req.body.from_date || req.body.startDate || '2026-10-01';
            const endDate = req.body.to_date || req.body.endDate || '2026-10-21';
            const LeftEmp = req.body.LeftEmp;
            const leftEmpRangeFilter = (LeftEmp == 1)
                ? "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '' OR CAST(EM.LASTWOR_DATE AS DATE) >= CAST(atn.dateoffice AS DATE))"
                : "AND (EM.LASTWOR_DATE IS NULL OR EM.LASTWOR_DATE = '')";

            const [uniqueAbsent] = await sequelize.query(`
;WITH DateRange AS (
    SELECT CAST(:startDate AS DATE) AS DateValue
    UNION ALL
    SELECT DATEADD(DAY, 1, DateValue)
    FROM DateRange
    WHERE DateValue < CAST(:endDate AS DATE)
),
DailyEmp AS (
    SELECT 
        CAST(atn.dateoffice AS DATE) AS dateoffice,
        atn.emp_code,
        MAX(EM.EMPFIRSTNAME) AS EMPFIRSTNAME,
        MAX(EM.EMPLASTNAME) AS EMPLASTNAME,
        MAX(EM.EMPLOYEEDESIGNATION) AS EMPLOYEEDESIGNATION,
        MAX(EM.DIVISION) AS DIVISION,
        LTRIM(RTRIM(MAX(atn.status))) AS status,
        LTRIM(RTRIM(MAX(atn.flag))) AS flag
    FROM attendancetable atn WITH (NOLOCK)
    JOIN employeemaster EM WITH (NOLOCK) ON EM.empcode = atn.emp_code
    JOIN Employee_AtnStatus eas WITH (NOLOCK) ON eas.Status = atn.Status
    WHERE atn.dateoffice >= :startDate 
      AND atn.dateoffice < DATEADD(DAY, 1, :endDate)
      AND (EM.Export_Type < 3 OR EM.Export_Type IS NULL)
      AND (EM.CURRENTJOINDATE IS NULL OR EM.CURRENTJOINDATE = '' OR CAST(EM.CURRENTJOINDATE AS DATE) <= CAST(atn.dateoffice AS DATE))
      ${leftEmpRangeFilter}
      ${locationFilter}
    GROUP BY CAST(atn.dateoffice AS DATE), atn.emp_code
),
EmployeeDailyStatus AS (
    SELECT 
        DE.dateoffice,
        DE.emp_code AS EMPCODE,
        LTRIM(RTRIM(CONCAT(DE.EMPFIRSTNAME, ' ', DE.EMPLASTNAME))) as name,
        DE.EMPLOYEEDESIGNATION as designation,
        M68.Misc_Name as department,
        CASE
            WHEN (EAS.Leave = 1 OR DE.status IN ('PL', 'ML', 'HEL', 'CL', 'SL', 'EL')) THEN 'LEAVE'
            WHEN DE.dateoffice >= CAST(GETDATE() AS DATE) THEN
                CASE
                    WHEN (DE.flag = 'WO' OR DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY_OFF'
                    WHEN (DE.flag = 'P' OR (DE.flag <> 'A' AND DE.flag IS NOT NULL AND DE.flag <> '' AND DE.flag <> 'WO')) THEN 'PRESENT'
                    ELSE 'ABSENT'
                END
            ELSE
                CASE
                    WHEN (DE.status = 'WO' OR (EAS.WeekOff = 1 AND DE.status NOT IN ('WOP', 'POW', 'HP'))) THEN 'WEEKLY_OFF'
                    WHEN (EAS.Present = 1 OR EAS.HalfDay = 1 OR EAS.Relaxation = 1 OR ISNULL(EAS.Value, 0) > 0 
                          OR DE.status IN ('P', 'EG', 'DEV', 'MP', 'LP', 'TO', 'HP', 'WOP', 'POW', 'P1F', 'P2F', 'PHD', 'HLF')) THEN 'PRESENT'
                    ELSE 'ABSENT'
                END
        END AS AtnCategory
    FROM DailyEmp DE
    LEFT JOIN Employee_AtnStatus EAS WITH (NOLOCK) ON EAS.Status = DE.status
    LEFT JOIN MISC_MST M68 WITH (NOLOCK) ON M68.Misc_Type = 68 AND M68.Misc_Code = DE.DIVISION AND (ISNULL(M68.Export_Type, 0) < 3)
)
SELECT 
    EMPCODE,
    name,
    designation,
    department,
    COUNT(dateoffice) as absent_days,
    'ABSENT' as status
FROM EmployeeDailyStatus
WHERE AtnCategory = 'ABSENT'
GROUP BY EMPCODE, name, designation, department
ORDER BY absent_days DESC, EMPCODE ASC
OPTION (MAXRECURSION 0);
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
































exports.attendanceReport = async function (req, res) {
    // const sequelize = await dbname(req,req.headers.compcode);
    const sequelize = await dbname(req, req.query.compcode);
    try {
        const data = req.body;
        const dateto = data.dateto;
        const dateFrom = data.dateFrom;
        const region = data.region;
        const channel = data.channel;
        const Cluster = data.Cluster;
        const location = data.location;
        const section = data.section;
        const department = data.department;
        const designation = data.designation;      
        const emptype = data.emptype;
        const empcode = data.empcode;
        const reporttype = data.reporttype;
        const LeftEmp = data.LeftEmp;
        var query;
        query = `select empcode from employeemaster where export_type<3`;
        if (region) query += ` and sal_region in (${region}) `;
        if (channel) query += ` and channel in (${channel}) `;
        if (Cluster) query += ` and CLUSTER in (${Cluster}) `;
        const user_location = data.user_location;
        if (parseInt(user_location)) {
            if (location) query += `and location in (${location}) `;
        } else {
            if (location) query += `and location in (select misc_code from misc_mst where misc_type = 85 and misc_hod in (${location})) `;
        }
        if (section) query += `and section in (${section}) `;
        if (department) query += `and division in (${department}) `;
        if (designation) {
            // Split by comma and wrap each with double single-quotes
            const desigList = designation
                .split(',')
                .map(d => `''${d.trim()}''`)
                .join(',');
            query += ` AND EMPLOYEEDESIGNATION IN (${desigList})`;
        }
        if (emptype) query += `and emptype in (${emptype}) `;
        if (dateFrom) query += `and CURRENTJOINDATE <= @EndDate `;
        if (empcode) {
            query += `and empcode in (''${empcode}'') `;
        }
        if (LeftEmp == 1) {
            query += `and (lastwor_date IS NULL OR lastwor_date > @StartDate) `
        }
        else {
            query += `and lastwor_date IS NULL `
        }
        console.log(query, "this is query ")
        let main_queryCopy;
        console.log(req.query.compcode.trim().toLowerCase())
        if (req.query.compcode.trim().toLowerCase().split("-")[0] == 'seva') {
            console.log('ye chal rha h ')
            main_queryCopy = `DECLARE @StartDate DATE = '${dateFrom}';
DECLARE @EndDate DATE = '${dateto}';
DECLARE @TempTable TABLE (
DateValue DATE
);
DECLARE @Columns NVARCHAR(MAX);
DECLARE @Columns1 NVARCHAR(MAX);
DECLARE @Columns2 NVARCHAR(MAX);
DECLARE @Columns3 NVARCHAR(MAX);
DECLARE @PivotQuery NVARCHAR(MAX);
DECLARE @PivotColumns NVARCHAR(MAX);
DECLARE @StatusColumns NVARCHAR(MAX);
DECLARE @StatusColumns2 NVARCHAR(MAX);
WITH DateRange AS (
SELECT @StartDate AS DateValue
UNION ALL
SELECT DATEADD(DAY, 1, DateValue)
FROM DateRange
WHERE DateValue < @EndDate
)
INSERT INTO @TempTable (DateValue)
SELECT DateValue
FROM DateRange
OPTION (MAXRECURSION 0);
SELECT @PivotColumns = STRING_AGG(QUOTENAME(DateValue), ',')
FROM @TempTable;
SELECT @Columns = COALESCE(@Columns + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) FROM @TempTable;
SELECT @Columns1 = COALESCE(@Columns1 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') FROM @TempTable;
SELECT @Columns2 = COALESCE(@Columns2 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SELECT @Columns3 = COALESCE(@Columns3 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SET @StatusColumns = (
SELECT STRING_AGG('SUM(IIF(status=''' + status + ''', 1, 0)) AS ' + QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
) AS StatusList
);
SET @StatusColumns2 = (
SELECT STRING_AGG( QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
) AS StatusList
);
SET @PivotQuery = '
select fst.emp_code AS Empcode,
(select top 1 concat(title,'' '',empfirstname,'' '',EMPLASTNAME) from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as EmployeeName,
(select top 1 CURRENTJOINDATE from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as JoiningDate,
(select top 1 misc_name from misc_mst where misc_type = 91 and misc_code =(select top 1 sal_region from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Region,
(select top 1 misc_name from misc_mst where misc_type = 627 and misc_code =(select top 1 channel from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Channel,
(select top 1 misc_name from misc_mst where misc_type = 626 and misc_code =(select top 1 cluster from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Cluster,
(select top 1 misc_name from misc_mst where misc_type = 85 and misc_code =(select top 1 location from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Location,
(select top 1 misc_name from misc_mst where misc_type = 81 and misc_code =(select top 1 section from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Section,
(select top 1 misc_name from misc_mst where misc_type = 68 and misc_code =(select top 1 division from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Department,
(select top 1 EMPLOYEEDESIGNATION from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as Designation,
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count() from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
FROM (
SELECT EMP_CODE, dateoffice, status
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS p1
PIVOT (
MAX(status) FOR dateoffice IN (' + @PivotColumns + ')
) AS p)as fst
INNER JOIN (
SELECT EMP_CODE, ' + @Columns1 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),in1,108) as in1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(in1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p2
) AS p2 ON fst.EMP_CODE = p2.EMP_CODE
INNER JOIN (
SELECT EMP_CODE, ' + @Columns2 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),out1,108) as out1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(out1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p3
) AS asd ON fst.EMP_CODE = asd.EMP_CODE
inner Join (
SELECT emp_code, ' + @StatusColumns + ' ,(SUM(
CASE
WHEN status = ''POW'' AND ISNULL(presentvalue,0) > 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(presentvalue,0) + ISNULL(wo_value,0)
WHEN ISNULL(presentvalue,0) = 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(wo_value,0)
ELSE ISNULL(presentvalue,0)
END
)
SUM(CASE WHEN status = ''A'' THEN (absentvalue)/2 ELSE 0 END) )
AS Present
,sum(penalty_days) as penalty
FROM attendancetable
join ( select value, status as st2,penalty_days from Employee_AtnStatus) as abcdss on abcdss.st2 = attendancetable.status
--join employeemaster on empcode = emp_code
where dateoffice between @StartDate and @EndDate GROUP BY emp_code
) as gghf on fst.emp_code = gghf.emp_code '
;
EXEC sp_executesql @PivotQuery, N'@StartDate DATE, @EndDate DATE', @StartDate, @EndDate
`;
        }
        else if (req.query.compcode.toLowerCase().split("-")[0] == 'bcpl') {
            console.log('ye chal rha h bcpl ')
            main_queryCopy = `DECLARE @StartDate DATE = '${dateFrom}';
DECLARE @EndDate DATE = '${dateto}';
DECLARE @TempTable TABLE (
DateValue DATE
);
DECLARE @Columns NVARCHAR(MAX);
DECLARE @Columns1 NVARCHAR(MAX);
DECLARE @Columns2 NVARCHAR(MAX);
DECLARE @Columns3 NVARCHAR(MAX);
DECLARE @PivotQuery NVARCHAR(MAX);
DECLARE @PivotColumns NVARCHAR(MAX);
DECLARE @StatusColumns NVARCHAR(MAX);
DECLARE @StatusColumns2 NVARCHAR(MAX);
WITH DateRange AS (
SELECT @StartDate AS DateValue
UNION ALL
SELECT DATEADD(DAY, 1, DateValue)
FROM DateRange
WHERE DateValue < @EndDate
)
INSERT INTO @TempTable (DateValue)
SELECT DateValue
FROM DateRange
OPTION (MAXRECURSION 0);
SELECT @PivotColumns = STRING_AGG(QUOTENAME(DateValue), ',')
FROM @TempTable;
SELECT @Columns = COALESCE(@Columns + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) FROM @TempTable;
SELECT @Columns1 = COALESCE(@Columns1 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') FROM @TempTable;
SELECT @Columns2 = COALESCE(@Columns2 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SELECT @Columns3 = COALESCE(@Columns3 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SET @StatusColumns = (
SELECT STRING_AGG(
'SUM(IIF(status=''' + status + ''', ISNULL(value,0), 0)) AS ' + QUOTENAME(status),
', '
)
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate AND status <> 'A'
) AS StatusList
);

SET @StatusColumns2 = (
SELECT STRING_AGG( QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate AND status <> 'A'
) AS StatusList
);
SET @PivotQuery = '
select fst.emp_code AS Empcode,
(select top 1 concat(title,'' '',empfirstname,'' '',EMPLASTNAME) from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as EmployeeName,
(select top 1 CURRENTJOINDATE from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as JoiningDate,
(select top 1 misc_name from misc_mst where misc_type = 91 and misc_code =(select top 1 sal_region from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Region,
(select top 1 misc_name from misc_mst where misc_type = 627 and misc_code =(select top 1 channel from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Channel,
(select top 1 misc_name from misc_mst where misc_type = 626 and misc_code =(select top 1 cluster from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Cluster,
(select top 1 misc_name from misc_mst where misc_type = 85 and misc_code =(select top 1 location from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Location,
(select top 1 misc_name from misc_mst where misc_type = 81 and misc_code =(select top 1 section from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Section,
(select top 1 misc_name from misc_mst where misc_type = 68 and misc_code =(select top 1 division from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Department,
(select top 1 EMPLOYEEDESIGNATION from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as Designation,
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.Absent_Value as [Absent Value],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count() from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
FROM (
SELECT EMP_CODE, dateoffice, status
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS p1
PIVOT (
MAX(status) FOR dateoffice IN (' + @PivotColumns + ')
) AS p)as fst
INNER JOIN (
SELECT EMP_CODE, ' + @Columns1 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),in1,108) as in1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(in1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p2
) AS p2 ON fst.EMP_CODE = p2.EMP_CODE
INNER JOIN (
SELECT EMP_CODE, ' + @Columns2 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),out1,108) as out1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(out1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p3
) AS asd ON fst.EMP_CODE = asd.EMP_CODE
inner Join (
SELECT emp_code, ' + @StatusColumns + ', SUM(
CASE
WHEN status = ''POW'' AND ISNULL(presentvalue,0) > 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(presentvalue,0) + ISNULL(wo_value,0)
WHEN ISNULL(presentvalue,0) = 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(wo_value,0)
ELSE ISNULL(presentvalue,0)
END
)
AS Present,
SUM(
CASE
WHEN absentvalue > 0
THEN absentvalue
ELSE 0
END
) AS Absent_Value
,sum(penalty_days) as penalty
FROM attendancetable
join ( select value, status as st2,penalty_days from Employee_AtnStatus) as abcdss on abcdss.st2 = attendancetable.status
--join employeemaster on empcode = emp_code
where dateoffice between @StartDate and @EndDate GROUP BY emp_code
) as gghf on fst.emp_code = gghf.emp_code '
;
EXEC sp_executesql @PivotQuery, N'@StartDate DATE, @EndDate DATE', @StartDate, @EndDate`;
        }
        else if (req.query.compcode.toLowerCase().split("-")[0] == 'arora') {
            console.log('ye chal rha h bcpl ')
            main_queryCopy = `DECLARE @StartDate DATE = '${dateFrom}';
DECLARE @EndDate DATE = '${dateto}';
DECLARE @TempTable TABLE (
DateValue DATE
);
DECLARE @Columns NVARCHAR(MAX);
DECLARE @Columns1 NVARCHAR(MAX);
DECLARE @Columns2 NVARCHAR(MAX);
DECLARE @Columns3 NVARCHAR(MAX);
DECLARE @PivotQuery NVARCHAR(MAX);
DECLARE @PivotColumns NVARCHAR(MAX);
DECLARE @StatusColumns NVARCHAR(MAX);
DECLARE @StatusColumns2 NVARCHAR(MAX);
WITH DateRange AS (
SELECT @StartDate AS DateValue
UNION ALL
SELECT DATEADD(DAY, 1, DateValue)
FROM DateRange
WHERE DateValue < @EndDate
)
INSERT INTO @TempTable (DateValue)
SELECT DateValue
FROM DateRange
OPTION (MAXRECURSION 0);
SELECT @PivotColumns = STRING_AGG(QUOTENAME(DateValue), ',')
FROM @TempTable;
SELECT @Columns = COALESCE(@Columns + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) FROM @TempTable;
SELECT @Columns1 = COALESCE(@Columns1 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') FROM @TempTable;
SELECT @Columns2 = COALESCE(@Columns2 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SELECT @Columns3 = COALESCE(@Columns3 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SET @StatusColumns = (
SELECT STRING_AGG(
'SUM(IIF(atn.status = '''
REPLACE(status, '''', '''''')
''', 1, 0)) AS ' + QUOTENAME(status),
', '
)
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice >= @StartDate
AND dateoffice < DATEADD(DAY, 1, @EndDate)
) AS StatusList
);
SET @StatusColumns2 = (
SELECT STRING_AGG( QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
) AS StatusList
);
SET @PivotQuery = '
select fst.emp_code AS Empcode,
(select top 1 concat(title,'' '',empfirstname,'' '',EMPLASTNAME) from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as EmployeeName,
(select top 1 CURRENTJOINDATE from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as JoiningDate,
(select top 1 misc_name from misc_mst where misc_type = 91 and misc_code =(select top 1 sal_region from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Region,
(select top 1 misc_name from misc_mst where misc_type = 627 and misc_code =(select top 1 channel from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Channel,
(select top 1 misc_name from misc_mst where misc_type = 626 and misc_code =(select top 1 cluster from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Cluster,
(select top 1 misc_name from misc_mst where misc_type = 85 and misc_code =(select top 1 location from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Location,
(select top 1 misc_name from misc_mst where misc_type = 81 and misc_code =(select top 1 section from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Section,
(select top 1 misc_name from misc_mst where misc_type = 68 and misc_code =(select top 1 division from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Department,
(select top 1 EMPLOYEEDESIGNATION from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as Designation,
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count() from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
FROM (
SELECT EMP_CODE, dateoffice, status
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS p1
PIVOT (
MAX(status) FOR dateoffice IN (' + @PivotColumns + ')
) AS p)as fst
INNER JOIN (
SELECT EMP_CODE, ' + @Columns1 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),in1,108) as in1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(in1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p2
) AS p2 ON fst.EMP_CODE = p2.EMP_CODE
INNER JOIN (
SELECT EMP_CODE, ' + @Columns2 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),out1,108) as out1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(out1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p3
) AS asd ON fst.EMP_CODE = asd.EMP_CODE
INNER JOIN (
SELECT
atn.EMP_CODE,
' + @StatusColumns + ',
SUM(ISNULL(abcdss.Value, 0)) AS Present,
SUM(ISNULL(abcdss.penalty_days, 0)) AS penalty
FROM attendancetable AS atn
INNER JOIN Employee_AtnStatus AS abcdss
ON abcdss.Status = atn.Status
WHERE atn.dateoffice >= @StartDate
AND atn.dateoffice < DATEADD(DAY, 1, @EndDate)
AND atn.EMP_CODE IN (${query})
GROUP BY atn.EMP_CODE
) AS gghf
ON fst.EMP_CODE = gghf.EMP_CODE '
;
EXEC sp_executesql @PivotQuery, N'@StartDate DATE, @EndDate DATE', @StartDate, @EndDate
`;
        }
        else {
            main_queryCopy = `DECLARE @StartDate DATE = '${dateFrom}';
DECLARE @EndDate DATE = '${dateto}';
DECLARE @TempTable TABLE (
DateValue DATE
);
DECLARE @Columns NVARCHAR(MAX);
DECLARE @Columns1 NVARCHAR(MAX);
DECLARE @Columns2 NVARCHAR(MAX);
DECLARE @Columns3 NVARCHAR(MAX);
DECLARE @PivotQuery NVARCHAR(MAX);
DECLARE @PivotColumns NVARCHAR(MAX);
DECLARE @StatusColumns NVARCHAR(MAX);
DECLARE @StatusColumns2 NVARCHAR(MAX);
WITH DateRange AS (
SELECT @StartDate AS DateValue
UNION ALL
SELECT DATEADD(DAY, 1, DateValue)
FROM DateRange
WHERE DateValue < @EndDate
)
INSERT INTO @TempTable (DateValue)
SELECT DateValue
FROM DateRange
OPTION (MAXRECURSION 0);
SELECT @PivotColumns = STRING_AGG(QUOTENAME(DateValue), ',')
FROM @TempTable;
SELECT @Columns = COALESCE(@Columns + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) FROM @TempTable;
SELECT @Columns1 = COALESCE(@Columns1 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') FROM @TempTable;
SELECT @Columns2 = COALESCE(@Columns2 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SELECT @Columns3 = COALESCE(@Columns3 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_in1') + ', ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM') + '_out1') FROM @TempTable;
SET @StatusColumns = (
SELECT STRING_AGG('SUM(IIF(status=''' + status + ''', 1, 0)) AS ' + QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
) AS StatusList
);
SET @StatusColumns2 = (
SELECT STRING_AGG( QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
) AS StatusList
);
SET @PivotQuery = '
select fst.emp_code AS Empcode,
(select top 1 concat(title,'' '',empfirstname,'' '',EMPLASTNAME) from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as EmployeeName,
(select top 1 CURRENTJOINDATE from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as JoiningDate,
(select top 1 misc_name from misc_mst where misc_type = 91 and misc_code =(select top 1 sal_region from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Region,
(select top 1 misc_name from misc_mst where misc_type = 627 and misc_code =(select top 1 channel from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Channel,
(select top 1 misc_name from misc_mst where misc_type = 626 and misc_code =(select top 1 cluster from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Cluster,
(select top 1 misc_name from misc_mst where misc_type = 85 and misc_code =(select top 1 location from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Location,
(select top 1 misc_name from misc_mst where misc_type = 81 and misc_code =(select top 1 section from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Section,
(select top 1 misc_name from misc_mst where misc_type = 68 and misc_code =(select top 1 division from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Department,
(select top 1 EMPLOYEEDESIGNATION from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as Designation,
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count() from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
FROM (
SELECT EMP_CODE, dateoffice, status
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS p1
PIVOT (
MAX(status) FOR dateoffice IN (' + @PivotColumns + ')
) AS p)as fst
INNER JOIN (
SELECT EMP_CODE, ' + @Columns1 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),in1,108) as in1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(in1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p2
) AS p2 ON fst.EMP_CODE = p2.EMP_CODE
INNER JOIN (
SELECT EMP_CODE, ' + @Columns2 + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),out1,108) as out1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(out1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p3
) AS asd ON fst.EMP_CODE = asd.EMP_CODE
inner Join (
SELECT emp_code, ' + @StatusColumns + ', SUM(
CASE
WHEN status = ''POW'' AND ISNULL(presentvalue,0) > 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(presentvalue,0) + ISNULL(wo_value,0)
WHEN ISNULL(presentvalue,0) = 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(wo_value,0)
ELSE ISNULL(presentvalue,0)
END
)
AS Present
,sum(penalty_days) as penalty
FROM attendancetable
join ( select value, status as st2,penalty_days from Employee_AtnStatus) as abcdss on abcdss.st2 = attendancetable.status
--join employeemaster on empcode = emp_code
where dateoffice between @StartDate and @EndDate GROUP BY emp_code
) as gghf on fst.emp_code = gghf.emp_code '
;
EXEC sp_executesql @PivotQuery, N'@StartDate DATE, @EndDate DATE', @StartDate, @EndDate
`;
        }
        const main_query2Copy = `DECLARE @StartDate DATE = '${dateFrom}'; -- Set your start date
DECLARE @EndDate DATE = '${dateto}'; -- Set your end date
DECLARE @TempTable TABLE (
DateValue DATE
);
DECLARE @Columns NVARCHAR(MAX);
DECLARE @Columns3 NVARCHAR(MAX);
DECLARE @PivotQuery NVARCHAR(MAX);
DECLARE @PivotColumns NVARCHAR(MAX);
DECLARE @StatusColumns NVARCHAR(MAX);
DECLARE @StatusColumns2 NVARCHAR(MAX);
WITH DateRange AS (
SELECT @StartDate AS DateValue
UNION ALL
SELECT DATEADD(DAY, 1, DateValue)
FROM DateRange
WHERE DateValue < @EndDate
)
INSERT INTO @TempTable (DateValue)
SELECT DateValue
FROM DateRange
OPTION (MAXRECURSION 0);
SELECT @PivotColumns = STRING_AGG(QUOTENAME(DateValue), ',')
FROM @TempTable;
SELECT @Columns = COALESCE(@Columns + ', ', '') + QUOTENAME(FORMAT(DateValue, 'yyyy-MM-dd')) + ' as ' + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) FROM @TempTable;
SELECT @Columns3 = COALESCE(@Columns3 + ', ', '') + QUOTENAME(FORMAT(DateValue, 'dd-MMM')) FROM @TempTable;
SET @StatusColumns = (
SELECT STRING_AGG('SUM(IIF(status=''' + status + ''', 1, 0)) AS ' + QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
) AS StatusList
);
SET @StatusColumns2 = (
SELECT STRING_AGG( QUOTENAME(status), ', ')
FROM (
SELECT DISTINCT status
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
) AS StatusList
);
SET @PivotQuery = '
select fst.emp_code,
(select top 1 concat(title,'' '',empfirstname,'' '',EMPLASTNAME) from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as EmployeeName,
(select top 1 CURRENTJOINDATE from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as JoiningDate,
(select top 1 misc_name from misc_mst where misc_type = 91 and misc_code =(select top 1 sal_region from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Region,
(select top 1 misc_name from misc_mst where misc_type = 627 and misc_code =(select top 1 channel from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Channel,
(select top 1 misc_name from misc_mst where misc_type = 626 and misc_code =(select top 1 cluster from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Cluster,
(select top 1 misc_name from misc_mst where misc_type = 85 and misc_code =(select top 1 location from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Location,
(select top 1 misc_name from misc_mst where misc_type = 81 and misc_code =(select top 1 section from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Section,
(select top 1 misc_name from misc_mst where misc_type = 68 and misc_code =(select top 1 division from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3)) as Department,
(select top 1 EMPLOYEEDESIGNATION from EMPLOYEEMASTER where empcode= fst.emp_code and export_type < 3) as Designation,
CASE
WHEN fst.RowLabel = ''In Time''
THEN (
SELECT TOP 1
CAST(shiftstarttime AS VARCHAR(20))
FROM attendancetable
WHERE Emp_Code = fst.emp_code
AND dateoffice BETWEEN @StartDate AND @EndDate
AND shiftstarttime IS NOT NULL
ORDER BY dateoffice
)
WHEN fst.RowLabel = ''Out Time''
THEN (
SELECT TOP 1
CAST(shiftendtime AS VARCHAR(20))
FROM attendancetable
WHERE Emp_Code = fst.emp_code
AND dateoffice BETWEEN @StartDate AND @EndDate
AND shiftendtime IS NOT NULL
ORDER BY dateoffice
)
ELSE ''''
END AS [SHIFT TIME],fst.RowLabel AS [Type],
'+@Columns3+','+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days] ,'+cast((select top 1 count() from
@TempTable) as varchar(3))+' as MonthCount from (
SELECT 1 AS RowOrder, EMP_CODE,''In Time'' AS RowLabel, ' + @Columns + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),in1,108) as in1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(in1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p1
union all
SELECT 2 AS RowOrder, EMP_CODE,''Out Time'' AS RowLabel, ' + @Columns + '
FROM (
SELECT EMP_CODE, dateoffice, convert (varchar(8),out1,108) as out1
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS src
PIVOT (
MAX(out1) FOR dateoffice IN (' + @PivotColumns + ')
) AS p2
UNION ALL
SELECT 3 AS RowOrder, EMP_CODE,''Hours Worked'' AS RowLabel, ' + @Columns + '
FROM (
SELECT
EMP_CODE,
dateoffice,
CAST(hoursworked AS VARCHAR(20)) AS hoursworked
FROM attendancetable
WHERE dateoffice BETWEEN @StartDate AND @EndDate
AND EMP_CODE IN (${query})
) src
PIVOT (
MAX(hoursworked)
FOR dateoffice IN (' + @PivotColumns + ')
) p3
union all
SELECT 4 AS RowOrder, EMP_CODE,''Day Status'' AS RowLabel, ' + @Columns + '
FROM (
SELECT EMP_CODE, dateoffice, status
FROM attendancetable where dateoffice between @StartDate and @EndDate and EMP_CODE in (${query})
) AS p1
PIVOT (
MAX(status) FOR dateoffice IN (' + @PivotColumns + ')
) AS p4

)as fst inner Join (
SELECT emp_code, ' + @StatusColumns + ', SUM(
CASE
WHEN status = ''POW'' AND ISNULL(presentvalue,0) > 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(presentvalue,0) + ISNULL(wo_value,0)
WHEN ISNULL(presentvalue,0) = 0 AND ISNULL(wo_value,0) > 0 THEN ISNULL(wo_value,0)
ELSE ISNULL(presentvalue,0)
END
)
AS Present
,sum(penalty_days) as penalty
FROM attendancetable
join ( select value, status as st2,penalty_days from Employee_AtnStatus) as abcdss on abcdss.st2 = attendancetable.status
--join employeemaster on empcode = emp_code
where dateoffice between @StartDate and @EndDate
GROUP BY emp_code
) as gghf on fst.emp_code = gghf.emp_code order by fst.emp_code, fst.RowOrder'
;
EXEC sp_executesql @PivotQuery, N'@StartDate DATE, @EndDate DATE', @StartDate, @EndDate;
`;
        let txnDetails;
        let reportName;
        const dateFromStr = new Date(dateFrom).toLocaleDateString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric",
        });

        if (reporttype == 2) {
            console.log(main_query2Copy, "main_query2Copy")
            txnDetails = await sequelize.query(main_query2Copy);
            reportName = `Attendance Summary Report (Multi Line) ${dateFromStr}`;
        } else if (reporttype == 1) {
            console.log(main_queryCopy, 'main_queryCopy')
            txnDetails = await sequelize.query(main_queryCopy);
            reportName = `Attendance Summary Report (Single Line) ${dateFromStr}`;
        }
        const Company_Name = await sequelize.query(
            `select top 1 comp_name from Comp_Mst`
        );
        if (data.output === "pdf") {
            return res.status(200).json({
                companyName: Company_Name[0][0]?.comp_name || "",
                reportName,
                dateFrom,
                dateto,
                reporttype,
                rows: txnDetails[0],
            });
        }
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet("Sheet1");
        const today = new Date();
        const monthYear = today.toLocaleString("default", { month: "long", year: "numeric" });
        const formattedDate = today.toLocaleString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric"
        });
        worksheet.mergeCells("A1:E1");
        worksheet.getCell("A1").value = `${Company_Name[0][0]?.comp_name}`; // Replace with your company name
        worksheet.getCell("A1").alignment = {
            vertical: "middle",
            horizontal: "center",
        }; // Center the text
        worksheet.getCell("A1").font = { bold: true, size: 16 }; // Make the text bold and increase font size
        worksheet.mergeCells("A2:E2");
        worksheet.getCell("A2").value = `${reportName} Generated Date: ${formattedDate}`; // Replace with your company name
        worksheet.getCell("A2").alignment = {
            vertical: "middle",
            horizontal: "center",
        }; // Center the text

        // Add headers for the data starting from the 3rd row
        const headers = Object?.keys(txnDetails[0][0]);
        const headerRow = worksheet.addRow(headers);
        headerRow.eachCell((cell) => {
            cell.font = { bold: true, color: { argb: "FFFFFFFF" } }; // white font color
            cell.fill = {
                type: "pattern",
                pattern: "solid",
                fgColor: { argb: "FF006400" }, // dark green background color
            };
        });
        // txnDetails[0]?.forEach((obj) => {
        // const values = Object.values(obj);
        // worksheet.addRow(values);
        // });
        txnDetails[0]?.forEach((obj) => {
            const trimmedValues = Object.values(obj).map((val) =>
                typeof val === "string" ? val.trim() : val
            );
            worksheet.addRow(trimmedValues);
        });
        // Find the index of "DOB" in headers
        const dobIndex = headers.indexOf('JoiningDate') + 1; // +1 because columns are 1-based
        if (dobIndex > 0) {
            // Format the DOB column
            worksheet.getColumn(dobIndex).eachCell({ includeEmpty: false }, (cell, rowNumber) => {
                // Skip header row
                if (rowNumber > 3) { // assuming headers are at row 3
                    const dataRow = txnDetails[0][rowNumber - 4]; // adjust based on your data
                    const dateValue = dataRow['JoiningDate'];
                    if (dateValue) {
                        // Convert to Date object if not already
                        const dateObj = new Date(dateValue);
                        cell.value = dateObj;
                        cell.numFmt = 'dd mmm yyyy'; // format as "12 Jun 2025"
                    }
                }
            });
        }
        // worksheet.columns.forEach(column => {
        // let maxWidth = 0;
        // column.eachCell({ includeEmpty: true }, cell => {
        // const columnWidth = cell.value ? cell.value.toString().length : 10; // Minimum width 10
        // maxWidth = Math.max(maxWidth, columnWidth);
        // });
        // column.width = maxWidth < 30 ? maxWidth : 30; // Set maximum width to 30
        // });
        res
            .status(200)
            .setHeader(
                "Content-Type",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            );
        res.setHeader(
            "Content-Disposition",
            'attachment; filename="Attendance_Report.xlsx"'
        );
        return workbook.xlsx
            .write(res)
            .then(() => {
                res.end();
            })
            .catch((error) => {
                console.error("Error creating workbook:", error);
                res.status(500).send("Internal Server Error");
            });
    } catch (e) {
        console.log(e)
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet("Sheet1");
        res
            .status(200)
            .setHeader(
                "Content-Type",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            );
        res.setHeader(
            "Content-Disposition",
            'attachment; filename="AttdenceReport.xlsx"'
        );
        return workbook.xlsx
            .write(res)
            .then(() => {
                res.end();
            })
            .catch((error) => {
                console.error("Error creating workbook:", error);
                res.status(500).send("Internal Server Error");
            });
    } finally {
        await sequelize.close();
    }
};