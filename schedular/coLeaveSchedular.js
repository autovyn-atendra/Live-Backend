const fs = require("fs");
const path = require("path");
const moment = require("moment");
const { dbname } = require("../utils/dbconfig");
const SchedulerLogger = require("../utils/schedulerLogger");

/**
 * Append log entry into daily TXT file in scheduler_logs/
 */
function writeDailySchedulerLog(logData) {
  try {
    const today = new Date().toISOString().split("T")[0];
    const logDir = path.join(__dirname, "../scheduler_logs");

    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    const filePath = path.join(logDir, `${today}.txt`);
    fs.appendFileSync(filePath, JSON.stringify(logData) + "\n");
  } catch (err) {
    console.error("TXT log failed:", err.message);
  }
}

/**
 * Fetch Custom Month & Year from Misc_Mst (Misc_Type = 25)
 * Fallback to standard calendar month & year if not configured.
 */
async function getCustomMonthDynamic(sequelize, date, transaction = null) {
  if (!date) {
    throw new Error("Date is required for getCustomMonthDynamic");
  }
  const d = new Date(date);
  if (isNaN(d.getTime())) {
    throw new Error(`Invalid date received: ${date}`);
  }
  const formattedDate = d.toISOString().split("T")[0];
  const query = `
    SELECT Misc_Code, Misc_Dtl1, Misc_Dtl2
    FROM Misc_Mst
    WHERE Misc_Type = 25
      AND TRY_CONVERT(DATE, Misc_Dtl1, 103) <= :date
      AND TRY_CONVERT(DATE, Misc_Dtl2, 103) >= :date
  `;
  const [rows] = await sequelize.query(query, {
    replacements: { date: formattedDate },
    transaction,
  });

  if (rows.length > 0) {
    const row = rows[0];
    const customMonth = parseInt(row.Misc_Code, 10);
    const parts = (row.Misc_Dtl2 || "").split("/");
    const customYear = parts.length === 3 ? parseInt(parts[2], 10) : d.getFullYear();
    return { customMonth, customYear };
  } else {
    return {
      customMonth: d.getMonth() + 1,
      customYear: d.getFullYear(),
    };
  }
}

/**
 * Recalculate and cascade forward the closing balance (Cl_Bal) for subsequent months in Leave_BAL
 */
async function recalcNextMonths(sequelize, empCode, startMonth, startYear, transaction) {
  let m = Number(startMonth);
  let y = Number(startYear);

  while (true) {
    // Current month closing balance
    const [current] = await sequelize.query(
      `
      SELECT Cl_Bal
      FROM Leave_BAL
      WHERE Emp_Code = :empCode
        AND Leave_Type = '9'
        AND Leave_Mnth = :m
        AND Leave_Yr = :y
      `,
      { replacements: { empCode, m, y }, transaction }
    );

    if (!current.length) {
      break;
    }

    const prevClosing = Number(current[0].Cl_Bal || 0);

    // Next month calculation
    let nextM = m + 1;
    let nextY = y;
    if (nextM > 12) {
      nextM = 1;
      nextY++;
    }

    // Check if next month row exists in Leave_BAL
    const [nextRows] = await sequelize.query(
      `
      SELECT Op_Bal, Gen_Lev, Avail_Lev
      FROM Leave_BAL
      WHERE Emp_Code = :empCode
        AND Leave_Type = '9'
        AND Leave_Mnth = :nextM
        AND Leave_Yr = :nextY
      `,
      { replacements: { empCode, nextM, nextY }, transaction }
    );

    if (!nextRows.length) {
      break; // End of chain
    }

    const gen = Number(nextRows[0].Gen_Lev || 0);
    const avail = Number(nextRows[0].Avail_Lev || 0);
    const newClosing = prevClosing + gen - avail;

    // Update opening & closing of the next month
    await sequelize.query(
      `
      UPDATE Leave_BAL
      SET Op_Bal = :prevClosing,
          Cl_Bal = :newClosing
      WHERE Emp_Code = :empCode
        AND Leave_Type = '9'
        AND Leave_Mnth = :nextM
        AND Leave_Yr = :nextY
      `,
      { replacements: { prevClosing, newClosing, empCode, nextM, nextY }, transaction }
    );

    m = nextM;
    y = nextY;
  }
}

/**
 * Core Schedular: Automatically Raises & Approves Eligible Comp-Offs (CO)
 * and directly adds them into the employee's Leave Balance (Leave_Type = '9').
 *
 * Supports:
 * 1) Express Route: (req, res) -> GET/POST /mobile/runAutoCompOffScheduler
 * 2) Direct / Cron Invocation: (singleCompCode, targetDateOrOptions)
 */
async function runAutoCompOffScheduler(param1 = null, param2 = null) {
  const isExpress = !!(param1 && typeof param1 === "object" && param1.headers && param2 && typeof param2.send === "function");
  const req = isExpress ? param1 : null;
  const res = isExpress ? param2 : null;

  // Single company override (from query / headers / param)
  const singleCompCode = isExpress
    ? (req.query?.compcode || req.headers?.compcode || null)
    : (typeof param1 === "string" ? param1 : null);

  // Date Handling: Support single date or dateFrom & dateTo (default: Yesterday)
  let dateFromStr;
  let dateToStr;

  if (isExpress) {
    if (req.query?.dateFrom && req.query?.dateTo) {
      dateFromStr = moment(req.query.dateFrom).format("YYYY-MM-DD");
      dateToStr = moment(req.query.dateTo).format("YYYY-MM-DD");
    } else if (req.query?.date) {
      dateFromStr = moment(req.query.date).format("YYYY-MM-DD");
      dateToStr = dateFromStr;
    } else {
      // Default: Process yesterday's attendance (when punches are fully recorded)
      dateFromStr = moment().subtract(1, "days").format("YYYY-MM-DD");
      dateToStr = dateFromStr;
    }
  } else {
    if (param2 && typeof param2 === "object" && param2.dateFrom && param2.dateTo) {
      dateFromStr = moment(param2.dateFrom).format("YYYY-MM-DD");
      dateToStr = moment(param2.dateTo).format("YYYY-MM-DD");
    } else if (param2 && typeof param2 === "string") {
      dateFromStr = moment(param2).format("YYYY-MM-DD");
      dateToStr = dateFromStr;
    } else {
      dateFromStr = moment().subtract(1, "days").format("YYYY-MM-DD");
      dateToStr = dateFromStr;
    }
  }

  console.log("⚡ [CO-SCHEDULER] Starting Auto Comp-Off Generation...", {
    singleCompCode,
    dateFromStr,
    dateToStr,
    isExpress,
  });

  const executionSummary = {
    dealersProcessed: 0,
    totalEligibleFound: 0,
    coCreatedAndApproved: 0,
    skippedAlreadyExists: 0,
    leaveBalUpdated: 0,
    details: [],
    errors: [],
  };

  let sequelize1;
  try {
    // 1. Connect to Master DB (DBCON) to determine active dealers
    sequelize1 = await dbname(
      { query: "", headers: { compcode: "DBCON", name: "schedualer" } },
      "DBCON"
    );

    let Dlr_data = [];

    Dlr_data = [{ Dlr_Id: 'devteam' }];

    if (singleCompCode) {
      Dlr_data = [{ Dlr_Id: singleCompCode }];
    } else {
      // Check DLR_SCH for 'Co-Leave-Auto' OR 'compoffpolicy'
      [Dlr_data] = await sequelize1.query(
        `SELECT DISTINCT Dlr_Id 
         FROM DLR_SCH 
         WHERE SCH_TYPE IN ('Co-Leave-Auto', 'compoffpolicy', 'Auto-Comp-Off') 
           AND export_type < 3`
      );

      // Fallback: If no mapping found in DLR_SCH, check active dealer companies
      if (!Dlr_data || !Dlr_data.length) {
        console.log("ℹ️ No specific DLR_SCH entry found. Querying distinct active dealers from DLR_SCH...");
        [Dlr_data] = await sequelize1.query(
          `SELECT DISTINCT Dlr_Id FROM DLR_SCH WHERE export_type < 3`
        );
      }
    }

    if (!Dlr_data || !Dlr_data.length) {
      console.log("ℹ️ No dealers found to process for Auto Comp-Off.");
      if (isExpress) {
        return res.status(200).json({
          success: true,
          message: "No active dealers found to process",
          summary: executionSummary,
        });
      }
      return executionSummary;
    }

    // 2. Loop through each dealership
    for (const dealer of Dlr_data) {
      const compcode = dealer.Dlr_Id;
      executionSummary.dealersProcessed++;
      const logger = new SchedulerLogger(sequelize1, "Co-Leave-Auto", compcode);

      let sequelize;
      try {
        sequelize = await dbname(
          { query: "", headers: { compcode, name: "schedualer" } },
          compcode
        );
     
        // Fetch company specific Comp-Off configuration
        const [keyRows] = await sequelize.query(
          `SELECT CO_FULL_HOUR, CO_HALF_HOURS, laps_days FROM COMP_KEYDATA`
        );
        const keyData = keyRows?.[0] || {};
        const fullHour = keyData.CO_FULL_HOUR ? parseFloat(keyData.CO_FULL_HOUR) : null;
        const halfHour = keyData.CO_HALF_HOURS ? parseFloat(keyData.CO_HALF_HOURS) : null;
        const fullHourDefined = fullHour && fullHour > 0;
        const halfHourDefined = halfHour && halfHour > 0;

        const compPrefix = compcode.toLowerCase().split("-")[0];

        // SQL expression to convert decimal hours (e.g. 8.30) to total minutes
        const toMinSql = (val) =>
          `(FLOOR(${val}) * 60 + ((${val} - FLOOR(${val})) * 100))`;
        const workedMin = toMinSql("a.HoursWorked");

        // Build dynamic SQL CASE for CO Type and Value
        let coValueCaseSql = "1";
        let coTypeCaseSql = "'Full'";
        let whereMinFilter = "a.HoursWorked >= 4"; // Minimum threshold

        if (fullHourDefined) {
          const fullMin = toMinSql(fullHour);
          const halfMin = halfHourDefined ? toMinSql(halfHour) : null;

          if (halfHourDefined) {
            coValueCaseSql = `CASE WHEN ${workedMin} >= ${fullMin} THEN 1 WHEN ${workedMin} >= ${halfMin} THEN 0.5 ELSE 0 END`;
            coTypeCaseSql = `CASE WHEN ${workedMin} >= ${fullMin} THEN 'Full' WHEN ${workedMin} >= ${halfMin} THEN 'Half' ELSE '' END`;
            whereMinFilter = `${workedMin} >= ${halfMin}`;
          } else {
            coValueCaseSql = `CASE WHEN ${workedMin} >= ${fullMin} THEN 1 ELSE 0 END`;
            coTypeCaseSql = `CASE WHEN ${workedMin} >= ${fullMin} THEN 'Full' ELSE '' END`;
            whereMinFilter = `${workedMin} >= ${fullMin}`;
          }
        } else if (compPrefix === "mltest" || compPrefix === "mlapl") {
          coValueCaseSql = "1";
          coTypeCaseSql = "'Full'";
          whereMinFilter = "a.HoursWorked >= 9";
        } else {
          // Fallback based on Shift duration
          whereMinFilter = "a.HoursWorked >= 4";
          coValueCaseSql = `
            CASE 
              WHEN a.ShiftStartTime IS NOT NULL AND a.ShiftEndTime IS NOT NULL AND a.ShiftEndTime > a.ShiftStartTime
               AND (FLOOR(a.HoursWorked)*60 + ((a.HoursWorked - FLOOR(a.HoursWorked))*100)) >= ((FLOOR(a.ShiftEndTime)*60 + ((a.ShiftEndTime - FLOOR(a.ShiftEndTime))*100)) - (FLOOR(a.ShiftStartTime)*60 + ((a.ShiftStartTime - FLOOR(a.ShiftStartTime))*100))) THEN 1
              WHEN a.ShiftStartTime IS NOT NULL AND a.ShiftEndTime IS NOT NULL AND a.ShiftEndTime > a.ShiftStartTime
               AND (FLOOR(a.HoursWorked)*60 + ((a.HoursWorked - FLOOR(a.HoursWorked))*100)) >= (((FLOOR(a.ShiftEndTime)*60 + ((a.ShiftEndTime - FLOOR(a.ShiftEndTime))*100)) - (FLOOR(a.ShiftStartTime)*60 + ((a.ShiftStartTime - FLOOR(a.ShiftStartTime))*100))) / 2) THEN 0.5
              WHEN a.HoursWorked >= 8 THEN 1
              WHEN a.HoursWorked >= 4 THEN 0.5
              ELSE 0
            END
          `;
          coTypeCaseSql = `
            CASE 
              WHEN (${coValueCaseSql}) = 1 THEN 'Full'
              WHEN (${coValueCaseSql}) = 0.5 THEN 'Half'
              ELSE ''
            END
          `;
        }

        // Query eligible employees who worked on WeekOff/Holiday within the date range
        const eligibleQuery = `
          SELECT 
            a.Emp_Code,
            CAST(a.DateOffice AS DATE) AS DateOffice,
            a.HoursWorked,
            a.status AS AttendanceStatus,
            ${coValueCaseSql} AS coValue,
            ${coTypeCaseSql} AS coType
          FROM attendancetable a
          INNER JOIN EMPLOYEEMASTER e 
            ON e.EMPCODE = a.Emp_Code 
           AND e.export_type < 3 
           AND (e.LASTWOR_DATE IS NULL OR e.LASTWOR_DATE >= a.DateOffice)
          WHERE a.status IN ('WO', 'H', 'WO-A', 'WOP', 'HP')
            AND a.HoursWorked IS NOT NULL
            AND ${whereMinFilter}
            AND CAST(a.DateOffice AS DATE) BETWEEN CAST(:dateFromStr AS DATE) AND CAST(:dateToStr AS DATE)
        `;

        const [eligibleList] = await sequelize.query(eligibleQuery, {
          replacements: { dateFromStr, dateToStr },
        });

        if (!eligibleList || !eligibleList.length) {
          console.log(`ℹ️ [${compcode}] No eligible WeekOff/Holiday attendance found for dates ${dateFromStr} to ${dateToStr}.`);
          logger.addSkip(1);
          continue;
        }

        executionSummary.totalEligibleFound += eligibleList.length;
        console.log(`🔍 [${compcode}] Found ${eligibleList.length} eligible attendance records.`);

        // 3. Process each eligible attendance record
        for (const record of eligibleList) {
          const empCode = String(record.Emp_Code || "").trim();
          const attDate = moment(record.DateOffice).format("YYYY-MM-DD");
          const coVal = parseFloat(record.coValue);
          const coType = record.coType || (coVal === 1 ? "Full" : "Half");

          if (!empCode || !coVal || coVal <= 0) {
            continue;
          }

          // Company restriction check (e.g. mlapl rule)
          if ((compPrefix === "mlapl" || compPrefix === "mahatestt") && attDate < "2025-10-26") {
            continue;
          }

          // Check if Comp-Off already exists in COMP_OFF_DTL for this employee on this date
          const [existCheck] = await sequelize.query(
            `
            SELECT COUNT(*) AS cnt 
            FROM COMP_OFF_DTL 
            WHERE EMPCODE = :empCode 
              AND CAST([DATE] AS DATE) = CAST(:attDate AS DATE) 
              AND export_type < 3
            `,
            { replacements: { empCode, attDate } }
          );

          if (existCheck[0]?.cnt > 0) {
            executionSummary.skippedAlreadyExists++;
            continue; // Already raised or approved, skip to prevent double crediting
          }

          // Start Transaction for atomic Auto-Raise + Auto-Approve + Leave_BAL Credit
          const transaction = await sequelize.transaction();
          try {
            // Step 1: Insert into COMP_OFF_DTL with Approved Status (APPR_STAT = 1)
            const insertCompOffSql = `
              INSERT INTO [dbo].[COMP_OFF_DTL]
              (
                EMPCODE, [DATE], CO_TYPE, CO_VAL,
                LAPS_VAL, CO_AVAILED, CO_BAL,
                APPR_BY, APPR_STAT, APPR_DATE, APPR_REM,
                Appr_1_Stat, Appr_1_date, Appr_1_By, Appr_1_Rem,
                Appr_2_Stat, Appr_2_date, Appr_2_By, Appr_2_Rem,
                Appr_3_Stat, Appr_3_date, Appr_3_By, Appr_3_Rem,
                REJ_BY, REJ_STAT, REJ_DATE, REJ_REM,
                Created_By, Created_At, export_type
              )
              VALUES
              (
                :empCode, :attDate, '9', :coVal,
                0, 0, :coVal,
                'AUTO_SCHEDULER', '1', GETDATE(), 'Auto Approved by Schedular',
                1, GETDATE(), 'AUTO_SCHEDULER', 'Auto Approved by System',
                1, GETDATE(), 'AUTO_SCHEDULER', 'Auto Approved by System',
                1, GETDATE(), 'AUTO_SCHEDULER', 'Auto Approved by System',
                NULL, '0', NULL, NULL,
                'AUTO_SCHEDULER', GETDATE(), 1
              )
            `;

            await sequelize.query(insertCompOffSql, {
              replacements: { empCode, attDate, coVal },
              transaction,
            });

            // Step 2: Insert into GLB_LEAVE_BAL (Ledger audit row)
            if (compPrefix === "mlapl" || compPrefix === "mltest" || compPrefix === "mahatestt") {
              await sequelize.query(
                `
                INSERT INTO dbo.GLB_LEAVE_BAL
                (EMPCODE, DATEOFFICE, LEAVE_TYPE, LEAVE_VAL, TRAN_TYPE, CREATED_AT, CREATED_BY)
                VALUES (:empCode, :attDate, 9, :coVal, 1, GETDATE(), 'AUTO_SCHEDULER')
                `,
                { replacements: { empCode, attDate, coVal }, transaction }
              );
            }

            // Step 3: Determine Custom Month & Year for Leave_BAL
            const { customMonth, customYear } = await getCustomMonthDynamic(sequelize, attDate, transaction);

            // Step 4: Ensure row exists in Leave_BAL for Leave_Type = '9'
            const [leaveBalRows] = await sequelize.query(
              `
              SELECT Op_Bal, Gen_Lev, Avail_Lev, Cl_Bal
              FROM Leave_BAL
              WHERE Emp_Code = :empCode 
                AND Leave_Type = '9'
                AND Leave_Mnth = :customMonth 
                AND Leave_Yr = :customYear
              `,
              { replacements: { empCode, customMonth, customYear }, transaction }
            );

            if (leaveBalRows.length > 0) {
              // Existing row -> Add generated leave to Gen_Lev & update Cl_Bal
              const opBal = parseFloat(leaveBalRows[0].Op_Bal) || 0;
              const curGen = parseFloat(leaveBalRows[0].Gen_Lev) || 0;
              const avail = parseFloat(leaveBalRows[0].Avail_Lev) || 0;

              const newGenLev = curGen + coVal;
              const newClBal = opBal + newGenLev - avail;

              await sequelize.query(
                `
                UPDATE Leave_BAL
                SET Gen_Lev = :newGenLev,
                    Cl_Bal = :newClBal
                WHERE Emp_Code = :empCode 
                  AND Leave_Type = '9'
                  AND Leave_Mnth = :customMonth 
                  AND Leave_Yr = :customYear
                `,
                { replacements: { newGenLev, newClBal, empCode, customMonth, customYear }, transaction }
              );
            } else {
              // New row -> Find previous month's closing balance as opening balance
              const [prevBalRow] = await sequelize.query(
                `
                SELECT TOP 1 Cl_Bal
                FROM Leave_BAL
                WHERE Emp_Code = :empCode 
                  AND Leave_Type = '9'
                ORDER BY Leave_Yr DESC, Leave_Mnth DESC
                `,
                { replacements: { empCode }, transaction }
              );

              const opBal = prevBalRow.length ? (parseFloat(prevBalRow[0].Cl_Bal) || 0) : 0;
              const newClBal = opBal + coVal;

              await sequelize.query(
                `
                INSERT INTO Leave_BAL
                (Emp_Code, Leave_Type, Leave_Mnth, Leave_Yr, Op_Bal, Gen_Lev, Avail_Lev, Cl_Bal)
                VALUES
                (:empCode, '9', :customMonth, :customYear, :opBal, :coVal, 0, :newClBal)
                `,
                { replacements: { empCode, customMonth, customYear, opBal, coVal, newClBal }, transaction }
              );
            }

            // Step 5: Recalculate forward months in Leave_BAL chain
            await recalcNextMonths(sequelize, empCode, customMonth, customYear, transaction);

            // Commit transaction
            await transaction.commit();

            executionSummary.coCreatedAndApproved++;
            executionSummary.leaveBalUpdated++;
            logger.addImpact("COMP_OFF_AUTO_APPROVED", empCode, 1);

            executionSummary.details.push({
              dealer: compcode,
              empCode,
              date: attDate,
              coValue: coVal,
              coType,
              month: customMonth,
              year: customYear,
              status: "SUCCESS_AUTO_CREDITED",
            });
          } catch (rowErr) {
            if (transaction && !transaction.finished) {
              await transaction.rollback();
            }
            logger.setError(rowErr);
            console.error(`❌ [${compcode}] Failed to auto-credit CO for ${empCode} on ${attDate}:`, rowErr.message);
            executionSummary.errors.push({
              dealer: compcode,
              empCode,
              date: attDate,
              error: rowErr.message,
            });
          }
        }
      } catch (dealerErr) {
        logger.setError(dealerErr);
        executionSummary.errors.push({ dealer: compcode, error: dealerErr.message });
        console.error(`❌ Error processing dealer ${compcode}:`, dealerErr.message);
      } finally {
        if (sequelize) {
          try {
            await sequelize.close();
          } catch (_) {}
        }
      }

      // Save logger metrics for this dealer
      try {
        await logger.save();
        writeDailySchedulerLog(logger.toJSON());
      } catch (logErr) {
        console.error("Logger save failed:", logErr.message);
      }
    }
  } catch (globalErr) {
    executionSummary.errors.push({ global: globalErr.message });
    console.error("Global Auto-Comp-Off scheduler error:", globalErr.message);
    if (isExpress) {
      return res.status(500).json({
        success: false,
        message: "Failed to run Auto Comp-Off scheduler",
        error: globalErr.message,
        summary: executionSummary,
      });
    }
  } finally {
    if (sequelize1) {
      try {
        await sequelize1.close();
      } catch (_) {}
    }
  }

  console.log("✅ [CO-SCHEDULER] Auto Comp-Off Execution Summary:", {
    dealersProcessed: executionSummary.dealersProcessed,
    totalEligibleFound: executionSummary.totalEligibleFound,
    coCreatedAndApproved: executionSummary.coCreatedAndApproved,
    skippedAlreadyExists: executionSummary.skippedAlreadyExists,
    errorsCount: executionSummary.errors.length,
  });

  if (isExpress) {
    return res.status(200).json({
      success: true,
      message: "Auto Comp-Off scheduler executed successfully",
      summary: executionSummary,
    });
  }

  return executionSummary;
}

module.exports = {
  runAutoCompOffScheduler,
};
