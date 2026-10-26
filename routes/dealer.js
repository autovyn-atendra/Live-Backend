const { dbname } = require("../utils/dbconfig");



const dealerSchedularCompCode = process.env.DEALER_SCHEDULAR_COMPCODE 
// API 1: Sabhi distinct Sch_Type fetch karne ke liye
const getScheduleTypes = async (req, res) => {
    try {
        const sequelize1 = await dbname(
            { query: "", headers: { compcode: dealerSchedularCompCode, name: "schedualer" } },
            dealerSchedularCompCode
        );

        if (!sequelize1) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed for DBCON"
            });
        }

        const [rows] = await sequelize1.query(`
            SELECT DISTINCT Sch_Type 
            FROM DLR_SCH 
            WHERE ISNULL(Export_Type, 0) < 3 
              AND Sch_Type IS NOT NULL 
              AND LTRIM(RTRIM(Sch_Type)) <> ''
            ORDER BY Sch_Type ASC
        `);

        const types = rows.map(r => r.Sch_Type);

        return res.status(200).json({
            success: true,
            total: types.length,
            data: types
        });
    } catch (error) {
        console.error("Error in getScheduleTypes:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch schedule types",
            error: error.message
        });
    }
};

// API 2: Selected Sch_Type ke hisaab se Dlr_Id filter karne ke liye
const getDealersByScheduleType = async (req, res) => {
    try {
        const schType = req.body?.schType || req.body?.Sch_Type || req.query?.schType || req.query?.Sch_Type;

        if (!schType) {
            return res.status(400).json({
                success: false,
                message: "Sch_Type parameter is required"
            });
        }

        const sequelize1 = await dbname(
            { query: "", headers: { compcode: dealerSchedularCompCode, name: "schedualer" } },
            dealerSchedularCompCode
        );

        if (!sequelize1) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed for DBCON"
            });
        }

        const [rows] = await sequelize1.query(`
            SELECT DISTINCT Dlr_Id 
            FROM DLR_SCH 
            WHERE Sch_Type = :schType 
              AND ISNULL(Export_Type, 0) < 3
              AND Dlr_Id IS NOT NULL 
              AND LTRIM(RTRIM(Dlr_Id)) <> ''
            ORDER BY Dlr_Id ASC
        `, {
            replacements: { schType }
        });

        const dealers = rows.map(r => r.Dlr_Id);

        return res.status(200).json({
            success: true,
            schType,
            count: dealers.length,
            data: dealers
        });
    } catch (error) {
        console.error("Error in getDealersByScheduleType:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch dealers for schedule type",
            error: error.message
        });
    }
};

// DLR_SCH ke raw details ke liye
const getDlrSchDetails = async (req, res) => {
    try {
        const sequelize1 = await dbname(
            { query: "", headers: { compcode: dealerSchedularCompCode, name: "schedualer" } },
            dealerSchedularCompCode
        );

        if (!sequelize1) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed for DBCON"
            });
        }

        const [rows] = await sequelize1.query(`SELECT * FROM DLR_SCH ORDER BY Sch_Type ASC, Dlr_Id ASC`);

        return res.status(200).json({
            success: true,
            totalRows: rows.length,
            data: rows
        });
    } catch (error) {
        console.error("Error in getDlrSchDetails:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error while fetching DLR_SCH details",
            error: error.message
        });
    }
};

// API 4: DLR_SCH_CONFIG table me Schedule Save / Edit karne ke liye
const saveScheduleConfig = async (req, res) => {
    try {
        const sequelize = await dbname(req, dealerSchedularCompCode);

        if (!sequelize) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed"
            });
        }

        const schName = (req.body?.Sch_Name || req.body?.schName || "").trim();
        const schType = (req.body?.Sch_Type || req.body?.schType || "").trim();

        if (!schName) {
            return res.status(400).json({
                success: false,
                message: "Sch_Name (Schedular Name) is required"
            });
        }

        if (!schType) {
            return res.status(400).json({
                success: false,
                message: "Sch_Type (Schedular Type) is required"
            });
        }

        const utd = req.body?.UTD || req.body?.utd;

        // Duplicate Check: Same Sch_Name OR same Sch_Type in active records (ISNULL(Export_Type, 0) < 3)
        let dupCheckQuery = `
            SELECT TOP 1 UTD, Sch_Name, Sch_Type
            FROM DLR_SCH_CONFIG
            WHERE (
                LOWER(LTRIM(RTRIM(Sch_Name))) = LOWER(:schName)
                OR LOWER(LTRIM(RTRIM(Sch_Type))) = LOWER(:schType)
            )
            AND ISNULL(Export_Type, 0) < 3
        `;
        const dupReplacements = { schName, schType };
        if (utd) {
            dupCheckQuery += ` AND UTD <> :utd`;
            dupReplacements.utd = utd;
        }

        const [existingDuplicates] = await sequelize.query(dupCheckQuery, {
            replacements: dupReplacements
        });

        if (existingDuplicates && existingDuplicates.length > 0) {
            const dup = existingDuplicates[0];
            const isSameName = (dup.Sch_Name || "").trim().toLowerCase() === schName.toLowerCase();
            const isSameType = (dup.Sch_Type || "").trim().toLowerCase() === schType.toLowerCase();

            let message = "Schedule configuration already exists";
            if (isSameName && isSameType) {
                message = `A schedule with Name "${schName}" and Type "${schType}" already exists.`;
            } else if (isSameType) {
                message = `A schedule with Schedular Type "${schType}" already exists.`;
            } else if (isSameName) {
                message = `A schedule with Schedular Name "${schName}" already exists.`;
            }

            return res.status(400).json({
                success: false,
                message
            });
        }
        const description = (req.body?.Description || req.body?.description || "").trim() || null;
        const timingMode = (req.body?.Timing_Mode || req.body?.timingMode || "fixed").trim();

        let formattedTime = req.body?.Sch_Time || req.body?.schTime || "00:00:00";
        if (typeof formattedTime === "string") {
            formattedTime = formattedTime.trim();
            if (formattedTime.length === 5 && formattedTime.includes(":")) {
                formattedTime = `${formattedTime}:00`;
            }
        }
        if (!formattedTime) {
            formattedTime = "00:00:00";
        }

        let intervalVal = req.body?.Rolling_Interval ?? req.body?.rollingInterval;
        intervalVal = intervalVal !== undefined && intervalVal !== null && intervalVal !== "" ? parseInt(intervalVal, 10) : null;
        if (isNaN(intervalVal)) intervalVal = null;

        if (utd) {
            // Edit / Update existing record
            await sequelize.query(`
                UPDATE DLR_SCH_CONFIG SET
                    Sch_Name = :schName,
                    Sch_Type = :schType,
                    Sch_Time = :schTime,
                    Description = :description,
                    Timing_Mode = :timingMode,
                    Rolling_Interval = :rollingInterval,
                    Export_Type = 2
                WHERE UTD = :utd
            `, {
                replacements: {
                    utd,
                    schName,
                    schType,
                    schTime: formattedTime,
                    description,
                    timingMode,
                    rollingInterval: intervalVal
                }
            });

            return res.status(200).json({
                success: true,
                message: "Schedule configuration updated successfully"
            });
        }

        // New Insert
        const createdBy = (req.body?.Created_By || req.body?.createdBy || req.headers?.name || "").trim() || null;
        const exportType = req.body?.Export_Type ?? req.body?.exportType ?? 1;

        await sequelize.query(`
            INSERT INTO DLR_SCH_CONFIG (
                Sch_Name,
                Sch_Type,
                Sch_Time,
                Description,
                Timing_Mode,
                Rolling_Interval,
                Export_Type,
                Created_By,
                Created_At
            ) VALUES (
                :schName,
                :schType,
                :schTime,
                :description,
                :timingMode,
                :rollingInterval,
                :exportType,
                :createdBy,
                GETDATE()
            )
        `, {
            replacements: {
                schName,
                schType,
                schTime: formattedTime,
                description,
                timingMode,
                rollingInterval: intervalVal,
                exportType,
                createdBy
            }
        });

        return res.status(200).json({
            success: true,
            message: "Schedule configuration saved successfully"
        });
    } catch (error) {
        console.error("Error in saveScheduleConfig:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to save schedule configuration",
            error: error.message
        });
    }
};

// API 5: DLR_SCH_CONFIG se saved schedules fetch karne ke liye (Active < 3 aur Inactive = 33)
const getScheduleConfigs = async (req, res) => {
    try {
        const sequelize = await dbname(req, dealerSchedularCompCode);

        if (!sequelize) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed"
            });
        }

        const [rows] = await sequelize.query(`
            SELECT 
                UTD,
                Sch_Name,
                Sch_Type,
                CONVERT(VARCHAR(5), Sch_Time, 108) AS Sch_Time,
                Description,
                Timing_Mode,
                Rolling_Interval,
                ISNULL(Export_Type, 1) AS Export_Type,
                Created_By,
                Created_At
            FROM DLR_SCH_CONFIG
            WHERE ISNULL(Export_Type, 0) < 3
            ORDER BY UTD DESC
        `);

        return res.status(200).json({
            success: true,
            total: rows.length,
            data: rows
        });
    } catch (error) {
        console.error("Error in getScheduleConfigs:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch schedule configurations",
            error: error.message
        });
    }
};

// API 6: Active / Inactive Status Toggle (Export_Type 33 = Inactive, Export_Type 1 = Active)
const toggleScheduleStatus = async (req, res) => {
    try {
        const sequelize = await dbname(req, dealerSchedularCompCode);

        if (!sequelize) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed"
            });
        }

        const utd = req.body?.UTD || req.body?.utd;
        if (!utd) {
            return res.status(400).json({
                success: false,
                message: "UTD is required"
            });
        }

        const currentExportType = req.body?.Export_Type ?? req.body?.exportType;
        // export_type = 33 is inactive, < 3 (or null or 0) is active
        const newExportType = Number(currentExportType) === 33 ? 1 : 33;

        await sequelize.query(`
            UPDATE DLR_SCH_CONFIG 
            SET Export_Type = :newExportType
            WHERE UTD = :utd
        `, {
            replacements: { utd, newExportType }
        });

        return res.status(200).json({
            success: true,
            message: newExportType === 33 ? "Schedule deactivated successfully" : "Schedule activated successfully",
            newExportType
        });
    } catch (error) {
        console.error("Error in toggleScheduleStatus:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to toggle schedule status",
            error: error.message
        });
    }
};

// API: DLR_SCH_CONFIG Delete karne ke liye (Export_Type = 33)
const deleteScheduleConfig = async (req, res) => {
    try {
        const sequelize = await dbname(req, dealerSchedularCompCode);

        if (!sequelize) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed"
            });
        }

        const utd = req.body?.UTD || req.body?.utd;
        if (!utd) {
            return res.status(400).json({
                success: false,
                message: "UTD is required"
            });
        }

        await sequelize.query(`
            UPDATE DLR_SCH_CONFIG 
            SET Export_Type = 33
            WHERE UTD = :utd
        `, {
            replacements: { utd }
        });

        return res.status(200).json({
            success: true,
            message: "Schedule configuration deleted successfully"
        });
    } catch (error) {
        console.error("Error in deleteScheduleConfig:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to delete schedule configuration",
            error: error.message
        });
    }
};

// API 7: DLR_SCH me Dealer Schedule Mapping Save / Edit karne ke liye
// Comma separated Dlr_Id ko split karke har dealer ki alag alag entry create karta hai
const saveDlrSch = async (req, res) => {
    try {
        const sequelize = await dbname(req, dealerSchedularCompCode);


        if (!sequelize) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed for DBCON"
            });
        }

        const utd = req.body?.UTD || req.body?.utd;
        const schType = (req.body?.Sch_Type || req.body?.schType || "").trim();
        let forwMnth = req.body?.Forw_Mnth ?? req.body?.forwMnth;

        if (!schType) {
            return res.status(400).json({
                success: false,
                message: "Sch_Type (Schedular Type) is required"
            });
        }

        if (forwMnth !== undefined && forwMnth !== null && forwMnth !== "") {
            forwMnth = parseInt(forwMnth, 10);
            if (isNaN(forwMnth) || forwMnth < 0) {
                return res.status(400).json({
                    success: false,
                    message: "Forw_Mnth must be a valid non-negative number"
                });
            }
        } else {
            forwMnth = null;
        }

        // Comma-separated Dealer Codes ko split karein
        const rawDealers = (req.body?.Dlr_Id || req.body?.dlrId || req.body?.Dealer_Code || req.body?.dealerCode || req.body?.dealerCodes || "").toString();
        const dealerList = Array.from(
            new Set(
                rawDealers
                    .split(",")
                    .map(d => d.trim())
                    .filter(Boolean)
            )
        );

        if (dealerList.length === 0) {
            return res.status(400).json({
                success: false,
                message: "At least one Dealer Code is required"
            });
        }

        // Agar same dealer code me schedular type same aaye toh update karein, duplicate entry na banaye
        let updatedCount = 0;
        let insertedCount = 0;
        let consumedUtd = false;

        for (let i = 0; i < dealerList.length; i++) {
            const singleDlr = dealerList[i];

            // 1. Check if same Dlr_Id and Sch_Type combination already exists in DLR_SCH
            const [existingRows] = await sequelize.query(`
                SELECT TOP 1 UTD 
                FROM DLR_SCH 
                WHERE Dlr_Id = :dlrId AND Sch_Type = :schType
                ORDER BY UTD DESC
            `, {
                replacements: { dlrId: singleDlr, schType }
            });

            if (existingRows && existingRows.length > 0) {
                // Same dealer code aur schedular type already exist karta hai -> Use update karein
                const existingUtd = existingRows[0].UTD;
                await sequelize.query(`
                    UPDATE DLR_SCH SET
                        Forw_Mnth = :forwMnth,
                        Export_Type = 1
                    WHERE UTD = :existingUtd
                `, {
                    replacements: { existingUtd, forwMnth }
                });
                updatedCount++;
                if (utd && Number(utd) === Number(existingUtd)) {
                    consumedUtd = true;
                }
            } else if (utd && !consumedUtd && i === 0) {
                // User edit mode me hai aur dealer code ya schedular type change kar diya hai jo pehle se exist nahi karta
                await sequelize.query(`
                    UPDATE DLR_SCH SET
                        Dlr_Id = :dlrId,
                        Sch_Type = :schType,
                        Forw_Mnth = :forwMnth,
                        Export_Type = 1
                    WHERE UTD = :utd
                `, {
                    replacements: { utd, dlrId: singleDlr, schType, forwMnth }
                });
                consumedUtd = true;
                updatedCount++;
            } else {
                // Nayi entry create karein
                await sequelize.query(`
                    INSERT INTO DLR_SCH (
                        Dlr_Id,
                        Sch_Type,
                        Forw_Mnth,
                        Export_Type
                    ) VALUES (
                        :dlrId,
                        :schType,
                        :forwMnth,
                        1
                    )
                `, {
                    replacements: {
                        dlrId: singleDlr,
                        schType,
                        forwMnth
                    }
                });
                insertedCount++;
            }
        }

        const summaryParts = [];
        if (updatedCount > 0) summaryParts.push(`${updatedCount} schedule(s) updated`);
        if (insertedCount > 0) summaryParts.push(`${insertedCount} schedule(s) created`);

        return res.status(200).json({
            success: true,
            message: summaryParts.join(", ") || "Dealer schedule saved successfully",
            updatedCount,
            insertedCount
        });
    } catch (error) {
        console.error("Error in saveDlrSch:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to save dealer schedule",
            error: error.message
        });
    }
};

// API 8: DLR_SCH se saved dealer schedules fetch karne ke liye (Active < 3 aur Inactive = 33)
const getDlrSchList = async (req, res) => {
    try {
        const sequelize = await dbname(req, dealerSchedularCompCode);


        if (!sequelize) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed for DBCON"
            });
        }

        const [rows] = await sequelize.query(`
            SELECT 
                UTD,
                Dlr_Id,
                Sch_Type,
                Forw_Mnth,
                sch_leave_type,
                ISNULL(Export_Type, 1) AS Export_Type,
                CASE 
                    WHEN Export_Type = 33 THEN 'Inactive'
                    ELSE 'Active'
                END AS Status_Label
            FROM DLR_SCH
            WHERE ISNULL(Export_Type, 0) < 3 OR Export_Type = 33
            ORDER BY UTD DESC
        `);

        return res.status(200).json({
            success: true,
            total: rows.length,
            data: rows
        });
    } catch (error) {
        console.error("Error in getDlrSchList:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to fetch dealer schedules",
            error: error.message
        });
    }
};

// API 9: DLR_SCH Active / Inactive Status Toggle (Export_Type 33 = Inactive, Export_Type 1 = Active)
const toggleDlrSchStatus = async (req, res) => {
    try {
        const sequelize = await dbname(req, dealerSchedularCompCode);


        if (!sequelize) {
            return res.status(500).json({
                success: false,
                message: "Database connection failed for DBCON"
            });
        }

        const utd = req.body?.UTD || req.body?.utd;
        if (!utd) {
            return res.status(400).json({
                success: false,
                message: "UTD is required"
            });
        }

        const currentExportType = req.body?.Export_Type ?? req.body?.exportType;
        const newExportType = Number(currentExportType) === 33 ? 1 : 33;

        await sequelize.query(`
            UPDATE DLR_SCH 
            SET Export_Type = :newExportType
            WHERE UTD = :utd
        `, {
            replacements: { utd, newExportType }
        });

        return res.status(200).json({
            success: true,
            message: newExportType === 33 ? "Dealer schedule deactivated successfully" : "Dealer schedule activated successfully",
            newExportType
        });
    } catch (error) {
        console.error("Error in toggleDlrSchStatus:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to toggle dealer schedule status",
            error: error.message
        });
    }
};

module.exports = {
    getScheduleTypes,
    getDealersByScheduleType,
    getDlrSchDetails,
    dealer: getDlrSchDetails,
    getDlrSchColumnsAndData: getDlrSchDetails,
    saveScheduleConfig,
    getScheduleConfigs,
    toggleScheduleStatus,
    deleteScheduleConfig,
    saveDlrSch,
    getDlrSchList,
    toggleDlrSchStatus
};