const { dbname } = require("../utils/dbconfig");

exports.getLocationsByRegion = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode);

        const { locations, Channel, Cluster, Region } = req.body;
        console.log(req.body, "req.body");

        if (!locations || !Array.isArray(locations) || locations.length === 0) {
            return res.status(400).send({ success: false, message: "No locations provided" });
        }

        // ------------------ BUILD FILTER CONDITIONS ------------------
        let filterCondition = `m85.Misc_Type = 85 AND ISNULL(m85.Export_Type, 0) < 33`;

        // Apply filters like your working API
        filterCondition += ` AND m85.Misc_Code IN (${locations.join(",")})`;

        if (Channel) filterCondition += ` AND m85.CC_GROUP = '${Channel}'`;
        if (Cluster) filterCondition += ` AND m85.CC_LEDg = '${Cluster}'`;
        if (Region) filterCondition += ` AND m85.SERVER_ID = '${Region}'`;

        // ------------------ FINAL QUERY ------------------
        const sqlQuery = `
            WITH Regions AS (
                SELECT misc_code AS region_value, misc_name AS region_label
                FROM Misc_Mst
                WHERE Misc_Type = 91 AND Export_Type < 3
            ),
            Locations AS (
                SELECT
                    m85.Misc_Code AS value,
                    m85.Misc_Name AS label,
                    m85.server_id AS region_value
                FROM Misc_Mst m85
                WHERE ${filterCondition}
            ),
            MaxLockDates AS (
                SELECT
                    Loc_code AS value,
                    MAX(Lock_Date) AS Lock_Date
                FROM SALARYFILE
                GROUP BY Loc_code
            )
            SELECT
                r.region_value,
                r.region_label,
                l.value,
                l.label,
                m.Lock_Date
            FROM Locations l
            LEFT JOIN Regions r ON l.region_value = r.region_value
            LEFT JOIN MaxLockDates m ON l.value = m.value
            WHERE r.region_value IS NOT NULL AND l.label IS NOT NULL
            ORDER BY r.region_value, l.value;
        `;

        console.log("🔍 Final SQL Query:\n", sqlQuery);

        const [results] = await sequelize.query(sqlQuery);

        res.status(200).send({
            Status: true,
            Message: "Locations fetched successfully",
            results: results
        });

    } catch (error) {
        console.error("Error fetching locations:", error);
        res.status(500).send({
            Status: false,
            Message: "Error occurred while fetching locations",
            Result: null
        });
    } finally {
        if (sequelize) await sequelize.close();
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



exports.sendSalaryUnlockOtp = async function (req, res) {
    const sequelize = await dbname(req, req.headers.compcode);

    try {
        const { mobile, joinDate, locations } = req.body;

        if (!mobile) {
            return res.status(400).send({
                Status: false,
                Message: "Mobile number not provided (SalaryUnlock).",
            });
        }

        const cleanMobile = mobile.toString().replace(/\D/g, '').trim();
        if (cleanMobile.length !== 10) {
            return res.status(400).send({
                Status: false,
                Message: "Invalid mobile number.",
            });
        }

        const otp = generateOtp();
        const expiresAt = Date.now() + 5 * 60 * 1000; // 5 minute validity

        otpStore.set(cleanMobile, { otp, expiresAt, joinDate, locations });

        // ✅ Existing OTP template use karo — sirf 1 placeholder (OTP)
        await SendWhatsAppMessgaeOtp(
            req.headers.compcode,
            cleanMobile,
            "msg_code_11",
            [
                {
                    type: "text",
                    text: otp?.toString(),
                },
            ]
        );

        return res.status(200).send({
            Status: true,
            Message: "OTP sent successfully.",
        });

    } catch (error) {
        console.error("sendSalaryUnlockOtp Error:", error);
        return res.status(500).send({
            Status: false,
            Message: "Failed to send OTP. Please try again.",
            Error: error.message
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};







exports.verifySalaryUnlockOtp = async function (req, res) {
    try {
        const { mobile, otp } = req.body;

        if (!mobile || !otp) {
            return res.status(400).send({ Status: false, Message: "Mobile and OTP are required." });
        }

        const cleanMobile = mobile.toString().replace(/\D/g, '').trim();
        const record = otpStore.get(cleanMobile);

        if (!record) {
            return res.status(400).send({ Status: false, Message: "OTP not found. Please request again." });
        }

        if (Date.now() > record.expiresAt) {
            otpStore.delete(cleanMobile);
            return res.status(400).send({ Status: false, Message: "OTP expired. Please request again." });
        }

        if (record.otp !== otp.toString().trim()) {
            return res.status(400).send({ Status: false, Message: "Invalid OTP." });
        }

        otpStore.delete(cleanMobile);
        return res.status(200).send({ Status: true, Message: "OTP verified successfully." });

    } catch (error) {
        console.error("verifySalaryUnlockOtp Error:", error);
        return res.status(500).send({ Status: false, Message: "Error verifying OTP." });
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
SELECT COUNT() AS cnt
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
SELECT COUNT() AS cnt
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






exports.Emp_AtnrunGetLocation_1 = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode);
        const { locations, Channel, Cluster, Region } = req.body;

        if (!locations || !Array.isArray(locations) || locations.length === 0) {
            return res.status(400).send({ success: false, message: "No locations provided" });
        }


        const getValues = (arr) =>
            Array.isArray(arr) && arr.length
                ? arr.map(x => x.value).join(",")
                : null;


        let condition = `misc_type = 85 and isnull(Export_Type, 0) < 3 AND Misc_Code in (${locations.join(",")})`;


        const channelVals = getValues(Channel);
        const clusterVals = getValues(Cluster);
        const regionVals = getValues(Region);

        if (channelVals) condition += ` AND CC_GROUP IN (${channelVals})`;
        if (clusterVals) condition += ` AND CC_LEDg IN (${clusterVals})`;
        if (regionVals) condition += ` AND SERVER_ID IN (${regionVals})`;





        const query = `SELECT Misc_Name as label, misc_code as value , Join_Date
                   FROM misc_mst WHERE ${condition}`;


        const [results] = await sequelize.query(query);

        res.status(200).send({
            success: true,
            message: "Filtered Locations Retrieved Successfully",
            results
        });
    } catch (error) {
        console.error("Error while getting location names:", error);
        res.status(500).send({
            success: false,
            message: "An error occurred while retrieving locations.",
            error: error.message,
        });
    } finally {
        if (sequelize) {
            await sequelize.close();
        }
    }
};




exports.AlredyProcess_Slry_cal = async function (req, res) {
    let sequelize;
    try {
        sequelize = await dbname(req, req.headers.compcode);
        console.log(req.body, "req.body")
        const { locations } = req.body;

        // ------------------ FINAL QUERY ------------------
        const [empCnt] = await sequelize.query(
            `
SELECT e.,
loc.misc_name as loc_name
FROM Emp_SlryRun e
LEFT JOIN misc_mst loc
ON loc.misc_type = 85 AND loc.misc_code = e.Loc_Code
WHERE e.Loc_Code IN (${locations})
`
        );
        res.status(200).send({
            Status: true,
            modelVisible: empCnt.length > 0,
            total_emp: empCnt.length,
            estimated_time: `${empCnt.length * 2} minutes`,
            result: empCnt
        });
    } catch (error) {
        console.error("Error fetching locations:", error);
        res.status(500).send({
            Status: false,
            Message: "Error occurred while fetching locations",
            Result: null
        });
    } finally {
        if (sequelize) await sequelize.close();
    }
};