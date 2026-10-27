const { dbname } = require("../utils/dbconfig");
const ExcelJS = require("exceljs");
const { DataTypes } = require("sequelize");
const { _Emp_SlryRun } = require("../models/EmpSalryRun");



async function saveEmpAtnrunTemp(
    month,
    empcode,
    sequelize,
    compcode,
    createdByOverride = null
) {
    try {

        if (month == 5) {
            return {
                success: true,
                message: "Month 5 skipped"
            };
        }

        if (!month || !empcode) {
            return {
                success: false,
                message: "month and empcode are required"
            };
        }

        const intMonth = parseInt(month, 10);

        // ==========================================
        // CHECK DUPLICATE
        // ==========================================

        const [exists] = await sequelize.query(
            `
      SELECT TOP 1 Emp_Code
      FROM Emp_Atnrun_Temp
      WHERE Emp_Code = :empcode
        AND Rerun = :month
        AND Type = 'AUTO'
      `,
            {
                replacements: {
                    empcode,
                    month: intMonth
                }
            }
        );

        if (exists.length > 0) {
            return {
                success: true,
                message: "Already exists"
            };
        }

        // ==========================================
        // INSERT
        // ==========================================

        await sequelize.query(
            `
      INSERT INTO Emp_Atnrun_Temp
      (
        Emp_Code,
        Rerun,
        Type,
        Seq_No,
        Loc_Code,
        Created_by
      )
      VALUES
      (
        :empcode,
        :month,
        'AUTO',
        1,
        1,
        :createdBy
      )
      `,
            {
                replacements: {
                    empcode,
                    month: intMonth,
                    createdBy: createdByOverride || empcode
                }
            }
        );

        return {
            success: true,
            message: "Data saved successfully"
        };

    } catch (err) {

        console.log(
            "Error in saveEmpAtnrunTemp :",
            err
        );

        return {
            success: false,
            message: err.message
        };

    }
}

exports.updateProcessCompletion = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode);
        const {
            locations,
            Month,
            Year,
            Process_Type,
            Is_Completed,
            Lock_Date,
            Remarks,
            EMPCODE
        } = req.body;

        if (!locations?.length || !Month || !Year || !Process_Type) {
            return res.status(400).send({
                success: false,
                message: "Missing required fields"
            });
        }

        const completionDate = new Date().toISOString();

        const transaction = await sequelize.transaction();

        try {
            // Update or insert completion records
            for (const locId of locations) {
                const updateQuery = `
                    MERGE Location_Process_Completion_Log AS target
                    USING (SELECT ${locId} AS Location_Code, ${Month} AS Month, ${Year} AS Year, '${Process_Type}' AS Process_Type) AS source
                    ON target.Location_Code = source.Location_Code
                        AND target.Month = source.Month
                        AND target.Year = source.Year
                        AND target.Process_Type = source.Process_Type
                    WHEN MATCHED THEN
                        UPDATE SET
                            Is_Completed = ${Is_Completed ? 1 : 0},
                            Completion_Date = ${Is_Completed ? `'${completionDate}'` : 'NULL'},
                            Lock_Date = ${Lock_Date ? `'${Lock_Date}'` : 'NULL'},
                            Completed_By = '${EMPCODE}',
                            Remarks = '${Remarks || ''}',
                            Updated_At = GETDATE()
                    WHEN NOT MATCHED THEN
                        INSERT (
                            Location_Code, Month, Year, Process_Type,
                            Is_Completed, Completion_Date, Lock_Date,
                            Completed_By, Remarks
                        ) VALUES (
                            ${locId}, ${Month}, ${Year}, '${Process_Type}',
                            ${Is_Completed ? 1 : 0}, ${Is_Completed ? `'${completionDate}'` : 'NULL'},
                            ${Lock_Date ? `'${Lock_Date}'` : 'NULL'},
                            '${EMPCODE}', '${Remarks || ''}'
                        );
                `;
                await sequelize.query(updateQuery, { transaction });
            }

            await transaction.commit();

            res.status(200).send({
                success: true,
                message: `Process completion status updated for ${locations.length} location(s)`
            });

        } catch (error) {
            await transaction.rollback();
            throw error;
        }

    } catch (error) {
        console.error("Error updating process completion:", error);
        res.status(500).send({
            success: false,
            message: error.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

exports.getLocationsWithProcessStatus = async function (req, res) {
    let sequelize;

    try {
        sequelize = await dbname(req, req.headers.compcode);

        const { Month, Year, EMPCODE } = req.body;

        if (!Month || !Year || !EMPCODE) {
            return res.status(400).send({
                success: false,
                message: "Month, Year and EMPCODE are required",
            });
        }

        // 1. Get user's allowed locations
        const [userResult] = await sequelize.query(
            `SELECT Multi_loc
       FROM user_tbl
       WHERE EMPCODE = :EMPCODE
         AND Export_Type = 1`,
            {
                replacements: { EMPCODE },
            }
        );

        if (!userResult?.length) {
            return res.status(400).send({
                success: false,
                message: `User not found for EMPCODE: ${EMPCODE}`,
            });
        }

        const locationIds = [
            ...new Set(
                userResult.flatMap((row) =>
                    (row.Multi_loc || "")
                        .split(",")
                        .map((id) => Number(id.trim()))
                        .filter((id) => Number.isInteger(id) && id > 0)
                )
            ),
        ];

        if (!locationIds.length) {
            return res.status(400).send({
                success: false,
                message: "No locations found for this user",
            });
        }

        // Safe numeric IDs for IN clause
        const locationList = locationIds.join(",");

        // 2. Get locations and attendance lock date from Misc_Mst
        const locationQuery = `
      SELECT
        misc_code AS id,
        Misc_Name AS name,
        CONVERT(VARCHAR(10), Join_Date, 23) AS joinDate
      FROM misc_mst
      WHERE misc_type = 85
        AND misc_code IN (${locationList})
        AND ISNULL(Export_Type, 0) < 3
      ORDER BY Misc_Name
    `;

        const [locations] = await sequelize.query(locationQuery);

        // 3. Get process completion details
        const statusQuery = `
      SELECT
        Location_Code,
        Process_Type,
        Is_Completed,
        Lock_Date,
        Completion_Date,
        Completed_By
      FROM Location_Process_Completion_Log
      WHERE [Month] = :Month
        AND [Year] = :Year
        AND Location_Code IN (${locationList})
    `;

        const [trackingData] = await sequelize.query(statusQuery, {
            replacements: { Month, Year },
        });

        // 4. Get latest salary lock date for each location
        const salaryLockQuery = `
      SELECT
        Loc_code AS Location_Code,
        CONVERT(VARCHAR(10), MAX(Lock_Date), 23) AS Salary_Lock_Date
      FROM SALARYFILE
      WHERE Loc_code IN (${locationList})
      GROUP BY Loc_code
    `;

        const [salaryLockData] = await sequelize.query(salaryLockQuery);

        // 5. Check remaining records in Emp_Atnrun and Emp_Slryrun for Month
        const atnRunQuery = `
          SELECT Loc_Code AS Location_Code, COUNT(*) AS pendingCount
          FROM Emp_Atnrun
          WHERE Rerun = :Month AND Loc_Code IN (${locationList})
          GROUP BY Loc_Code
        `;
        const [atnRunData] = await sequelize.query(atnRunQuery, {
            replacements: { Month },
        });

        const slryRunQuery = `
          SELECT Loc_Code AS Location_Code, COUNT(*) AS pendingCount
          FROM Emp_Slryrun
          WHERE Rerun = :Month AND Loc_Code IN (${locationList})
          GROUP BY Loc_Code
        `;
        const [slryRunData] = await sequelize.query(slryRunQuery, {
            replacements: { Month },
        });

        const atnPendingMap = {};
        atnRunData.forEach((item) => {
            atnPendingMap[Number(item.Location_Code)] = Number(item.pendingCount) || 0;
        });

        const slryPendingMap = {};
        slryRunData.forEach((item) => {
            slryPendingMap[Number(item.Location_Code)] = Number(item.pendingCount) || 0;
        });

        const statusMap = {};

        trackingData.forEach((item) => {
            const locId = Number(item.Location_Code);

            if (!statusMap[locId]) {
                statusMap[locId] = {};
            }

            statusMap[locId][item.Process_Type] = {
                isCompleted:
                    item.Is_Completed === true ||
                    item.Is_Completed === 1 ||
                    item.Is_Completed === "1",

                lockDate: item.Lock_Date,
                completionDate: item.Completion_Date,
                completedBy: item.Completed_By,
            };
        });

        const salaryDateMap = {};

        salaryLockData.forEach((item) => {
            salaryDateMap[Number(item.Location_Code)] =
                item.Salary_Lock_Date;
        });

        // 6. Combine all details
        const result = locations.map((loc) => {
            const locId = Number(loc.id);
            const tracked = statusMap[locId] || {};

            const attendanceCalc = tracked.ATTENDANCE_CALC || {
                isCompleted: false,
            };

            const attendanceLock = tracked.ATTENDANCE_LOCK || {
                isCompleted: false,
            };

            const salaryRun = tracked.SALARY_RUN || {
                isCompleted: false,
            };

            const salaryLock = tracked.SALARY_LOCK || {
                isCompleted: false,
            };

            const atnPending = atnPendingMap[locId] || 0;
            const slryPending = slryPendingMap[locId] || 0;
            const isAtnCalcDone = attendanceCalc.isCompleted === true || Boolean(attendanceCalc.completionDate);
            const isSlryRunDone = salaryRun.isCompleted === true || Boolean(salaryRun.completionDate);

            return {
                id: locId,
                name: loc.name,
                joinDate: loc.joinDate,
                atnPendingCount: atnPending,
                slryPendingCount: slryPending,
                hasAtnData: atnPending > 0,
                hasSlryData: slryPending > 0,
                canShowAttendanceReport: isAtnCalcDone && atnPending === 0,
                canShowSalaryReport: isSlryRunDone && slryPending === 0,

                processes: {
                    attendanceCalc: {
                        ...attendanceCalc,
                        pendingCount: atnPending,
                        hasRerunData: atnPending > 0,
                        canShowReport: isAtnCalcDone && atnPending === 0,
                    },

                    // Attendance lock date comes from Misc_Mst.Join_Date
                    attendanceLock: {
                        ...attendanceLock,
                        lockDate: loc.joinDate,
                    },

                    salaryRun: {
                        ...salaryRun,
                        pendingCount: slryPending,
                        hasRerunData: slryPending > 0,
                        canShowReport: isSlryRunDone && slryPending === 0,
                    },

                    // Salary lock date comes from SALARYFILE
                    salaryLock: {
                        ...salaryLock,
                        lockDate:
                            salaryDateMap[locId] ?? salaryLock.lockDate ?? null,
                    },
                },
            };
        });

        return res.status(200).send({
            success: true,
            data: result,
        });
    } catch (error) {
        console.error("Error fetching locations:", error);

        return res.status(500).send({
            success: false,
            message: error.message,
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

exports.Emp_AtnrunByLocationLeave = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode);
        const locations = req.body?.locations;
        const MONTH = req.body?.MONTH;
        const YEAR = req.body?.YEAR;
        const today = new Date();
        console.log("body", req.body)
        if (!MONTH) {
            return res.status(400).send({
                success: false,
                message: "Month is required.",
            });
        }
        if (!YEAR) {
            return res.status(400).send({
                success: false,
                message: "Year is required.",
            });
        }
        if (!locations || !Array.isArray(locations) || locations.length === 0) {
            return res.status(400).send({
                success: false,
                message: "Locations are required.",
            });
        }
        const lockedLocations = [];
        const alreadyProcessedLocations = [];
        let totalInserted = 0;
        for (const location of locations) {
            // Step 1️⃣: Get Join_Date for location
            const [joinDateRows] = await sequelize.query(`
SELECT MAX(Join_Date) AS Join_Date
FROM misc_mst
WHERE misc_Type = 85 AND Export_Type < 33 AND misc_code = ${location}
`);
            const locationJoinDate = joinDateRows[0]?.Join_Date ? new Date(joinDateRows[0].Join_Date) : null;
            const joinMonth = locationJoinDate ? locationJoinDate.getMonth() + 1 : null;
            const joinYear = locationJoinDate ? locationJoinDate.getFullYear() : null;
            const currentYear = today.getFullYear();
            // suggest by pulkit sir and done by lakhan
            // Step 2️⃣: Lock if month < join month
            if ((joinMonth == MONTH && joinYear == YEAR) || (MONTH < joinMonth && joinYear == YEAR)) {
                lockedLocations.push(location);
                continue;
            }
            // Step 3️⃣: Check if data already exists
            const [existingRows] = await sequelize.query(`
SELECT COUNT(*) AS cnt
FROM Emp_Atnrun
WHERE Loc_Code = ${location} AND Rerun = ${MONTH} and Type = 4
`);
            if (existingRows[0].cnt > 0) {
                alreadyProcessedLocations.push(location);
                continue;
            }
            // Step 4️⃣: Get active employees
            const [empResults] = await sequelize.query(
                `SELECT EMPCODE, LOCATION FROM EMPLOYEEMASTER WHERE LOCATION = ? AND lastwor_date IS NULL`,
                { replacements: [location] }
            );
            if (empResults.length === 0) continue;
            // Step 5️⃣: Insert new records
            for (const emp of empResults) {
                const tempResult8 = await saveEmpAtnrunTemp(MONTH, emp.EMPCODE, sequelize, req.headers.compcode, "Emp_AtnrunByLocation");
                if (!tempResult8.success) {
                    return res.status(500).json({ success: false, message: tempResult8.message });
                }
                await sequelize.query(
                    `INSERT INTO Emp_Atnrun (Emp_Code, Rerun, Loc_Code ,Type) VALUES ('${emp.EMPCODE}', ${MONTH}, '${emp.LOCATION}', 4)`
                );
                totalInserted++;
            }
        }
        // Step 6️⃣: Estimate time for new inserts
        const estimatedSeconds = totalInserted * 3;
        const estimatedMinutes = Math.floor(estimatedSeconds / 60);
        const remainingSeconds = estimatedSeconds % 60;
        const estimatedTimeMsg =
            estimatedMinutes > 0
                ? `${estimatedMinutes} minute(s)` + (remainingSeconds > 0 ? ` and ${remainingSeconds} second(s)` : "")
                : `${remainingSeconds} second(s)`;
        // Base response
        const response = { success: true };
        // Step 8️⃣: Locked locations
        if (lockedLocations.length > 0) {
            const placeholders = lockedLocations.map(() => "?").join(",");
            const [result] = await sequelize.query(
                `
SELECT g.Godw_Code, g.Com_Name AS label
FROM Godown_Mst g
WHERE g.Godw_Code IN (${placeholders}) AND g.Export_Type < 3
ORDER BY g.Godw_Code
`,
                { replacements: lockedLocations }
            );
            response.lockedLocations = result;
            response.warning = `${result.length} location(s) have been locked due to recent join date.`;
        }
        // Step 9️⃣: Already processed locations
        let alreadyProcessedMsg = "";
        if (alreadyProcessedLocations.length > 0) {
            const placeholders = alreadyProcessedLocations.map(() => "?").join(",");
            const [result] = await sequelize.query(
                `
SELECT g.Godw_Code, g.Com_Name AS label
FROM Godown_Mst g
WHERE g.Godw_Code IN (${placeholders})
`,
                { replacements: alreadyProcessedLocations }
            );
            // Count employee records
            const [empCountRows] = await sequelize.query(
                `
SELECT COUNT(*) AS cnt
FROM Emp_Atnrun
WHERE Loc_Code IN (${placeholders}) AND Rerun = ${MONTH} and Type = 4
`,
                { replacements: alreadyProcessedLocations }
            );
            const existingEmpCount = empCountRows[0]?.cnt || 0;
            const existingSeconds = existingEmpCount * 3;
            const existingMinutes = Math.floor(existingSeconds / 60);
            const existingRemSeconds = existingSeconds % 60;
            const existingTimeMsg =
                existingMinutes > 0
                    ? `${existingMinutes} minute(s)` + (existingRemSeconds > 0 ? ` and ${existingRemSeconds} second(s)` : "")
                    : `${existingRemSeconds} second(s)`;
            const branchName = result[0]?.label || "Selected";
            alreadyProcessedMsg = `${branchName} location already have attendance data processed for month ${MONTH}. Estimated existing data time: ${existingTimeMsg} (${existingEmpCount} employee record(s)).`;
            response.alreadyProcessed = result;
        }
        // Step 🔟: Combine messages
        const newInsertMsg =
            totalInserted > 0
                ? `Please wait approximately ${estimatedTimeMsg}. ${totalInserted} employee(s) inserted for month ${MONTH}.`
                : "";
        response.message = [newInsertMsg, alreadyProcessedMsg]
            .filter(Boolean)
            .join(" Also, ");
        // ✅ Final response
        res.status(200).send(response);
    } catch (error) {
        console.error("❌ Error inserting employee records by location:", error);
        res.status(500).send({
            success: false,
            message: "An error occurred while processing attendance records.",
            error: error.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};

exports.UpdateAttendanseByLocation = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode);
        const region_value = req.body.regionCode;
        const location_value = req.body.selectedLocations; // Expecting an array like ['1', '2', '3']
        const close_date = req.body.joinDate;

        if (!location_value || !close_date) {
            return res.status(400).send({
                success: false,
                message: "Missing required fields:  location_value, or close_date.",
            });
        }
        const getMonth = close_date.slice(5, 7).replace("-", "");
        // Example: 2025-12-05 → "2025-12" → "202512"


        // Check if attendance run exists for same location + month
        const SqlQuery1 = `
      SELECT Emp_Code
      FROM Emp_Atnrun
      WHERE Loc_Code IN (${location_value})
        AND Rerun = '${getMonth}'
    `;

        console.log(SqlQuery1, "SqlQuery1");

        const [existingData] = await sequelize.query(SqlQuery1);

        if (existingData.length > 0) {

            const waitingSeconds = existingData.length * 2;
            const waitingMinutes = (waitingSeconds / 60).toFixed(2);

            const finalMessage =
                `Attendance is already running for these locations and this month.\n` +
                `Employees in process: ${existingData.length}\n` +
                `-> Approx waiting time: ${waitingSeconds} seconds (${waitingMinutes} minutes)`;

            return res.status(400).send({
                success: false,
                message: finalMessage,
                employeesFound: existingData.length,
                approxWaitingTimeSec: waitingSeconds,
                approxWaitingTimeMin: waitingMinutes
            });
        }
        const SqlQuery = `
      UPDATE Misc_Mst
      SET Join_Date = '${close_date}' WHERE  Misc_Type = 85
         AND Misc_Code IN (${location_value})
        AND Export_Type < 33
    `;

        console.log(SqlQuery, "SqlQuery")
        let updateResult
        try {
            [updateResult] = await sequelize.query(SqlQuery, {
                type: sequelize.QueryTypes.UPDATE
            });
        } catch (error) {
            console.log(error)
        }


        res.status(200).send({
            Status: true,
            message: "Attendance Locked Successfully",
            updatedRows: updateResult // Can return number of rows updated if needed
        });
    } catch (error) {
        console.error("Error in UpdateAttendanseByLocation:", error);
        res.status(500).send({
            Status: false,
            message: "An error occurred while updating attendance lock date.",
            error,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};

exports.emp_slryrun_byLoction = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);
    try {
        const Created_by = req.headers?.NAME || req.headers?.name;
        const locations = req.body?.locations;
        const MONTH = req.body?.MONTH;
        const today = new Date();
        const EmpSlryRun = _Emp_SlryRun(sequelize, DataTypes);
        if (!MONTH) {
            return res.status(400).send({
                success: false,
                message: "Month is required.",
            });
        }
        if (!locations || !Array.isArray(locations) || locations.length === 0) {
            return res.status(400).send({
                success: false,
                message: "Locations are required.",
            });
        }
        const lockedLocations = [];
        const alreadyProcessedLocations = [];
        let totalInserted = 0;
        for (const location of locations) {
            // ✅ Step 1: Check if salary already processed for this month
            const [existingRows] = await sequelize.query(`
SELECT COUNT(*) AS cnt
FROM Emp_SlryRun
WHERE Loc_Code = ${location} AND Rerun = ${MONTH}
`);
            if (existingRows[0].cnt > 0) {
                alreadyProcessedLocations.push(location);
                continue; // Skip this location
            }
            // ✅ Step 2: Check lock date (from SalaryFile)
            const [joinDateRows] = await sequelize.query(`
SELECT MAX(Lock_Date) AS Join_Date
FROM SALARYFILE
WHERE Loc_code = ${location}
`);
            const rawJoinDate = joinDateRows[0]?.Join_Date;
            const locationJoinDate = rawJoinDate ? new Date(rawJoinDate) : null;
            const joinMonth = locationJoinDate?.getMonth() + 1;
            const joinYear = locationJoinDate?.getFullYear();
            const currentMonth = MONTH;
            const currentYear = today.getFullYear();
            if (joinMonth == currentMonth && joinYear == currentYear) {
                lockedLocations.push(location);
                continue;
            }
            // ✅ Step 3: Fetch active employees
            const [empResults] = await sequelize.query(
                `SELECT EMPCODE FROM EMPLOYEEMASTER WHERE LOCATION = ? AND lastwor_date IS NULL`,
                { replacements: [location] }
            );
            const empCodes = empResults.map((row) => row.EMPCODE);
            for (const code of empCodes) {
                await EmpSlryRun.create({
                    Emp_Code: code,
                    Rerun: MONTH,
                    Created_by: Created_by,
                    Loc_Code: location, // ✅ add location in table
                });
                totalInserted++;
            }
        }
        // ✅ Step 4: Time calculation for new inserts
        const estimatedSeconds = totalInserted * 3;
        const estimatedMinutes = Math.floor(estimatedSeconds / 60);
        const remainingSeconds = estimatedSeconds % 60;
        const estimatedTimeMsg =
            estimatedMinutes > 0
                ? `${estimatedMinutes} minute(s)${remainingSeconds ? ` and ${remainingSeconds} second(s)` : ""}`
                : `${remainingSeconds} second(s)`;
        // ✅ Step 5: Prepare base response
        const response = {
            success: true,
            message: "", // will build dynamically
        };
        // ✅ Step 6: Locked Locations
        if (lockedLocations.length > 0) {
            const placeholders = lockedLocations.map(() => "?").join(",");
            const [result] = await sequelize.query(
                `
SELECT g.Godw_Code, g.Com_Name AS label
FROM Godown_Mst g
WHERE g.Godw_Code IN (${placeholders}) AND g.Export_Type < 3
ORDER BY g.Godw_Code
`,
                { replacements: lockedLocations }
            );
            response.lockedLocations = result;
            response.warning = `${result[0].length} location locked due to already locked salary month.`;
        }
        // ✅ Step 7: Already processed locations
        let alreadyProcessedMsg = "";
        if (alreadyProcessedLocations.length > 0) {
            const placeholders = alreadyProcessedLocations.map(() => "?").join(",");
            const [processedDetails] = await sequelize.query(
                `
SELECT g.Godw_Code, g.Com_Name AS label
FROM Godown_Mst g
WHERE g.Godw_Code IN (${placeholders})
`,
                { replacements: alreadyProcessedLocations }
            );
            // ✅ Count existing employees for time estimation
            const [empCnt] = await sequelize.query(
                `
SELECT COUNT(*) AS cnt
FROM Emp_SlryRun
WHERE Loc_Code IN (${placeholders}) AND Rerun = ${MONTH}
`,
                { replacements: alreadyProcessedLocations }
            );
            const existingEmpCount = empCnt[0]?.cnt || 0;
            const existingSeconds = existingEmpCount * 2;
            const existingMin = Math.floor(existingSeconds / 60);
            const existingSec = existingSeconds % 60;
            const existingTimeMsg =
                existingMin > 0
                    ? `${existingMin} minute(s)${existingSec ? ` and ${existingSec} second(s)` : ""}`
                    : `${existingSec} second(s)`;
            response.alreadyProcessed = processedDetails;
            alreadyProcessedMsg = `${processedDetails[0]?.label} location already processed for month ${MONTH}. Estimated existing time: ${existingTimeMsg} (${existingEmpCount} records).`;
        }
        // ✅ Step 8: Combine both messages
        let newInsertMsg = "";
        if (totalInserted > 0) {
            newInsertMsg = `Please wait approximately ${estimatedTimeMsg}. ${totalInserted} employee(s) inserted for month ${MONTH}.`;
        }
        response.message = [newInsertMsg, alreadyProcessedMsg]
            .filter(Boolean)
            .join(" Also, ");
        // ✅ Final response
        res.status(200).send(response);
    } catch (error) {
        console.error("Error inserting employee salary run records:", error);
        res.status(500).send({
            success: false,
            message: "An error occurred while processing salary run data.",
            error: error.message,
        });
    } finally {
        await sequelize.close();
    }
};
exports.updateLocationDate = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);

    try {
        const { joinDate, selectedLocations } = req.body;

        if (!joinDate || !Array.isArray(selectedLocations) || selectedLocations.length === 0) {
            return res.status(400).send({
                Status: false,
                Message: "Join Date and selected locations are required",
                Result: null,
            });
        }

        const join = new Date(joinDate);
        const year = join.getFullYear();
        const month = join.getMonth() + 1;

        // -------------------------------
        // 1️⃣ CHECK IF SALARY ALREADY PROCESSED
        // -------------------------------
        const salaryCheckQuery = `
            SELECT Emp_Code
            FROM Emp_SlryRun
            WHERE Loc_Code IN (${selectedLocations})
              AND Rerun = ${month}
        `;

        console.log(salaryCheckQuery, "salaryCheckQuery");

        const [salaryProcessed] = await sequelize.query(salaryCheckQuery);

        if (salaryProcessed.length > 0) {
            const waitingSeconds = salaryProcessed.length * 2;
            const waitingMinutes = (waitingSeconds / 60).toFixed(2);

            const finalMessage =
                `Salary is already running for these locations and this month.\n` +
                `Employees in process: ${salaryProcessed.length}\n` +
                `-> Approx waiting time: ${waitingSeconds} seconds (${waitingMinutes} minutes)`;

            return res.status(400).send({
                success: false,
                message: finalMessage,
                employeesFound: salaryProcessed.length,
                approxWaitingTimeSec: waitingSeconds,
                approxWaitingTimeMin: waitingMinutes
            });

        }

        // -------------------------------
        // 2️⃣ GET CURRENT TIME FOR LOCK_TIME
        // -------------------------------
        const now = new Date();
        const hours = now.getHours();
        const minutes = now.getMinutes();
        const lockTime = parseFloat(`${hours}.${minutes.toString().padStart(2, "0")}`);

        const user = req.headers?.name || req.headers?.NAME || "system";

        // -------------------------------
        // 3️⃣ UPDATE SALARYFILE TABLE
        // -------------------------------
        const updateQuery = `
            UPDATE SALARYFILE
            SET Lock_By = '${user}',
                Lock_Date = '${joinDate}',
                Lock_Time = ${lockTime}
            WHERE Loc_code IN (${selectedLocations})
              AND SalMnth = ${month}
              AND SalYear = ${year}
        `;

        console.log(updateQuery, "updateQuery");

        const [updatedRows] = await sequelize.query(updateQuery, {
            type: sequelize.QueryTypes.UPDATE,
        });

        if (updatedRows === 0) {
            return res.status(404).send({
                Status: false,
                Message: "Update executed but no rows were modified.",
                Result: null,
            });
        }

        return res.status(200).send({
            Status: true,
            Message: "Location(s) locked successfully",
            Result: { updatedRows },
        });

    } catch (error) {
        console.error("Error updating location:", error);
        return res.status(500).send({
            Status: false,
            Message: "Error occurred while updating location",
            Result: null,
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

exports.Emp_AtnrunByLocation = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode);
        const locations = req.body?.locations;
        const MONTH = req.body?.MONTH;
        const YEAR = req.body?.YEAR;
        const today = new Date();
        console.log("body", req.body)
        if (!MONTH) {
            return res.status(400).send({
                success: false,
                message: "Month is required.",
            });
        }
        if (!YEAR) {
            return res.status(400).send({
                success: false,
                message: "Year is required.",
            });
        }
        if (!locations || !Array.isArray(locations) || locations.length === 0) {
            return res.status(400).send({
                success: false,
                message: "Locations are required.",
            });
        }
        const lockedLocations = [];
        const alreadyProcessedLocations = [];
        let totalInserted = 0;
        for (const location of locations) {
            // Step 1️⃣: Get Join_Date for location
            const [joinDateRows] = await sequelize.query(`
SELECT MAX(Join_Date) AS Join_Date
FROM misc_mst
WHERE misc_Type = 85 AND Export_Type < 33 AND misc_code = ${location}
`);
            const locationJoinDate = joinDateRows[0]?.Join_Date ? new Date(joinDateRows[0].Join_Date) : null;
            const joinMonth = locationJoinDate ? locationJoinDate.getMonth() + 1 : null;
            const joinYear = locationJoinDate ? locationJoinDate.getFullYear() : null;
            const currentYear = today.getFullYear();
            // suggest by pulkit sir and done by lakhan
            // Step 2️⃣: Lock if month < join month
            if ((joinMonth == MONTH && joinYear == YEAR) || (MONTH < joinMonth && joinYear == YEAR)) {
                lockedLocations.push(location);
                continue;
            }
            // Step 3️⃣: Check if data already exists
            const [existingRows] = await sequelize.query(`
SELECT COUNT(*) AS cnt
FROM Emp_Atnrun
WHERE Loc_Code = ${location} AND Rerun = ${MONTH}
`);
            if (existingRows[0].cnt > 0) {
                alreadyProcessedLocations.push(location);
                continue;
            }
            // Step 4️⃣: Get active employees
            const [empResults] = await sequelize.query(
                `SELECT EMPCODE, LOCATION FROM EMPLOYEEMASTER WHERE LOCATION = ? AND lastwor_date IS NULL`,
                { replacements: [location] }
            );
            if (empResults.length === 0) continue;
            // Step 5️⃣: Insert new records
            for (const emp of empResults) {
                const tempResult8 = await saveEmpAtnrunTemp(MONTH, emp.EMPCODE, sequelize, req.headers.compcode, "Emp_AtnrunByLocation");
                if (!tempResult8.success) {
                    return res.status(500).json({ success: false, message: tempResult8.message });
                }
                await sequelize.query(
                    `INSERT INTO Emp_Atnrun (Emp_Code, Rerun, Loc_Code) VALUES ('${emp.EMPCODE}', ${MONTH}, '${emp.LOCATION}')`
                );
                totalInserted++;
            }
        }
        // Step 6️⃣: Estimate time for new inserts
        const estimatedSeconds = totalInserted * 3;
        const estimatedMinutes = Math.floor(estimatedSeconds / 60);
        const remainingSeconds = estimatedSeconds % 60;
        const estimatedTimeMsg =
            estimatedMinutes > 0
                ? `${estimatedMinutes} minute(s)` + (remainingSeconds > 0 ? ` and ${remainingSeconds} second(s)` : "")
                : `${remainingSeconds} second(s)`;
        // Base response
        const response = { success: true };
        // Step 8️⃣: Locked locations
        if (lockedLocations.length > 0) {
            const placeholders = lockedLocations.map(() => "?").join(",");
            const [result] = await sequelize.query(
                `
SELECT g.Godw_Code, g.Com_Name AS label
FROM Godown_Mst g
WHERE g.Godw_Code IN (${placeholders}) AND g.Export_Type < 3
ORDER BY g.Godw_Code
`,
                { replacements: lockedLocations }
            );
            response.lockedLocations = result;
            response.warning = `${result.length} location(s) have been locked due to recent join date.`;
        }
        // Step 9️⃣: Already processed locations
        let alreadyProcessedMsg = "";
        if (alreadyProcessedLocations.length > 0) {
            const placeholders = alreadyProcessedLocations.map(() => "?").join(",");
            const [result] = await sequelize.query(
                `
SELECT g.Godw_Code, g.Com_Name AS label
FROM Godown_Mst g
WHERE g.Godw_Code IN (${placeholders})
`,
                { replacements: alreadyProcessedLocations }
            );
            // Count employee records
            const [empCountRows] = await sequelize.query(
                `
SELECT COUNT(*) AS cnt
FROM Emp_Atnrun
WHERE Loc_Code IN (${placeholders}) AND Rerun = ${MONTH}
`,
                { replacements: alreadyProcessedLocations }
            );
            const existingEmpCount = empCountRows[0]?.cnt || 0;
            const existingSeconds = existingEmpCount * 3;
            const existingMinutes = Math.floor(existingSeconds / 60);
            const existingRemSeconds = existingSeconds % 60;
            const existingTimeMsg =
                existingMinutes > 0
                    ? `${existingMinutes} minute(s)` + (existingRemSeconds > 0 ? ` and ${existingRemSeconds} second(s)` : "")
                    : `${existingRemSeconds} second(s)`;
            const branchName = result[0]?.label || "Selected";
            alreadyProcessedMsg = `${branchName} location already have attendance data processed for month ${MONTH}. Estimated existing data time: ${existingTimeMsg} (${existingEmpCount} employee record(s)).`;
            response.alreadyProcessed = result;
        }
        // Step 🔟: Combine messages
        const newInsertMsg =
            totalInserted > 0
                ? `Please wait approximately ${estimatedTimeMsg}. ${totalInserted} employee(s) inserted for month ${MONTH}.`
                : "";
        response.message = [newInsertMsg, alreadyProcessedMsg]
            .filter(Boolean)
            .join(" Also, ");
        // ✅ Final response
        res.status(200).send(response);
    } catch (error) {
        console.error("❌ Error inserting employee records by location:", error);
        res.status(500).send({
            success: false,
            message: "An error occurred while processing attendance records.",
            error: error.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};






exports.attendanceReport = async function (req, res) {
    const compCode = req.query.compcode || req.headers.compcode || req.body?.compcode;
    const sequelize = await dbname(req, compCode);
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
        const locationList = Array.isArray(location) ? location.filter(Boolean).join(",") : (location ? String(location) : "");
        if (locationList) {
            if (user_location !== undefined && user_location !== null && String(user_location) === "0") {
                query += ` and location in (select misc_code from misc_mst where misc_type = 85 and misc_hod in (${locationList})) `;
            } else {
                query += ` and location in (${locationList}) `;
            }
        }
        if (section) query += ` and section in (${section}) `;
        if (department) query += ` and division in (${department}) `;
        if (designation) {
            // Split by comma and wrap each with double single-quotes
            const desigList = designation
                .split(',')
                .map(d => `''${d.trim()}''`)
                .join(',');
            query += ` AND EMPLOYEEDESIGNATION IN (${desigList})`;
        }
        if (emptype) query += ` and emptype in (${emptype}) `;
        if (dateFrom) query += ` and (CURRENTJOINDATE IS NULL OR CURRENTJOINDATE <= @EndDate) `;
        if (empcode) {
            query += ` and empcode in (''${empcode}'') `;
        }
        if (LeftEmp == 1) {
            query += ` and (lastwor_date IS NULL OR lastwor_date > @StartDate) `;
        }
        else {
            query += ` and lastwor_date IS NULL `;
        }
        console.log(query, "this is query ");
        let main_queryCopy;
        const compCodePrefix = compCode ? String(compCode).trim().toLowerCase().split("-")[0] : "";
        console.log("compCodePrefix:", compCodePrefix);
        if (compCodePrefix == 'seva') {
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
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count(*) from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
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
        else if (compCodePrefix == 'bcpl') {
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
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.Absent_Value as [Absent Value],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count(*) from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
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
        else if (compCodePrefix == 'arora') {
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
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count(*) from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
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
'+@Columns3+ ' ,'+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days],'+cast((select top 1 count(*) from @TempTable) as varchar(3))+' as MonthCount from (SELECT EMP_CODE, ' + @Columns + '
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
'+@Columns3+','+@StatusColumns2+',gghf.present as [Paid Days],gghf.penalty as [Total Penalty Days] ,'+cast((select top 1 count(*) from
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



function getLaterMonthYear(date1, date2) {
    const d1 = new Date(date1);
    const d2 = new Date(date2);
    const laterDate = d1 > d2 ? d1 : d2;
    const month = laterDate.getMonth() + 1; // getMonth() returns 0-11, so we add 1
    const year = laterDate.getFullYear();
    return { month, year };
}

exports.SalaryReport = async function (req, res) {
    const compCode = req.query.compcode || req.headers.compcode || req.body?.compcode;
    const sequelize = await dbname(req, compCode);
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
    const empcode = data.empcode;
    const emptype = data.emptype
    const result = getLaterMonthYear(dateFrom, dateto);
    var query;

    query = `select empcode from employeemaster where export_type<3 `;

    if (region) query += ` and sal_region in (${region}) `;
    if (channel) query += ` and channel in (${channel}) `;
    if (Cluster) query += ` and CLUSTER in (${Cluster}) `;
    const user_location = data.user_location;
    if (parseInt(user_location)) {
        if (location) query += `and location in (${location}) `;
    } else {
        if (location)
            query += `and location in (select misc_code from misc_mst where misc_type = 85 and misc_hod in (${location})) `;
    }
    if (section) query += `and section in (${section}) `;
    if (department) query += `and division in (${department}) `;
    if (designation) {
        const desigArray = designation.split(',').map(d => `'${d.trim()}'`);
        query += ` and EMPLOYEEDESIGNATION in (${desigArray.join(',')})`;
    }
    if (empcode) {
        query += `and empcode in ('${empcode}') `;
    }
    if (emptype) query += `and emptype in (${emptype}) `;
    try {

        // ================= Salary ReRun Check =================
        let rerunQuery = `
SELECT *
FROM Emp_Slryrun
WHERE 1=1
AND Rerun = '${result.month}'
`;
        if (location) {
            if (parseInt(user_location)) {
                rerunQuery += ` AND Loc_Code IN (${location})`;
            } else {
                rerunQuery += ` AND Loc_Code IN (
      SELECT misc_code
      FROM misc_mst
      WHERE misc_type = 85
      AND misc_hod IN (${location})
    )`;
            }
        }

        const [rerunData] = await sequelize.query(rerunQuery);

        if (rerunData.length > 0) {
            const workbook = new ExcelJS.Workbook();
            const worksheet = workbook.addWorksheet("Message");

            worksheet.mergeCells("A1:D4");

            const cell = worksheet.getCell("A1");
            cell.value = "Salary rerun is currently in progress.\nPlease try again later.";
            cell.font = {
                bold: true,
                size: 16,
                color: { argb: "FFFF0000" }
            };
            cell.alignment = {
                horizontal: "center",
                vertical: "middle",
                wrapText: true,
            };

            worksheet.getColumn(1).width = 60;
            worksheet.getRow(1).height = 60;

            res.setHeader(
                "Content-Type",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            );
            res.setHeader(
                "Content-Disposition",
                'attachment; filename="Salary_Rerun_In_Progress.xlsx"'
            );

            await workbook.xlsx.write(res);
            return res.end();
        }

        const dateFromStr = new Date(dateFrom).toLocaleDateString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric",
        });

        let reportName = `Salary Report${dateFromStr}`;
        let txnDetails
        const currentComp = (req.headers?.compcode || req.query?.compcode || "").toLowerCase();
        if (currentComp == 'mlapl-25') {
            console.log("mlapl")


            const queryforSalary = ` select
  s.SalMnth,
             s.salyear,
               e.EMPCODE,
        CONCAT(
    e.empfirstname,
    CASE
        WHEN e.emplastname IS NOT NULL AND e.emplastname <> ''
        THEN ' ' + e.emplastname
        ELSE ''
    END
) AS EmployeeName,
   FORMAT( e.CURRENTJOINDATE , 'dd MMM yyyy') as [Joining Date],
              CASE
        WHEN e.lastwor_date IS NOT NULL THEN 'FnF Locked'

        WHEN FORMAT(e.CURRENTJOINDATE, 'yyyy-MM') = '2025-10-01'
            THEN 'New Joining'

        ELSE 'Existing'
    END as [Status Description],
 CASE
    WHEN e.Sal_Hold = 1 THEN 'Hold'
    ELSE 'Release'
END AS [Salary Status],
e.PAYMENTMODE as [Payment Mode],
e.PANNO as [PAN NO],
  FORMAT( e.LASTWOR_DATE , 'dd MMM yyyy') as [Last Working Date],
    (SELECT TOP 1 comp_name FROM comp_mst) AS Company,
  reg.Misc_Name as Region,
  Cha.Misc_Name as Channel,
  Clu.Misc_Name as Cluster,
  loc.Misc_Name as Location,
  sect.Misc_Name as Section,
    dept.Misc_Name as Department,
            e.EMPLOYEEDESIGNATION AS Designation,
      e.Gender,
      e.Apprentice_Date_From as [Apprentice Date From] ,
                e.Apprentice_Date_To as [Apprentice Date To],
                e.CONTRACT_NUMBER as [CONTRACT NUMBER],
      CASE
    WHEN e.ESINO = 1 THEN 'YES'
    WHEN e.ESINO = 0 OR e.ESINO IS NULL THEN 'NO'
END AS [ESIC Applicable],
 e.esinumber as [ESIC Number] ,
            e.UAN_No as [UAN Number] ,
            e.pfnumber as [PF Number] ,
        e.LIN_NO as [LIN NO],
               e.bankName AS [Bank Name],
            e.BANKACCOUNTNO AS [Account No],    
             e.ifsc_code AS [IFSC Code],
             'maharashtra' AS [PT_StateName],
               s.Total_Days as Paid_Days,
           0 as Arrear_Days,
           ABSENTVALUE as Absent_Value,
           s.Monthdays,
                        s.Basic_Earn,
        s.HRA_Earn ,
        s.CONVEN_Earn ,
        s.Medical_Earn ,
        s.Arrear ,
        s.EARN_BONUS ,
        s.OT_Amt ,
        s.MISC_EARN as Incentive_amt ,
        s.Oth_Earn5 as Other_Earn ,
        s.Total_Earn as Gross_Earn ,
        s.Gross ,
        s.Advance ,
        s.mob_ded as Mobile_Deduction,
        s.Uni_Ded as New_Uniform,
        s.Penulty as Penalty ,
        s.it_DED as IT_Ded ,
        s.MISC_DED as Other_Deduction ,
        0 as Leave_Encashment ,
        s.Mediclaim_ded as Mediclaim ,
        s.pf_employee as PF_Employee ,
        s.esic_employee  as ESIC_Employee ,
        s.lwf_employee  as LWF_Employee ,
        s.PROF_TAX,
        s.tds  as TDS ,
        s.Deducation  as Total_Deduction ,
        s.Final_Payment  as Final_Payment
        FROM EMPLOYEEMASTER e
        LEFT JOIN misc_mst loc ON loc.misc_type = 85 AND loc.misc_code = e.location and ISNULL(loc.Export_Type, 0) < 3
        LEFT JOIN misc_mst reg ON reg.misc_type = 91 AND reg.misc_code = e.sal_region and ISNULL(reg.Export_Type, 0) < 3
        LEFT JOIN misc_mst dept ON dept.misc_type = 68 AND dept.misc_code = e.division and ISNULL(dept.Export_Type, 0) < 3
        LEFT JOIN misc_mst sect ON sect.misc_type = 81 AND sect.misc_code = e.section and ISNULL(sect.Export_Type, 0) < 3
        LEFT JOIN misc_mst cha ON cha.misc_type = 627 AND cha.misc_code = e.CHANNEL and ISNULL(cha.Export_Type, 0) < 3
        LEFT JOIN misc_mst clu ON clu.misc_type = 626 AND clu.misc_code = e.CLUSTER and ISNULL(clu.Export_Type, 0) < 3
     LEFT JOIN Salaryfile s
     on e.empcode=s.Emp_Code
 
        WHERE s.SalMnth = '${result.month}' and s.salyear = '${result.year}' AND  s.Emp_Code IN (${query})`

            console.log(queryforSalary, "queryforSalary")
            txnDetails = await sequelize.query(queryforSalary);
        } else {
            txnDetails = await sequelize.query(
                `WITH EmployeeInfo AS (
        SELECT
            e.EMPCODE,
            CONCAT(
    e.empfirstname,
    CASE
        WHEN e.emplastname IS NOT NULL AND e.emplastname <> ''
        THEN ' ' + e.emplastname
        ELSE ''
    END
) AS EmployeeName,
            e.EMPLOYEEDESIGNATION AS Designation,
            e.EmpType,
            e.PANNO,
            loc.misc_name AS Location,
            reg.misc_name AS Region,
            dept.misc_name AS Department,
            sect.misc_name AS Section,
      cha.misc_name AS Channel,
      clu.misc_name AS Cluster,
         e.Apprentice_Date_From,
      e.Apprentice_Date_To,
      e.CONTRACT_NUMBER,
            e.BANKNAME,
            e.BANKACCOUNTNO,
            e.ifsc_code,
            e.GENDER,
            e.dob,
                   e.LIN_NO,
        e.PAYMENTMODE,
        e.CURRENTJOINDATE,
        e.LASTWOR_DATE
        FROM EMPLOYEEMASTER e
        LEFT JOIN misc_mst loc ON loc.misc_type = 85 AND loc.misc_code = e.location and ISNULL(loc.Export_Type, 0) < 3
        LEFT JOIN misc_mst reg ON reg.misc_type = 91 AND reg.misc_code = e.sal_region and ISNULL(reg.Export_Type, 0) < 3
        LEFT JOIN misc_mst dept ON dept.misc_type = 68 AND dept.misc_code = e.division and ISNULL(dept.Export_Type, 0) < 3
        LEFT JOIN misc_mst sect ON sect.misc_type = 81 AND sect.misc_code = e.section and ISNULL(sect.Export_Type, 0) < 3
        LEFT JOIN misc_mst cha ON cha.misc_type = 627 AND cha.misc_code = e.CHANNEL and ISNULL(cha.Export_Type, 0) < 3
        LEFT JOIN misc_mst clu ON clu.misc_type = 626 AND clu.misc_code = e.CLUSTER and ISNULL(clu.Export_Type, 0) < 3
        WHERE e.export_type < 3
        ),

        SalaryDetails AS (
            SELECT
            e.LIN_NO,
                s.Emp_Code,
                e.EmployeeName,
                e.Designation,
                e.EmpType,
                e.PANNO,
                e.Location,
                e.Region,
        e.Channel,
        e.Cluster,
                e.Department,
                e.Section,
                E.DOB,
                s.Total_Days,
                s.Monthdays,
                s.Gross AS SalaryMonthlyRate,
                s.Basic AS BasicDa,
                s.Basic_Earn AS BasicDaCalc,
                s.HRA,
                s.HRA_Earn AS hraCalc,
                s.Washing AS wa,
                s.Washing_Earn AS WaCalc,
                s.CONVEN,
                s.MISC_EARN  AS VariablePay ,
                s.lwf_employee,
                s.Sal_Unpaid,
                s.CONVEN_Earn,
                s.Medical,
                s.Medical_Earn,
                s.Advance,
                s.Total_Earn AS SalAmt,
                s.Arrear AS ExtraDaysVar,
                s.pf_employee,
                s.Present_days,
                s.PROF_TAX,
                s.tds,
                s.oth_Ded,
                s.final_payment,
                e.BANKNAME AS bankName,
                e.Apprentice_Date_From,
                e.Apprentice_Date_To,
                e.CONTRACT_NUMBER,
                e.BANKACCOUNTNO AS BankAcntNo,
                e.ifsc_code AS IfscCode,
                e.GENDER AS Gender,
            e.PAYMENTMODE,
            e.CURRENTJOINDATE,
            e.LASTWOR_DATE,
                s.esic_employee AS esic,
                s.pf_employer
            FROM SALARYFILE s
            LEFT JOIN EmployeeInfo e ON e.EMPCODE = s.Emp_Code
            WHERE s.SalMnth = '${result.month}' and s.salyear = '${result.year}' AND s.Emp_Code IN (${query})
        ),

        AttendanceDetails AS (
            SELECT
                Emp_Code,
                SUM(value) AS paidDays
            FROM attendancetable a
            JOIN Employee_AtnStatus e ON e.status = a.status  
            WHERE Emp_Code IN (${query})
            AND a.dateoffice BETWEEN '${dateFrom}' AND '${dateto}'
            GROUP BY Emp_Code
        )
        SELECT
            s.Emp_Code AS [Employee Code],
            s.EmployeeName AS [Employee Name],
            s.Gender,
              s.PANNO as [PAN NO],
          CASE
    WHEN s.EmpType = 1 THEN 'REGULAR'
    WHEN s.EmpType = 2 THEN 'CASUAL'
    WHEN s.EmpType = 3 THEN 'APPRENTICE'
    ELSE 'UNKNOWN'
END AS Category,
      s.Region,
      s.Channel,
      s.Cluster,
      s.Location,
      s.Section,
      s.Department,
      s.Designation,
      s.Apprentice_Date_From as [Apprentice Date From] ,
                s.Apprentice_Date_To as [Apprentice Date To],
                s.CONTRACT_NUMBER as [CONTRACT NUMBER],
            s.SalaryMonthlyRate AS [Salary Monthly Rate],      
            FORMAT( s.dob, 'dd MMM yyyy') AS dob,
            FORMAT( s.CURRENTJOINDATE , 'dd MMM yyyy') as [Joining Date],
            FORMAT( s.LASTWOR_DATE , 'dd MMM yyyy') as [Last Working Date],
            s.Monthdays,
            s.Total_Days AS [Days Paid],
            s.BasicDa AS [Basic DA],
            s.BasicDaCalc AS [Basic DA Calc],
            s.HRA,
            s.hraCalc AS [HRA Calc],
            s.wa,
            s.WaCalc,
            s.CONVEN,
            s.CONVEN_Earn,
               s.Medical as ALLOWANCE,
                s.Medical_Earn as [ALLOWANCE CAL],
            COALESCE(s.VariablePay, 0) AS [Variable Pay],      
            s.ExtraDaysVar AS [Extra Days Pay],
            COALESCE(s.Sal_Unpaid, 0) AS [Spl Allowance],      
            (s.SalAmt + COALESCE(s.VariablePay, 0)) AS [total Wages],
            s.pf_employee AS [PROV. FUND],
            s.PROF_TAX AS [P.Tax],
            s.lwf_employee AS [LWF],
            s.esic,
            s.tds,
            (s.oth_ded + s.Advance) AS [Other ded.],
            (s.esic + s.PROF_TAX + s.pf_employee + s.Advance +
s.lwf_employee + s.tds) AS [Total Deductions],
            s.final_payment AS [Net Salary],
          s.PAYMENTMODE as [Payment Mode],
            s.bankName AS [Bank Name],
            s.BankAcntNo AS [Account No],
            s.IfscCode AS [IFSC Code],
            s.pf_employer as [Pf Employer],
           s.LIN_NO as [LIN NO]
        FROM SalaryDetails s
        LEFT JOIN AttendanceDetails a ON s.Emp_Code = a.Emp_Code
        where Final_Payment > 0 or (LASTWOR_DATE is null and Final_Payment <= 0)`
            );
        }


        const Company_Name = await sequelize.query(
            `select top 1 comp_name from Comp_Mst`
        );

        const fieldMappings = await sequelize.query(
            `SELECT column_name, display_name FROM REPORT_MST WHERE export_type = 1`,
            { type: sequelize.QueryTypes.SELECT }
        );

        const normalizeKey = (str) =>
            (str || "").toString().toLowerCase().replace(/[\s_\.\[\]]/g, "");

        const displayNameMap = {};
        fieldMappings.forEach((field) => {
            displayNameMap[normalizeKey(field.column_name)] = field.display_name;
        });

        const getDisplayName = (columnName) =>
            displayNameMap[normalizeKey(columnName)] || columnName;


        // 👇 add this
        if (data.output === "pdf") {
            const rawHeaders = Object.keys(txnDetails[0][0]);
            const displayHeaders = rawHeaders.map((h) => getDisplayName(h));

            const rows = txnDetails[0].map((row) => {
                const mapped = {};
                rawHeaders.forEach((h) => { mapped[getDisplayName(h)] = row[h]; });
                return mapped;
            });

            return res.status(200).json({
                companyName: Company_Name[0][0]?.comp_name || "",
                reportName,
                dateFrom,
                dateto,
                headers: displayHeaders,
                rows,
            });
        }
        const today = new Date();
        const formattedDate = today.toLocaleString("en-GB", {
            day: "2-digit",
            month: "short",
            year: "numeric",
        });

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet("Sheet1");
        worksheet.mergeCells("A1:E1");
        worksheet.getCell("A1").value = `${Company_Name[0][0]?.comp_name}`; // Replace with your company name
        worksheet.getCell("A1").alignment = {
            vertical: "middle",
            horizontal: "center",
        }; // Center the text
        worksheet.getCell("A1").font = { bold: true, size: 16 }; // Make the text bold and increase font size
        worksheet.mergeCells("A2:E2");
        worksheet.getCell(
            "A2"
        ).value = `${reportName} / Generated Date: ${formattedDate}`; // Replace with your company name
        worksheet.getCell("A2").alignment = {
            vertical: "middle",
            horizontal: "center",
        }; // Center the text

        // Add headers for the data starting from the 3rd row

        const headers = Object.keys(txnDetails[0][0]);
        const displayHeaders = headers.map((h) => getDisplayName(h));
        const headerRow = worksheet.addRow(displayHeaders);
        headerRow.eachCell((cell) => {
            cell.font = { bold: true, color: { argb: "FFFFFFFF" } }; // white font color
            cell.fill = {
                type: "pattern",
                pattern: "solid",
                fgColor: { argb: "FF006400" }, // dark green background color
            };
        });

        txnDetails[0]?.forEach((obj) => {
            const values = headers.map((key) => obj[key]);
            worksheet.addRow(values);
        });

        // Format Date columns
        // ['Joining Date', 'dob'].forEach((colName) => {
        //   const colIndex = headers.indexOf(colName) + 1;
        //   if (colIndex > 0) {
        //     worksheet.getColumn(colIndex).eachCell({ includeEmpty: false }, (cell, rowNumber) => {
        //       if (rowNumber > 3) {
        //         const dateObj = new Date(cell.value);
        //         if (!isNaN(dateObj)) {
        //           cell.value = dateObj;
        //           cell.numFmt = 'dd mmm yyyy';
        //         }
        //       }
        //     });
        //   }
        // });
        const dateColumns = ['Joining Date', 'dob'];

        dateColumns.forEach((colName) => {
            const colIndex = displayHeaders.indexOf(getDisplayName(colName)) + 1;
            if (colIndex > 0) {
                const col = worksheet.getColumn(colIndex);
                col.eachCell({ includeEmpty: false }, (cell, rowNumber) => {
                    // Skip header rows (row 3 is your header)
                    if (rowNumber > 3) {
                        let dateValue = cell.value;
                        if (
                            typeof dateValue === "string" ||
                            typeof dateValue === "number"
                        ) {
                            const parsedDate = new Date(dateValue);

                            if (!isNaN(parsedDate)) {
                                // Fix timezone shift — align Excel to the original local date
                                const correctedDate = new Date(
                                    parsedDate.getTime() - parsedDate.getTimezoneOffset() * 60000
                                );
                                cell.value = correctedDate; // ExcelJS wants Date object
                            }
                        }

                        // Apply Excel date format
                        if (cell.value instanceof Date) {
                            cell.numFmt = 'dd mmm yyyy'; // e.g., 12 Jun 2025
                        }
                    }
                });
            }
        });
        worksheet.columns.forEach((column) => {
            let maxLength = 10;
            column.eachCell({ includeEmpty: true }, (cell) => {
                const columnLength = cell.value ? cell.value.toString().length : 10;
                if (columnLength > maxLength) {
                    maxLength = columnLength;
                }
            });
            column.width = maxLength + 2;
        });

        res
            .status(200)
            .setHeader(
                "Content-Type",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            );
        res.setHeader(
            "Content-Disposition",
            'attachment; filename="SalaryReport.xlsx"'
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
        console.log(e);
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
            'attachment; filename="SalaryReport_NodataAvailable.xlsx"'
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
        // Close the Sequelize connection
        if (sequelize) {
            await sequelize.close();
        }
    }
};

// ==========================================
// Emp_Atnrun & Emp_Slryrun Status Check APIs
// ==========================================

exports.checkAtnRun = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode || req.query.compcode || req.body?.compcode);
        const Loc_code = req.body?.Loc_code ?? req.body?.Loc_Code ?? req.body?.location ?? req.query?.Loc_code ?? req.query?.Loc_Code;
        const rerun = req.body?.rerun ?? req.body?.Rerun ?? req.body?.month ?? req.body?.MONTH ?? req.query?.rerun ?? req.query?.Rerun ?? req.query?.month;

        if (!Loc_code || !rerun) {
            return res.status(400).send({
                success: false,
                message: "Loc_code and rerun (month) are required."
            });
        }

        const [rows] = await sequelize.query(
            `SELECT * FROM Emp_Atnrun WHERE Rerun = :rerun AND Loc_code = :Loc_code`,
            { replacements: { rerun, Loc_code } }
        );

        return res.status(200).send({
            success: true,
            Loc_code,
            rerun,
            count: rows.length,
            hasData: rows.length > 0,
            canShowReport: rows.length === 0,
            data: rows
        });
    } catch (error) {
        console.error("Error in checkAtnRun:", error);
        return res.status(500).send({
            success: false,
            message: error.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

exports.checkSlryRun = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode || req.query.compcode || req.body?.compcode);
        const Loc_code = req.body?.Loc_code ?? req.body?.Loc_Code ?? req.body?.location ?? req.query?.Loc_code ?? req.query?.Loc_Code;
        const rerun = req.body?.rerun ?? req.body?.Rerun ?? req.body?.month ?? req.body?.MONTH ?? req.query?.rerun ?? req.query?.Rerun ?? req.query?.month;

        if (!Loc_code || !rerun) {
            return res.status(400).send({
                success: false,
                message: "Loc_code and rerun (month) are required."
            });
        }

        const [rows] = await sequelize.query(
            `SELECT * FROM Emp_Slryrun WHERE Rerun = :rerun AND Loc_code = :Loc_code`,
            { replacements: { rerun, Loc_code } }
        );

        return res.status(200).send({
            success: true,
            Loc_code,
            rerun,
            count: rows.length,
            hasData: rows.length > 0,
            canShowReport: rows.length === 0,
            data: rows
        });
    } catch (error) {
        console.error("Error in checkSlryRun:", error);
        return res.status(500).send({
            success: false,
            message: error.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};

exports.checkRerunStatus = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode || req.query.compcode || req.body?.compcode);
        const Loc_code = req.body?.Loc_code ?? req.body?.Loc_Code ?? req.body?.location ?? req.query?.Loc_code ?? req.query?.Loc_Code;
        const rerun = req.body?.rerun ?? req.body?.Rerun ?? req.body?.month ?? req.body?.MONTH ?? req.query?.rerun ?? req.query?.Rerun ?? req.query?.month;

        if (!Loc_code || !rerun) {
            return res.status(400).send({
                success: false,
                message: "Loc_code and rerun (month) are required."
            });
        }

        const [atnRows] = await sequelize.query(
            `SELECT * FROM Emp_Atnrun WHERE Rerun = :rerun AND Loc_code = :Loc_code`,
            { replacements: { rerun, Loc_code } }
        );

        const [slryRows] = await sequelize.query(
            `SELECT * FROM Emp_Slryrun WHERE Rerun = :rerun AND Loc_code = :Loc_code`,
            { replacements: { rerun, Loc_code } }
        );

        return res.status(200).send({
            success: true,
            Loc_code,
            rerun,
            atnCount: atnRows.length,
            slryCount: slryRows.length,
            hasAtnData: atnRows.length > 0,
            hasSlryData: slryRows.length > 0,
            canShowAttendanceReport: atnRows.length === 0,
            canShowSalaryReport: slryRows.length === 0,
            atnData: atnRows,
            slryData: slryRows
        });
    } catch (error) {
        console.error("Error in checkRerunStatus:", error);
        return res.status(500).send({
            success: false,
            message: error.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};