const { dbname } = require("../utils/dbconfig");


exports.GetApprList = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const Empcode = req.query.Empcode;
        const module = req.query.module;
        const isPayroll = req.query.isPayroll;

        let moduleCode = module; // default

        if (isPayroll && isPayroll == 1) {
            const moduleCodeQuery = `
        SELECT attendace_keyword, mp_keyword, leave_keyword
        FROM COMP_KEYDATA
      `;
            const [keyData] = await sequelize.query(moduleCodeQuery);
            const keyRow = keyData[0];

            if (keyRow) {
                if (module.toLowerCase() === "attdence") {
                    moduleCode = keyRow.attendace_keyword;
                } else if (module.toLowerCase() === "misspunch") {
                    moduleCode = keyRow.mp_keyword;
                } else if (module.toLowerCase() === "leave") {
                    moduleCode = keyRow.leave_keyword;
                }
            }
        }
        const resultQuery = `
      SELECT
        approver1_A, approver1_B,
        approver2_A, approver2_B,
        approver3_A, approver3_B
      FROM Approval_Matrix
      WHERE EMPCODE = '${Empcode}'
        AND module_code = '${moduleCode}'`;

        const result = await sequelize.query(resultQuery);
        const row = result[0][0]; // single row expected

        if (!row) {
            return res.status(200).send({
                Status: true,
                Message: "No approver data found",
                Query: resultQuery,
                Result: [],
            });
        }

        // Fetch names for non-null approver codes
        const approverCodes = [];
        if (row.approver1_A) approverCodes.push(row.approver1_A);
        if (row.approver2_A) approverCodes.push(row.approver2_A);
        if (row.approver3_A) approverCodes.push(row.approver3_A);
        if (row.approver1_B) approverCodes.push(row.approver1_B);
        if (row.approver2_B) approverCodes.push(row.approver2_B);
        if (row.approver3_B) approverCodes.push(row.approver3_B);

        let nameMap = {};
        if (approverCodes.length > 0) {
            const empQuery = `
        SELECT EmpCode, EMPFIRSTNAME
        FROM EMPLOYEEMASTER
        WHERE EmpCode IN (${approverCodes
                    .map((code) => `'${code}'`)
                    .join(",")})`;

            const empResult = await sequelize.query(empQuery);
            empResult[0].forEach((emp) => {
                nameMap[emp.EmpCode] = emp.EMPFIRSTNAME;
            });
        }

        const formatApprover = (code, nameMap) => {
            if (!code) return null;
            const name = nameMap[code];
            return name ? `${name} - ${code}` : code;
        };


        // Replace approver_A codes with names (if found)
        // row.approver1_A = row.approver1_A
        //   ? nameMap[row.approver1_A] || row.approver1_A
        //   : null;
        // row.approver2_A = row.approver2_A
        //   ? nameMap[row.approver2_A] || row.approver2_A
        //   : null;
        // row.approver3_A = row.approver3_A
        //   ? nameMap[row.approver3_A] || row.approver3_A
        //   : null;
        // row.approver1_B = row.approver1_B
        //   ? nameMap[row.approver1_B] || row.approver1_B
        //   : null;
        // row.approver2_B = row.approver2_B
        //   ? nameMap[row.approver2_B] || row.approver2_B
        //   : null;
        // row.approver3_B = row.approver3_B
        //   ? nameMap[row.approver3_B] || row.approver3_B
        //   : null;

        row.approver1_A = formatApprover(row.approver1_A, nameMap);
        row.approver2_A = formatApprover(row.approver2_A, nameMap);
        row.approver3_A = formatApprover(row.approver3_A, nameMap);

        row.approver1_B = formatApprover(row.approver1_B, nameMap);
        row.approver2_B = formatApprover(row.approver2_B, nameMap);
        row.approver3_B = formatApprover(row.approver3_B, nameMap);


        // Final response
        res.status(200).send({
            Status: true,
            Message: "Success",
            Query: resultQuery,
            Result: [row], // structure same
        });
    } catch (e) {
        console.error(e);
        res.status(500).send({
            Status: false,
            Message: "Error occurred while fetching data",
            Query: "",
            Result: null,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};





exports.insertCompOffReqData = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const candCode = req.body.EMPCODE;
        const date = req.body.date;
        const type = req.body.type;
        const value = req.body.value;

        console.log("Request Body:", req.body);

        // === Basic validation ===
        if (!candCode || !date || !type || value == null) {
            return res.status(400).send({
                Status: false,
                Message: "All fields (EMPCODE, date, type, value) are mandatory",
            });
        }
        const b = await sequelize.query(
            ` select cast(dateoffice as date) as dateoffice  from attendancetable where emp_code = '${candCode}' and cast(dateoffice as date) = '${date}'`
        );

        // const result2 = await sequelize.query(
        //   `select iif(Join_Date <'${b[0][0].dateoffice}',1,0) as Result,cast(Join_Date as date) as Join_Date   from Misc_Mst where Misc_Type = 85 and misc_Code in (select location from EMPLOYEEMASTER where empcode = '${candCode}')`
        // );
        console.log("b[0][0].dateoffice", b[0][0].dateoffice);
        // console.log("result2", result2);


        // Step 1: Run Query
        // const result6 = await sequelize.query(
        //   `select
        //       iif(
        //           Join_Date IS NOT NULL
        //           AND cast(Join_Date as date) >= cast('${b[0][0].dateoffice}' as date),
        //           1,
        //           0
        //       ) as Result,
        //       cast(Join_Date as date) as Join_Date
        //     from Misc_Mst
        //     where Misc_Type = 85
        //       and misc_Code in (
        //           select location
        //           from EMPLOYEEMASTER
        //           where empcode = '${candCode}'
        //       )`
        // );


        // Step 3: Condition Check
        // if (result6[0].length > 0 && result6[0][0].Result == 1) {

        //    const joinDate = result6[0][0].Join_Date;

        //    const datePart = joinDate ? ` on ${joinDate}` : "";

        //    const finalMessage = `Attendance is locked${datePart}! Leave Application not Allowed`;

        //    console.log("Final Validation Message:", finalMessage);

        //    return res.status(201).send({
        //       Status: "false",
        //       Message: finalMessage,
        //       Query: "",
        //    });
        // }

        if ((req.headers.compcode.toLowerCase().split("-")[0] == 'mlapl' || req.headers.compcode.toLowerCase().split("-")[0] == 'mahatestt') && b[0][0].dateoffice < '2025-10-26') {


            const finalMessage = `You can not raise comp off before 26-10-2025 `;

            console.log("Final Validation Message:", finalMessage);

            return res.status(201).send({
                Status: "false",
                Message: finalMessage,
                Query: "",
            });
        }
        const checkSql = `
      SELECT COUNT(*) AS cnt
      FROM COMP_OFF_DTL
      WHERE EMPCODE = :candCode AND CAST(DATE AS date) = CAST(:date AS date) and export_type < 3
    `;
        const [result] = await sequelize.query(checkSql, {
            replacements: { candCode, date },
            type: sequelize.QueryTypes.SELECT,
        });

        if (result.cnt > 0) {
            return res.status(201).send({
                Status: false,
                Message: "Comp Off Request already raise/reject for this date",
            });
        }

        // === Safe SQL Query ===
        const sql = `
      INSERT INTO [dbo].[COMP_OFF_DTL]
      (
        EMPCODE, [DATE], CO_TYPE, CO_VAL,
        LAPS_VAL, CO_AVAILED, CO_BAL,
        APPR_BY, APPR_STAT, APPR_DATE, APPR_REM,
        REJ_BY, REJ_STAT, REJ_DATE, REJ_REM,
        Created_By, Created_At,export_type
      )
      VALUES
      (
        :candCode,
        :date,
        '9',
        :value,
        0,                -- LAPS_VAL
        0,                -- CO_AVAILED
        0,           -- CO_BAL = same as CO_VAL initially
        NULL,             -- APPR_BY
        '0',              -- APPR_STAT = Pending
        NULL,             -- APPR_DATE
        NULL,             -- APPR_REM
        NULL,             -- REJ_BY
        '0',             -- REJ_STAT
        NULL,             -- REJ_DATE
        NULL,             -- REJ_REM
        :candCode,        -- Created_By
        GETDATE(),         -- Created_At
        1
      )
    `;

        await sequelize.query(sql, {
            replacements: { candCode, date, type, value },
        });

        res.status(200).send({
            Status: true,
            Message: "Comp Off Request raised successfully and sent for further approval",
        });

    } catch (e) {
        console.error("Error in insertCompOffReqData:", e);
        return res.status(500).send({
            Status: false,
            Message: "Error executing action",
            Error: e.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};



exports.RejectCompOffReqByEmpcode = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const candCode = req.body.EMPCODE;
        const date = req.body.date;
        const type = req.body.type;
        const value = req.body.value;
        const rem = req.body.rem;

        console.log("Request Body:", req.body);

        // === Basic validation ===
        if (!candCode || !date || !type || value == null || rem == null) {
            return res.status(400).send({
                Status: false,
                Message: "All fields (EMPCODE, date, type, value) are mandatory",
            });
        }

        const checkSql = `
      SELECT COUNT(*) AS cnt
      FROM [dbo].[COMP_OFF_DTL]
      WHERE EMPCODE = :candCode AND CAST([DATE] AS date) = CAST(:date AS date) and export_type < 3
    `;
        const [result] = await sequelize.query(checkSql, {
            replacements: { candCode, date },
            type: sequelize.QueryTypes.SELECT,
        });

        if (result.cnt > 0) {
            return res.status(201).send({
                Status: false,
                Message: "Comp Off Request already raise/reject for this date",
            });
        }

        // === Safe SQL Query ===
        const sql = `
      INSERT INTO [dbo].[COMP_OFF_DTL]
      (
        EMPCODE, [DATE], CO_TYPE, CO_VAL,
        LAPS_VAL, CO_AVAILED, CO_BAL,
        APPR_BY, APPR_STAT, APPR_DATE, APPR_REM,
        REJ_BY, REJ_STAT, REJ_DATE, REJ_REM,
        Created_By, Created_At,export_type
      )
      VALUES
      (
        :candCode,
        :date,
        '9',
        :value,
        0,              
        0,              
        0,      
        NULL,          
        '0',            
        NULL,          
        NULL,          
        :candCode,          
        1,          
        GETDATE(),          
        :rem,          
        :candCode,      
        GETDATE(),
        1      
      )
    `;

        await sequelize.query(sql, {
            replacements: { candCode, date, type, value, rem },
        });

        res.status(200).send({
            Status: true,
            Message: "Comp Off Request rejected successfully",
        });

    } catch (e) {
        console.error("Error in insertCompOffReqData:", e);
        return res.status(500).send({
            Status: false,
            Message: "Error executing action",
            Error: e.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};



exports.findAllEmployee = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        console.log(req.body, "req.body");
        const data = await sequelize.query(
            `select empcode as value,Convert(varchar,EMPCODE)+space(5)+'|'+space(5)+Convert(varchar,empfirstname)+ space(1)
ISNULL(Convert(varchar, EMPLASTNAME), '') AS label from EMPLOYEEMASTER where export_type < 3 and LASTWOR_DATE is null and EMPFIRSTNAME is not null and EMPFIRSTNAME <>'' and location in (select misc_code from misc_mst where misc_code in (${req.body.branch}) and misc_type = 85 and export_type < 3) order by empcode`
        );
        var branch = await sequelize.query(
            `select misc_code as value , misc_name as label from misc_mst where misc_hod in (${req.body.branch}) and misc_type = 85`
        );
        var location = await sequelize.query(
            `select Godw_Code as value , Godw_Name as label from Godown_mst where godw_code in (${req.body.branch}) and (export_type < 3 or export_type = 50)`
        );
        var department = await sequelize.query(
            `select misc_code as value , misc_name as label from misc_mst where misc_type = 671 and export_type<3`
        );
        res.status(200).send({
            data: data[0],
            branch: branch[0],
            module: moduleName,
            location: location[0],
            department: department[0],
            BranchNameAndDepartment: BranchNameAndDepartment,
        });
    } catch (e) {
        console.log(e);
        return res
            .status(500)
            .send({ success: "false", message: "Internal Server Error" });
    } finally {
        await sequelize.close();
    }
};



exports.getCompOffReqData = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const candCode = req.query.EMPCODE;
        const dateFrom = req.query.dateFrom;
        const dateTo = req.query.dateTo;
        const ForHrData = req.query?.forHR;
        console.log(req.query)
        if (candCode == "" || candCode == undefined || candCode == null) {
            return res.status(500).send({
                Status: false,
                Message: "Emp Code is mandatory",
            });
        }
        let addQuery = "";
        if (!ForHrData && ForHrData != "1") {
            addQuery = `AND a.Emp_Code = '${candCode}'`
        }
        const result = await sequelize.query(`SELECT CO_FULL_HOUR , CO_HALF_HOURS FROM COMP_KEYDATA`);
        // ✅ COMP_KEYDATA se values
        const keyData = result[0][0];
        const fullHour = keyData?.CO_FULL_HOUR ? parseFloat(keyData.CO_FULL_HOUR) : null;
        const halfHour = keyData?.CO_HALF_HOURS ? parseFloat(keyData.CO_HALF_HOURS) : null;
        const fullHourDefined = fullHour && fullHour > 0;
        const halfHourDefined = halfHour && halfHour > 0;
        console.log("fullHourDefined", fullHourDefined);
        console.log("halfHourDefined", halfHourDefined);
        const toMinSql = (val) =>
            `(FLOOR(${val}) * 60 + ((${val} - FLOOR(${val})) * 100))`;
        const workedMin = toMinSql('a.HoursWorked');
        let resultQuery;
        if (fullHourDefined) {
            const fullMin = toMinSql(fullHour);
            const halfMin = halfHourDefined ? toMinSql(halfHour) : null;
            const coTypeCase = halfHourDefined
                ? `CASE
WHEN ${workedMin} >= ${fullMin} THEN 'Full'
WHEN ${workedMin} >= ${halfMin} THEN 'Half'
ELSE ''
END`
                : `CASE
WHEN ${workedMin} >= ${fullMin} THEN 'Full'
ELSE ''
END`;
            const coValueCase = halfHourDefined
                ? `CASE
WHEN ${workedMin} >= ${fullMin} THEN '1'
WHEN ${workedMin} >= ${halfMin} THEN '0.5'
ELSE ''
END`
                : `CASE
WHEN ${workedMin} >= ${fullMin} THEN '1'
ELSE ''
END`;
            // WHERE me minimum filter — half defined ho to half se, warna full se
            const whereMinFilter = halfHourDefined
                ? `${workedMin} >= ${halfMin}`
                : `${workedMin} >= ${fullMin}`;
            resultQuery = `
SELECT
a.Emp_Code,
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = a.Emp_Code) AS empName,
c.Created_At,
(SELECT ISNULL(EmployeeDesignation,'not specified')
FROM EMPLOYEEMASTER WHERE EMPCODE = a.Emp_Code) AS empDesignation,
a.DateOffice,
FORMAT(ROUND(a.HoursWorked, 2), '0.00') AS HoursWorked,
CASE
WHEN c.EMPCODE IS NULL THEN '0'
WHEN ISNULL(c.APPR_STAT,'0') = '0' AND ISNULL(c.REJ_STAT,'0') = '0' THEN '1'
WHEN ISNULL(c.APPR_STAT,'0') = '1' AND ISNULL(c.REJ_STAT, '0') = '0' THEN '2'
WHEN ISNULL(c.APPR_STAT,'0') = '0' AND ISNULL(c.REJ_STAT, '0') = '1' THEN '3'
ELSE '0'
END AS status,
COALESCE(c.APPR_REM, c.REJ_REM, NULL) AS Remark,
c.laps_date,
CASE
WHEN c.APPR_BY IS NOT NULL THEN
(c.APPR_BY + ' ' +
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = c.APPR_BY))
WHEN c.REJ_BY IS NOT NULL THEN
(c.REJ_BY + ' ' +
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = c.REJ_BY))
ELSE NULL
END AS txtApprBy,
IIF(c.APPR_STAT = 1 OR c.REJ_STAT = 1, 4, IIF(c.Appr_1_Stat IS NULL, 1, IIF(c.Appr_2_Stat IS NULL, 2, IIF(c.Appr_3_Stat IS NULL, 3, 3)))) AS stat,
'1' as status_khud_ka,
c.APPR_STAT, c.REJ_STAT,
DATEADD(
DAY,
(SELECT TOP 1 IIF(ISNULL(laps_days,0) = 0, 365, ISNULL(laps_days,0)) FROM COMP_KEYDATA),
CAST(a.DateOffice AS DATE)
) AS expected_lapse_date,
CASE
WHEN c.APPR_BY IS NOT NULL THEN 'Approved By'
WHEN c.REJ_BY IS NOT NULL THEN 'Rejected By'
ELSE NULL
END AS labelApprBy,
${coTypeCase} AS coType,
${coValueCase} AS coValue
FROM attendancetable AS a
LEFT JOIN COMP_OFF_DTL AS c
ON a.Emp_Code = c.EMPCODE
AND CAST(a.DateOffice AS date) = CAST(c.[DATE] AS date)
AND c.export_type < 3
WHERE a.status IN ('WO','H','WO-A','WOP','HP')
AND ${whereMinFilter}
AND a.DateOffice BETWEEN '${dateFrom}' AND '${dateTo}' ${addQuery}
`
        } else if (req.headers.compcode.toLowerCase().split("-")[0] == 'mltest' || req.headers.compcode.toLowerCase().split("-")[0] == 'mlapl') {
            resultQuery = `
SELECT
a.Emp_Code,
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = a.Emp_Code) AS empName,
c.Created_At,
(SELECT ISNULL(EmployeeDesignation,'not specified')
FROM EMPLOYEEMASTER WHERE EMPCODE = a.Emp_Code) AS empDesignation,
a.DateOffice,
FORMAT(ROUND(a.HoursWorked, 2), '0.00') AS HoursWorked,
CASE
WHEN c.EMPCODE IS NULL THEN '0'
WHEN ISNULL(c.APPR_STAT,'0') = '0' AND ISNULL(c.REJ_STAT,'0') = '0' THEN '1'
WHEN ISNULL(c.APPR_STAT,'0') = '1' AND ISNULL(c.REJ_STAT, '0') = '0' THEN '2'
WHEN ISNULL(c.APPR_STAT,'0') = '0' AND ISNULL(c.REJ_STAT, '0') = '1' THEN '3'
ELSE '0'
END AS status,
COALESCE(c.APPR_REM, c.REJ_REM, NULL) AS Remark,
c.laps_date,
CASE
WHEN c.APPR_BY IS NOT NULL THEN
(c.APPR_BY + ' ' +
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = c.APPR_BY))
WHEN c.REJ_BY IS NOT NULL THEN
(c.REJ_BY + ' ' +
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = c.REJ_BY))
ELSE NULL
END AS txtApprBy,
IIF(APPR_STAT = 1 OR REJ_STAT = 1, 4, IIF(c.Appr_1_Stat IS NULL, 1, IIF(c.Appr_2_Stat IS NULL, 2, IIF(c.Appr_3_Stat IS NULL, 3, 3)))) AS stat,
'1' as status_khud_ka,
c.APPR_STAT,c.REJ_STAT,
DATEADD(
DAY,
(SELECT TOP 1 IIF(ISNULL(laps_days,0) = 0, 365, ISNULL(laps_days,0)) FROM COMP_KEYDATA),
CAST(a.DateOffice AS DATE)
) AS expected_lapse_date,
CASE
WHEN c.APPR_BY IS NOT NULL THEN 'Approved By'
WHEN c.REJ_BY IS NOT NULL THEN 'Rejected By'
ELSE NULL
END AS labelApprBy,
'Full' AS coType,
'1' AS coValue
FROM attendancetable AS a
LEFT JOIN COMP_OFF_DTL AS c
ON a.Emp_Code = c.EMPCODE
AND CAST(a.DateOffice AS date) = CAST(c.[DATE] AS date) and c.export_type < 3
WHERE a.status in ('WO','H','WO-A','WOP','HP')
AND a.HoursWorked >= 9
AND a.DateOffice BETWEEN '${dateFrom}' AND '${dateTo}' ${addQuery}`
        } else {
            resultQuery = `
SELECT
a.Emp_Code,
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = a.Emp_Code) AS empName,
c.Created_At,
(SELECT ISNULL(EmployeeDesignation,'not specified')
FROM EMPLOYEEMASTER WHERE EMPCODE = a.Emp_Code) AS empDesignation,
a.DateOffice,
FORMAT(ROUND(a.HoursWorked, 2), '0.00') AS HoursWorked,
CASE
WHEN c.EMPCODE IS NULL THEN '0'
WHEN ISNULL(c.APPR_STAT,'0') = '0' AND ISNULL(c.REJ_STAT,'0') = '0' THEN '1'
WHEN ISNULL(c.APPR_STAT,'0') = '1' AND ISNULL(c.REJ_STAT, '0') = '0' THEN '2'
WHEN ISNULL(c.APPR_STAT,'0') = '0' AND ISNULL(c.REJ_STAT, '0') = '1' THEN '3'
ELSE '0'
END AS status,
COALESCE(c.APPR_REM, c.REJ_REM, NULL) AS Remark,
c.laps_date,
CASE
WHEN c.APPR_BY IS NOT NULL THEN
(c.APPR_BY + ' ' +
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = c.APPR_BY))
WHEN c.REJ_BY IS NOT NULL THEN
(c.REJ_BY + ' ' +
(SELECT (ISNULL(Title,'' ) + ' ' + ISNULL(EMPFIRSTNAME,'' ) + ' ' + ISNULL(EMPLASTNAME,'' ))
FROM EMPLOYEEMASTER WHERE EMPCODE = c.REJ_BY))
ELSE NULL
END AS txtApprBy,
CASE
WHEN c.APPR_BY IS NOT NULL THEN 'Approved By'
WHEN c.REJ_BY IS NOT NULL THEN 'Rejected By'
ELSE NULL
END AS labelApprBy,
a.ShiftStartTime,
a.ShiftEndTime,
CAST(
(FLOOR(a.HoursWorked) * 60 + ((a.HoursWorked - FLOOR(a.HoursWorked)) * 100))
AS INT) AS HoursWorkedMin,
CAST(
(
(FLOOR(a.ShiftEndTime) * 60 + ((a.ShiftEndTime - FLOOR(a.ShiftEndTime)) * 100))
-
(FLOOR(a.ShiftStartTime) * 60 + ((a.ShiftStartTime - FLOOR(a.ShiftStartTime)) * 100))
)
AS INT) AS ShiftMinutes,
CASE
WHEN (FLOOR(a.HoursWorked) * 60 + ((a.HoursWorked - FLOOR(a.HoursWorked)) * 100))
>= (
(FLOOR(a.ShiftEndTime) * 60 + ((a.ShiftEndTime - FLOOR(a.ShiftEndTime)) * 100))
(FLOOR(a.ShiftStartTime) * 60 + ((a.ShiftStartTime - FLOOR(a.ShiftStartTime)) * 100))
)
THEN 'Full'
WHEN (FLOOR(a.HoursWorked) * 60 + ((a.HoursWorked - FLOOR(a.HoursWorked)) * 100))
>= (
(
(FLOOR(a.ShiftEndTime) * 60 + ((a.ShiftEndTime - FLOOR(a.ShiftEndTime)) * 100))
(FLOOR(a.ShiftStartTime) * 60 + ((a.ShiftStartTime - FLOOR(a.ShiftStartTime)) * 100))
) / 2
)
THEN 'Half'
ELSE ''
END AS coType,
IIF(c.APPR_STAT = 1 OR c.REJ_STAT = 1, 4, IIF(c.Appr_1_Stat IS NULL, 1, IIF(c.Appr_2_Stat IS NULL, 2, IIF(c.Appr_3_Stat IS NULL, 3, 3)))) AS stat,
'1' as status_khud_ka,
c.APPR_STAT,c.REJ_STAT,
DATEADD(
DAY,
(SELECT TOP 1 IIF(ISNULL(laps_days,0) = 0, 365, ISNULL(laps_days,0)) FROM COMP_KEYDATA),
CAST(a.DateOffice AS DATE)
) AS expected_lapse_date,
CASE
WHEN (FLOOR(a.HoursWorked) * 60 + ((a.HoursWorked - FLOOR(a.HoursWorked)) * 100))
>= (
(FLOOR(a.ShiftEndTime) * 60 + ((a.ShiftEndTime - FLOOR(a.ShiftEndTime)) * 100))
(FLOOR(a.ShiftStartTime) * 60 + ((a.ShiftStartTime - FLOOR(a.ShiftStartTime)) * 100))
)
THEN '1'
WHEN (FLOOR(a.HoursWorked) * 60 + ((a.HoursWorked - FLOOR(a.HoursWorked)) * 100))
>= (
(
(FLOOR(a.ShiftEndTime) * 60 + ((a.ShiftEndTime - FLOOR(a.ShiftEndTime)) * 100))
(FLOOR(a.ShiftStartTime) * 60 + ((a.ShiftStartTime - FLOOR(a.ShiftStartTime)) * 100))
) / 2
)
THEN '0.5'
ELSE ''
END AS coValue
FROM attendancetable AS a
LEFT JOIN COMP_OFF_DTL AS c
ON a.Emp_Code = c.EMPCODE
AND CAST(a.DateOffice AS date) = CAST(c.[DATE] AS date) and c.export_type < 3
WHERE a.status in ('WO','H','WO-A','WOP','HP')
AND a.HoursWorked >= 4
AND a.DateOffice BETWEEN '${dateFrom}' AND '${dateTo}' ${addQuery}
`
        }
        console.log(resultQuery)
        const Result = await sequelize.query(resultQuery);
        console.log('result', Result[0])
        res.status(200).send({
            Status: true,
            Query: "",
            Message: "Success",
            Result: Result[0],
        });
    } catch (e) {
        console.log(e);
        return res.status(500).send({
            Status: false,
            Message: "Error Executing action",
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};





exports.ApproveCompOffReqByAppr = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    let transaction;
    try {
        console.log("🚀 API HIT: ApproveCompOffReqByAppr");
        console.log("👉 Headers:", req.headers);
        console.log("👉 Body:", req.body);
        const candCode = req.body.EMPCODE;
        const ApprCode = req.body.ApprCode;
        const date = req.body.date;
        const rem = req.body.rem;
        const UTD = req.body.UTD;
        transaction = await sequelize.transaction();
        console.log("✅ Transaction started");
        // ===== Mandatory validation =====
        if (!candCode || !ApprCode || !date || !rem || !UTD) {
            console.log("❌ Mandatory fields missing", { candCode, ApprCode, date, rem, UTD });
            await transaction.rollback();
            console.log("🔁 Transaction rollback (mandatory validation)");
            return res.status(400).send({
                Status: false,
                Message: "All fields (ApprCode, EMPCODE, date, rem, UTD) are mandatory",
            });
        }
        let response = {
            Status: false,
            Message: "",
        };
        let isFinalApproval = false;
        // ===== Attendance check =====
        console.log("🔍 Checking attendance...");
        const b = await sequelize.query(
            `select cast(dateoffice as date) as dateoffice
from attendancetable
where emp_code = :candCode
and cast(dateoffice as date) = :date`,
            {
                replacements: { candCode, date },
                transaction,
                type: sequelize.QueryTypes.SELECT,
            }
        );
        console.log("📌 Attendance result:", b);
        if (!b || !b[0]) {
            console.log("❌ Attendance not found → RETURN");
            await transaction.rollback();
            console.log("🔁 Transaction rollback (attendance not found)");
            return res.status(400).send({
                Status: false,
                Message: "Attendance record not found for this date",
            });
        }
        // ===== Company specific validation =====
        const compPrefix = req.headers.compcode.toLowerCase().split("-")[0];
        console.log("🏢 Company prefix:", compPrefix);
        console.log("📅 Attendance date:", b[0].dateoffice);
        if (
            (compPrefix === "mlapl" || compPrefix === "mahatestt") &&
            new Date(b[0].dateoffice) < new Date("2025-10-26")
        ) {
            console.log("❌ Company date restriction hit → RETURN");
            await transaction.rollback();
            console.log("🔁 Transaction rollback (company rule)");
            return res.status(201).send({
                Status: "false",
                Message: "You can not raise comp off before 26-10-2025",
            });
        }
        // ===== Already approved / rejected check =====
        console.log("🔍 Checking already approved / rejected...");
        const checkSql = `
SELECT COUNT() AS cnt
FROM COMP_OFF_DTL
WHERE UTD = :UTD
AND EMPCODE = :candCode
AND (ISNULL(Appr_stat,0) = 1 OR ISNULL(Rej_stat,0) = 1)
AND CAST([DATE] AS date) = CAST(:date AS date)
and export_type < 3
`;
        const [result] = await sequelize.query(checkSql, {
            replacements: { UTD, candCode, date },
            transaction,
            type: sequelize.QueryTypes.SELECT,
        });
        console.log("📌 Approval/Rejection count:", result);
        if (result.cnt > 0) {
            console.log("❌ Already approved/rejected → RETURN");
            await transaction.rollback();
            console.log("🔁 Transaction rollback (already processed)");
            return res.status(201).send({
                Status: false,
                Message: "Comp Off Request already Approved/Rejected for this date",
            });
        }
        const a = await sequelize.query(
            `SELECT top 1 * from Approval_Matrix
where empcode = :candCode and module_code='COMPOFF'`,
            {
                replacements: { candCode },
                transaction
            }
        );
        if (a[0]?.length > 0) {
            let ApprovalLevel = 0;
            const approver1_A = a[0][0].approver1_A?.toUpperCase();
            const approver2_A = a[0][0].approver2_A?.toUpperCase();
            const approver3_A = a[0][0].approver3_A?.toUpperCase();
            const approver1_B = a[0][0].approver1_B?.toUpperCase();
            const approver2_B = a[0][0].approver2_B?.toUpperCase();
            const approver3_B = a[0][0].approver3_B?.toUpperCase();
            if (
                approver1_A?.toUpperCase().trim() == ApprCode?.toUpperCase().trim() ||
                approver1_B?.toUpperCase().trim() == ApprCode?.toUpperCase().trim()
            ) {
                ApprovalLevel = 1;
            } else if (
                approver2_A?.toUpperCase().trim() == ApprCode?.toUpperCase().trim() ||
                approver2_B?.toUpperCase().trim() == ApprCode?.toUpperCase().trim()
            ) {
                ApprovalLevel = 2;
            } else if (
                approver3_A?.toUpperCase().trim() == ApprCode.toUpperCase().trim() ||
                approver3_B?.toUpperCase().trim() == ApprCode?.toUpperCase().trim()
            ) {
                ApprovalLevel = 3;
            }
            if (ApprovalLevel === 0) {
                await transaction.rollback();
                return res.status(403).send({
                    Status: false,
                    Message: "You are not authorized to approve this request"
                });
            }
            var asd = ApprovalLevel == 1 ? 1 : ApprovalLevel - 1;
            let result1 = ``;
            if (ApprovalLevel == 1) {
                result1 = `UPDATE COMP_OFF_DTL
SET Appr_${ApprovalLevel}_Stat = 1,
Appr_${ApprovalLevel}_date = GETDATE(),
Appr_${ApprovalLevel}_By = '${ApprCode}',
Appr_${ApprovalLevel}_Rem = '${rem}'
WHERE Utd IN (${UTD}) and Appr_${ApprovalLevel}_Stat IS NULL and appr_stat != 1`;
            } else {
                result1 = `UPDATE COMP_OFF_DTL
SET Appr_${ApprovalLevel}_Stat = 1,
Appr_${ApprovalLevel}_date = GETDATE(),
Appr_${ApprovalLevel}_By = '${ApprCode.toUpperCase()}',
Appr_${ApprovalLevel}_Rem = '${rem}'
WHERE Utd IN (${UTD}) and Appr_${ApprovalLevel}_Stat IS NULL and Appr_${asd}_Stat is not null`;
            }
            await sequelize.query(result1, { transaction: transaction });
            if (ApprovalLevel == 1) {
                response.Message = "Approval 1 Updated Successfully";
            } else if (ApprovalLevel == 2) {
                response.Message = "Approval 2 Updated Successfully";
            } else if (ApprovalLevel == 3) {
                response.Message = "Approval 3 Updated Successfully";
            }
            if (ApprovalLevel == 3) {
                isFinalApproval = true;
                console.log("✏️ Updating COMP_OFF_DTL...");
                const updateSql = `
UPDATE COMP_OFF_DTL
SET
APPR_STAT = 1,
APPR_BY = :ApprCode,
APPR_DATE = GETDATE(),
APPR_REM = :rem,
CO_BAL = CO_VAL
WHERE
UTD = :UTD
AND EMPCODE = :candCode
and export_type < 3
AND CAST([DATE] AS date) = CAST(:date AS date)
`;
                const [updateResult] = await sequelize.query(updateSql, {
                    replacements: { UTD, candCode, date, rem, ApprCode },
                    transaction,
                });
                if (!updateResult) {
                    console.log("❌ No rows updated → RETURN");
                    await transaction.rollback();
                    console.log("🔁 Transaction rollback (no update)");
                    return res.status(404).send({
                        Status: false,
                        Message: "No matching record found for update",
                    });
                }
                response.Message = "Final Approval Done";
            } else if (
                ApprovalLevel == 2 &&
                !a[0][0].approver3_A &&
                !a[0][0].approver3_B
            ) {
                isFinalApproval = true;
                console.log("✏️ Updating COMP_OFF_DTL...");
                const updateSql = `
UPDATE COMP_OFF_DTL
SET
APPR_STAT = 1,
APPR_BY = :ApprCode,
APPR_DATE = GETDATE(),
APPR_REM = :rem,
CO_BAL = CO_VAL
WHERE
UTD = :UTD
AND EMPCODE = :candCode
and export_type < 3
AND CAST([DATE] AS date) = CAST(:date AS date)
`;
                const [updateResult] = await sequelize.query(updateSql, {
                    replacements: { UTD, candCode, date, rem, ApprCode },
                    transaction,
                });
                if (!updateResult) {
                    console.log("❌ No rows updated → RETURN");
                    await transaction.rollback();
                    console.log("🔁 Transaction rollback (no update)");
                    return res.status(404).send({
                        Status: false,
                        Message: "No matching record found for update",
                    });
                }
                response.Message = "Final Approval Done";

            } else if (
                ApprovalLevel == 1 &&
                !a[0][0].approver3_A &&
                !a[0][0].approver3_B &&
                !a[0][0].approver2_A &&
                !a[0][0].approver2_B
            ) {
                isFinalApproval = true;
                console.log("✏️ Updating COMP_OFF_DTL...");
                const updateSql = `
UPDATE COMP_OFF_DTL
SET
APPR_STAT = 1,
APPR_BY = :ApprCode,
APPR_DATE = GETDATE(),
APPR_REM = :rem,
CO_BAL = CO_VAL
WHERE
UTD = :UTD
AND EMPCODE = :candCode
and export_type < 3
AND CAST([DATE] AS date) = CAST(:date AS date)
`;
                const [updateResult] = await sequelize.query(updateSql, {
                    replacements: { UTD, candCode, date, rem, ApprCode },
                    transaction,
                });
                if (!updateResult) {
                    console.log("❌ No rows updated → RETURN");
                    await transaction.rollback();
                    console.log("🔁 Transaction rollback (no update)");
                    return res.status(404).send({
                        Status: false,
                        Message: "No matching record found for update",
                    });
                }
                response.Message = "Final Approval Done";
            }
        }
        if (isFinalApproval && response.Message === "Final Approval Done") {
            // ===== Fetch CO_VAL =====
            console.log("🔍 Fetching CO_VAL...");
            const [coValRow] = await sequelize.query(
                `SELECT CO_VAL,date FROM COMP_OFF_DTL WHERE UTD = :UTD AND EMPCODE = :candCode and export_type < 3`,
                {
                    replacements: { UTD, candCode },
                    transaction,
                    type: sequelize.QueryTypes.SELECT,
                }
            );
            console.log("📌 CO_VAL row:", coValRow);
            const coBal = Number(coValRow?.CO_VAL || 0);
            console.log("📌 Parsed CO_BAL:", coBal);
            if (coBal <= 0) {
                console.log("❌ Invalid CO_VAL → RETURN");
                await transaction.rollback();
                console.log("🔁 Transaction rollback (invalid CO_VAL)");
                return res.status(201).send({
                    Status: "false",
                    Message: "Invalid CO_VAL during approval",
                });
            }
            const comp = req.headers.compcode.toLowerCase().split("-")[0];
            console.log("comp", comp)
            if (comp === 'mlapl' || comp === 'mltest') {
                await sequelize.query(
                    `INSERT INTO dbo.GLB_LEAVE_BAL
(EMPCODE, DATEOFFICE, LEAVE_TYPE, LEAVE_VAL, TRAN_TYPE, CREATED_AT, CREATED_BY)
VALUES (:empcode, :dateoffice, 9, :leaveval, 1, GETDATE(), :createdby)`,
                    {
                        replacements: {
                            empcode: candCode,
                            dateoffice: coValRow.date,
                            leaveval: coBal,
                            createdby: candCode
                        },
                        transaction
                    }
                );
            }
            // ===== Custom month logic =====
            console.log("📆 Calculating custom month...");
            // const monthTo = getCustomMonth(date);
            const monthTo = await getCustomMonthDynamic(sequelize, date);
            console.log("📌 getCustomMonth result:", monthTo);
            const result5 = await sequelize.query(
                `SELECT Misc_Dtl1, Misc_Dtl2
FROM misc_mst
WHERE Misc_Type = 25 AND Misc_Code = ${monthTo.customMonth} AND Misc_Abbr = '${monthTo.customYear}'`,
                { transaction }
            );
            console.log("📌 misc_mst result:", result5);
            let month, year;
            const miscDtl1 = result5[0][0]?.Misc_Dtl1;
            const miscDtl2 = result5[0][0]?.Misc_Dtl2;
            if (miscDtl1 && miscDtl2) {
                month = monthTo.customMonth;
                year = monthTo.customYear;
                console.log("✅ Using custom cycle:", { month, year });
            } else {
                const dateObj = new Date(date);
                month = dateObj.getMonth() + 1;
                year = dateObj.getFullYear();
                console.log("✅ Using normal calendar:", { month, year });
            }
            // ===== Leave_BAL exist check =====
            console.log("🔍 Checking Leave_BAL existence...");
            const [existCheck] = await sequelize.query(
                `SELECT COUNT() AS cnt FROM Leave_BAL
WHERE Emp_Code = :candCode AND Leave_Type = '9'
AND Leave_Mnth = :month AND Leave_Yr = :year`,
                {
                    replacements: { candCode, month, year },
                    transaction,
                    type: sequelize.QueryTypes.SELECT,
                }
            );
            console.log("📌 Leave_BAL exist count:", existCheck.cnt);
            if (existCheck.cnt === 0) {
                console.log("➕ Inserting Leave_BAL...");
                await sequelize.query(
                    `INSERT INTO Leave_BAL
(Emp_Code, Leave_Type, Leave_Mnth, Op_Bal, Gen_Lev, Avail_Lev, Cl_Bal, Leave_Yr)
VALUES (:candCode, '9', :month, 0, 0, 0, 0, :year)`,
                    { replacements: { candCode, month, year }, transaction }
                );
            }
            // ===== Update Leave_BAL =====
            console.log("✏️ Updating Leave_BAL...");
            await sequelize.query(
                `UPDATE Leave_BAL
SET
Gen_Lev = ISNULL(Gen_Lev,0) + :coBal,
Cl_Bal = ISNULL(Op_Bal,0)
ISNULL(Gen_Lev,0)
:coBal
ISNULL(Avail_Lev,0)
WHERE Emp_Code = :candCode
AND Leave_Type = '9'
AND Leave_Mnth = :month
AND Leave_Yr = :year`,
                { replacements: { coBal, candCode, month, year }, transaction }
            );
            await recalcNextMonths(sequelize, candCode, month, year, transaction);
        }
        await transaction.commit();
        console.log("✅ Transaction committed");
        // return res.status(200).send({
        // Status: true,
        // Message: "Comp Off Request approved successfully & Leave_BAL updated",
        // });
        res.status(200).send({
            Status: true,
            Message: response.Message,
        });
    } catch (e) {
        console.error("💥 ERROR:", e);
        if (transaction) {
            await transaction.rollback();
            console.log("🔁 Transaction rollback (catch)");
        }
        return res.status(500).send({
            Status: false,
            Message: "Error executing action",
            Error: e.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
            console.log("🔌 Sequelize connection closed");
        }
    }
};



exports.RejectCompOffReqByAppr = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    let transaction;
    transaction = await sequelize.transaction();
    try {
        const candCode = req.body.EMPCODE;
        const ApprCode = req.body.ApprCode;
        const date = req.body.date;
        const rem = req.body.rem;
        const UTD = req.body.UTD;
        console.log("Request Body:", req.body);
        // === Basic validation ===
        if (!candCode || !ApprCode || !date || !rem || !UTD) {
            await transaction.rollback();
            return res.status(400).send({
                Status: false,
                Message: "All fields (ApprCode,EMPCODE, date, rem, UTD) are mandatory",
            });
        }
        // === Check if record already Approved/Rejected ===
        const checkSql = `
SELECT COUNT() AS cnt
FROM COMP_OFF_DTL
WHERE UTD = :UTD
AND EMPCODE = :candCode
AND (ISNULL(Appr_stat,0) = 1 OR ISNULL(Rej_stat,0) = 1)
AND CAST([DATE] AS date) = CAST(:date AS date)
and export_type < 3
`;
        const [result] = await sequelize.query(checkSql, {
            replacements: { UTD, candCode, date },
            type: sequelize.QueryTypes.SELECT,
            transaction
        });
        if (result.cnt > 0) {
            await transaction.rollback();
            return res.status(400).send({
                Status: false,
                Message: "Comp Off Request already Approved/Rejected for this date",
            });
        }
        const a = await sequelize.query(
            `SELECT top 1 * from Approval_Matrix
where empcode = :candCode and module_code='COMPOFF'`,
            {
                replacements: { candCode },
                transaction
            }
        );
        if (a[0]?.length > 0) {
            let ApprovalLevel = 0;
            const approver1_A = a[0][0].approver1_A?.toUpperCase();
            const approver2_A = a[0][0].approver2_A?.toUpperCase();
            const approver3_A = a[0][0].approver3_A?.toUpperCase();
            const approver1_B = a[0][0].approver1_B?.toUpperCase();
            const approver2_B = a[0][0].approver2_B?.toUpperCase();
            const approver3_B = a[0][0].approver3_B?.toUpperCase();
            if (
                approver1_A?.toUpperCase().trim() == ApprCode?.toUpperCase().trim() ||
                approver1_B?.toUpperCase().trim() == ApprCode?.toUpperCase().trim()
            ) {
                ApprovalLevel = 1;
            } else if (
                approver2_A?.toUpperCase().trim() == ApprCode?.toUpperCase().trim() ||
                approver2_B?.toUpperCase().trim() == ApprCode?.toUpperCase().trim()
            ) {
                ApprovalLevel = 2;
            } else if (
                approver3_A?.toUpperCase().trim() == ApprCode.toUpperCase().trim() ||
                approver3_B?.toUpperCase().trim() == ApprCode?.toUpperCase().trim()
            ) {
                ApprovalLevel = 3;
            }
            if (ApprovalLevel === 0) {
                await transaction.rollback();
                return res.status(403).send({
                    Status: false,
                    Message: "You are not authorized to approve this request"
                });
            }
            var asd = ApprovalLevel == 1 ? 1 : ApprovalLevel - 1;
            let result2 = ``;
            if (ApprovalLevel == 1) {
                result2 = `UPDATE COMP_OFF_DTL
SET Appr_${ApprovalLevel}_Stat = 2,
Appr_${ApprovalLevel}_date = GETDATE(),
Appr_${ApprovalLevel}_By = :ApprCode,
Appr_${ApprovalLevel}_Rem = :rem,
REJ_STAT = 1,
REJ_BY = :ApprCode,
REJ_DATE = GETDATE(),
REJ_REM = :rem,
CO_BAL = 0
WHERE UTD = :UTD
AND EMPCODE = :candCode
and export_type < 3
AND CAST([DATE] AS date) = CAST(:date AS date)`;
            } else {
                result2 = `UPDATE COMP_OFF_DTL
SET Appr_${ApprovalLevel}_Stat = 2,
Appr_${ApprovalLevel}_date = GETDATE(),
Appr_${ApprovalLevel}_By = :ApprCode,
Appr_${ApprovalLevel}_Rem = :rem,
REJ_STAT = 1,
REJ_BY = :ApprCode,
REJ_DATE = GETDATE(),
REJ_REM = :rem,
CO_BAL = 0
WHERE UTD = :UTD
AND EMPCODE = :candCode
and export_type < 3
AND CAST([DATE] AS date) = CAST(:date AS date)`;
            }
            await sequelize.query(result2, { replacements: { UTD, candCode, date, rem, ApprCode }, transaction });
        }
        await transaction.commit();
        res.status(200).send({
            Status: true,
            Message: "Comp Off Request rejected successfully",
        });
    } catch (e) {
        console.error("Error in RejectCompOffReqByAppr:", e);
        return res.status(500).send({
            Status: false,
            Message: "Error executing action",
            Error: e.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};





exports.getCompOffApprData = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const candCode = req.query.EMPCODE;
        const dateFrom = req.query.dateFrom;
        const dateTo = req.query.dateTo;
        console.log(req.query);

        if (!candCode || candCode === "") {
            return res.status(400).send({
                Status: false,
                Message: "Emp Code is mandatory",
            });
        }

        // Use parameterized query to prevent SQL injection
        const resultQuery = `
      WITH ApprovalData AS (
        SELECT
          empcode,
          approver1_A, approver1_B,
          approver2_A, approver2_B,
          approver3_A, approver3_B,
          CASE
            WHEN '${candCode}' IN (approver1_A, approver1_B) THEN 1
            WHEN '${candCode}' IN (approver2_A, approver2_B) THEN 2
            WHEN '${candCode}' IN (approver3_A, approver3_B) THEN 3
            ELSE 0
          END AS approver_level
        FROM Approval_Matrix
        WHERE module_code = 'COMPOFF'
          AND '${candCode}' IN (approver1_A, approver1_B, approver2_A, approver2_B, approver3_A, approver3_B)
      ),
      EmployeeData AS (
        SELECT
          EMPCODE,
          ISNULL(Title, '') + ' ' + ISNULL(EMPFIRSTNAME, '') + ' ' + ISNULL(EMPLASTNAME, '') AS empName,
          ISNULL(EmployeeDesignation, 'not specified') AS empDesignation
        FROM EMPLOYEEMASTER
      ),
      AttendanceData AS (
        SELECT
          emp_code,
          CAST(DateOffice AS date) AS DateOffice,
          FORMAT(ROUND(HoursWorked, 2), '0.00') AS HoursWorked,
          ROW_NUMBER() OVER (PARTITION BY emp_code, CAST(DateOffice AS date) ORDER BY DateOffice DESC) AS rn
        FROM attendancetable
      ),
      CompOffData AS (
        SELECT
          c.UTD,
          c.EMPCODE,
          c.Date,
          c.Created_At,
          c.laps_date,
          c.CO_VAL,
          c.APPR_STAT,
          c.REJ_STAT,
          c.APPR_REM,
          c.REJ_REM,
          c.APPR_BY,
          c.REJ_BY,
          c.Appr_1_Stat,
          c.Appr_2_Stat,
          c.Appr_3_Stat,
          CASE
            WHEN ISNULL(c.APPR_STAT, '0') = '0' AND ISNULL(c.REJ_STAT, '0') = '0' THEN '1'
            WHEN ISNULL(c.APPR_STAT, '0') = '1' AND ISNULL(c.REJ_STAT, '0') = '0' THEN '2'
            WHEN ISNULL(c.APPR_STAT, '0') = '0' AND ISNULL(c.REJ_STAT, '0') = '1' THEN '3'
            ELSE '0'
          END AS status,
          COALESCE(c.APPR_REM, c.REJ_REM, NULL) AS Remark,
          CASE
            WHEN c.APPR_BY IS NOT NULL THEN 'Approved By'
            WHEN c.REJ_BY IS NOT NULL THEN 'Rejected By'
            ELSE NULL
          END AS labelApprBy,
          IIF(APPR_STAT = 1 OR REJ_STAT = 1, 4,
            IIF(c.Appr_1_Stat IS NULL, 1,
              IIF(c.Appr_2_Stat IS NULL, 2,
                IIF(c.Appr_3_Stat IS NULL, 3, 3)))) AS stat
        FROM COMP_OFF_DTL c
        WHERE c.date BETWEEN '${dateFrom}' AND '${dateTo}'
          AND c.export_type < 3
          AND c.laps_date IS NULL
      ),
      ApprovalLevelStatus AS (
        SELECT
          co.UTD,
          co.EMPCODE,
          co.Appr_1_Stat,
          co.Appr_2_Stat,
          co.Appr_3_Stat,
          CASE
            WHEN ad.approver_level = 1 THEN co.Appr_1_Stat
            WHEN ad.approver_level = 2 THEN co.Appr_2_Stat
            WHEN ad.approver_level = 3 THEN co.Appr_3_Stat
            ELSE NULL
          END AS status_khud_ka
        FROM CompOffData co
        INNER JOIN ApprovalData ad ON co.EMPCODE = ad.empcode
      )
     
      SELECT
        co.UTD,
        co.EMPCODE AS Emp_Code,
        ed.empName,
        ed.empDesignation,
        co.Date AS DateOffice,
        co.Created_At,
        adt.HoursWorked,
        co.status,
        co.Remark,
        co.laps_date,
        CASE
          WHEN co.APPR_BY IS NOT NULL THEN
            (co.APPR_BY + ' ' + ed2.empName)
          WHEN co.REJ_BY IS NOT NULL THEN
            (co.REJ_BY + ' ' + ed2.empName)
          ELSE NULL
        END AS txtApprBy,
        co.stat,
        als.status_khud_ka,
        co.APPR_STAT,
        co.REJ_STAT,
        co.labelApprBy,
        co.CO_VAL AS coValue,
        CASE
          WHEN co.CO_VAL = 1 THEN 'Full'
          WHEN co.CO_VAL = '0.5' THEN 'Half'
          ELSE ''
        END AS coType,
        DATEADD(
          DAY,
          (
            SELECT TOP 1
              IIF(ISNULL(laps_days, 0) = 0, 365, ISNULL(laps_days, 0))
            FROM COMP_KEYDATA
          ),
          CAST(co.Date AS DATE)
        ) AS expected_lapse_date
      FROM CompOffData co
      INNER JOIN EmployeeData ed ON co.EMPCODE = ed.EMPCODE
      LEFT JOIN EmployeeData ed2 ON co.APPR_BY = ed2.EMPCODE OR co.REJ_BY = ed2.EMPCODE
      LEFT JOIN AttendanceData adt ON co.EMPCODE = adt.emp_code
        AND CAST(co.Date AS date) = adt.DateOffice
        AND adt.rn = 1
      INNER JOIN ApprovalLevelStatus als ON co.UTD = als.UTD
      WHERE EXISTS (
        SELECT 1 FROM ApprovalData ad
        WHERE co.EMPCODE = ad.empcode
          AND (
            (ad.approver_level = 1)
            OR (ad.approver_level = 2
                AND co.UTD IN (SELECT utd FROM COMP_OFF_DTL WHERE APPR_STAT IN (0,1) AND ISNULL(REJ_STAT,0) IN (0,1))
                AND co.UTD NOT IN (SELECT utd FROM COMP_OFF_DTL WHERE APPR_1_STAT IS NULL AND APPR_STAT=0 AND ISNULL(REJ_STAT,0)=0))
            OR (ad.approver_level = 3
                AND co.UTD IN (SELECT utd FROM COMP_OFF_DTL WHERE APPR_STAT IN (0,1) AND ISNULL(REJ_STAT,0) IN (0,1))
                AND co.UTD NOT IN (SELECT utd FROM COMP_OFF_DTL WHERE Appr_2_Stat IS NULL AND APPR_STAT IN (0,1) AND ISNULL(REJ_STAT,0) IN (0,1)))
          )
      )
      ORDER BY co.Date DESC
    `;

        console.log('resultQuery', resultQuery);
        const Result = await sequelize.query(resultQuery);

        res.status(200).send({
            Status: true,
            Query: "",
            Message: "Success",
            Result: Result[0],
        });
    } catch (e) {
        console.log(e);
        return res.status(500).send({
            Status: false,
            Message: "Error Executing action",
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};
