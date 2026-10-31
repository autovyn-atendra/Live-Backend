const { Sequelize, DataTypes, literal } = require("sequelize");
const { dbname } = require("../utils/dbconfig");
const axios = require("axios");
const nodemailer = require('nodemailer');
const { SendWhatsAppMessgae, SendWhatsAppMessgaeOtp } = require("./user");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const xlsx = require("xlsx");
const ExcelJS = require("exceljs");
require("dotenv").config();



exports.getDesignation = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const [Designation] = await sequelize.query(`
      select
        Misc_Code as value,
        Misc_Name as label
      from Misc_Mst
      where Misc_Type = 95
        and export_type < 3
    `);

    return res.status(200).send({ Status: true, data: Designation });

  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });

  } finally {
    await sequelize?.close();
  }
};

exports.saveKpiMaster = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const DESIGNATION = req.body?.Designation;
  const DATA = req.body?.Data;
  const Created_By = req.body?.Created_By || req.headers?.name || null;

  // ✅ NEW
  const REQ_FREQUENCY = req.body?.Frequency;

  if (!DESIGNATION) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Designation is required" });
  }

  const normalizeText = (v) => (v ?? "").toString().trim().replace(/\s+/g, " ");
  const normalizeFreq = (v) => normalizeText(v).toUpperCase();

  const ALLOWED_FREQ = new Set(["WEEKLY", "MONTHLY", "QUARTERLY", "HALF_YEARLY", "YEARLY"]);

  let t;
  try {
    // ================= SAVE MODE =================
    if (Array.isArray(DATA)) {
      const freq = normalizeFreq(REQ_FREQUENCY);

      if (!freq) {
        await sequelize?.close();
        return res.status(400).send({ Status: false, Message: "Frequency is required" });
      }
      if (!ALLOWED_FREQ.has(freq)) {
        await sequelize?.close();
        return res.status(400).send({
          Status: false,
          Message: `Invalid Frequency. Allowed: ${Array.from(ALLOWED_FREQ).join(", ")}`,
        });
      }

      const incoming = DATA.map((row, idx) => ({
        utd: Number.isFinite(parseInt(row?.utd, 10)) ? parseInt(row?.utd, 10) : null,
        seq: Number.isFinite(parseInt(row?.seq, 10)) ? parseInt(row?.seq, 10) : idx + 1,
        kpi: normalizeText(row?.kpi),
        description: normalizeText(row?.description || ""),
        points: Number.isFinite(parseInt(row?.points, 10)) ? parseInt(row?.points, 10) : 0,
        level: Number.isFinite(parseInt(row?.level, 10)) ? parseInt(row?.level, 10) : null,

        // ✅ force same frequency for all rows from request
        frequency: freq,
        kraDeductionApplicable: row?.kraDeductionApplicable ? 1 : 0,       // ✅ Ye
        kraPointDeduction: Number.isFinite(parseInt(row?.kraPointDeduction, 10))
          ? parseInt(row?.kraPointDeduction, 10)
          : null,
      }));

      // Level validation (only 1/2)
      for (const r of incoming) {
        if (!(r.level === 1 || r.level === 2)) {
          await sequelize?.close();
          return res.status(400).send({
            Status: false,
            Message: `Invalid Level in SEQ ${r.seq}. Allowed: 1 (Senior Executive), 2 (Top Management)`,
          });
        }
      }

      // duplicate SEQ validation
      const seqList = incoming.map((x) => x.seq).filter(Number.isFinite);
      const dupSeq = seqList.filter((s, i) => seqList.indexOf(s) !== i);
      if (dupSeq.length) {
        await sequelize?.close();
        return res.status(400).send({
          Status: false,
          Message: `Duplicate SEQ found in payload: ${[...new Set(dupSeq)].join(", ")}`,
        });
      }

      // duplicate UTD validation
      const utdList = incoming.map((x) => x.utd).filter((x) => Number.isFinite(x));
      const dupUtd = utdList.filter((u, i) => utdList.indexOf(u) !== i);
      if (dupUtd.length) {
        await sequelize?.close();
        return res.status(400).send({
          Status: false,
          Message: `Duplicate UTD found in payload: ${[...new Set(dupUtd)].join(", ")}`,
        });
      }

      t = await sequelize.transaction();

      const [existing] = await sequelize.query(
        `
          select UTD, SEQ, KRI_NAME, DESCRIPTION, POINTS, [LEVEL], FREQUENCY,
          KRA_POINT_DEDUCTION, KRA_DEDUCTION_APPLICABLE
          from KPI_MST
          where DESIGNATION = :DESIGNATION
            and isnull(Export_Type,1) = 1
        `,
        {
          replacements: { DESIGNATION: parseInt(DESIGNATION, 10) },
          transaction: t,
        }
      );

      const existingByUtd = new Map((existing || []).map((r) => [parseInt(r.UTD, 10), r]));
      const incomingUtdSet = new Set(incoming.filter((x) => x.utd).map((x) => x.utd));

      const utdToSoftDelete = [];
      const rowsToInsert = [];

      for (const row of incoming) {
        if (!row.utd) {
          rowsToInsert.push(row);
          continue;
        }

        const ex = existingByUtd.get(row.utd);

        if (!ex) {
          rowsToInsert.push({ ...row, utd: null });
          continue;
        }

        const exSeq = parseInt(ex.SEQ, 10);
        const exName = normalizeText(ex.KRI_NAME);
        const exDescription = normalizeText(ex.DESCRIPTION || "");
        const exPoints = Number.isFinite(parseInt(ex.POINTS, 10)) ? parseInt(ex.POINTS, 10) : 0;
        const exLevel = Number.isFinite(parseInt(ex.LEVEL, 10)) ? parseInt(ex.LEVEL, 10) : null;
        const exFreq = normalizeFreq(ex.FREQUENCY || "");

        // ✅ NEW
        const exDedApplicable = parseInt(ex.KRA_DEDUCTION_APPLICABLE, 10) || 0;
        const exDedValue = Number.isFinite(parseInt(ex.KRA_POINT_DEDUCTION, 10))
          ? parseInt(ex.KRA_POINT_DEDUCTION, 10)
          : null;

        const changed =
          exSeq !== row.seq ||
          exName !== row.kpi ||
          exDescription !== row.description ||
          exPoints !== row.points ||
          exLevel !== row.level ||
          exFreq !== row.frequency ||
          exDedApplicable !== row.kraDeductionApplicable ||    // ✅ NEW
          exDedValue !== row.kraPointDeduction;

        if (changed) {
          utdToSoftDelete.push(row.utd);
          rowsToInsert.push({ ...row, utd: null });
        }
      }

      // existing missing in incoming => soft delete
      for (const ex of existing || []) {
        const exUtd = parseInt(ex.UTD, 10);
        if (!incomingUtdSet.has(exUtd)) utdToSoftDelete.push(exUtd);
      }

      const uniqSoft = [...new Set(utdToSoftDelete)];

      if (uniqSoft.length > 0) {
        const rep = { DESIGNATION: parseInt(DESIGNATION, 10) };
        const inSql = uniqSoft
          .map((u, i) => {
            rep[`SD_${i}`] = u;
            return `:SD_${i}`;
          })
          .join(",");

        await sequelize.query(
          `
            update KPI_MST
            set Export_Type = 33
            where DESIGNATION = :DESIGNATION
              and isnull(Export_Type,1) = 1
              and UTD in (${inSql})
          `,
          { replacements: rep, transaction: t }
        );
      }

      if (rowsToInsert.length > 0) {
        const replacements = {
          DESIGNATION: parseInt(DESIGNATION, 10),
          CREATED_BY: Created_By,
          EXPORT_TYPE: 1,
        };

        const valuesSql = rowsToInsert
          .map((row, i) => {
            replacements[`SEQ_${i}`] = row.seq;
            replacements[`KRI_${i}`] = row.kpi;
            replacements[`DESC_${i}`] = row.description;
            replacements[`POINTS_${i}`] = row.points;
            replacements[`LEVEL_${i}`] = row.level;
            replacements[`FREQ_${i}`] = row.frequency;
            // ✅ NEW
            replacements[`DED_APPL_${i}`] = row.kraDeductionApplicable;
            replacements[`DED_VAL_${i}`] = row.kraPointDeduction;

            return `(:SEQ_${i}, :DESIGNATION, :KRI_${i}, :DESC_${i}, :POINTS_${i}, :LEVEL_${i}, :FREQ_${i},:DED_APPL_${i}, :DED_VAL_${i}, :CREATED_BY, :EXPORT_TYPE)`;
          })
          .join(", ");

        await sequelize.query(
          `
            insert into KPI_MST (SEQ, DESIGNATION, KRI_NAME, DESCRIPTION, POINTS, [LEVEL], FREQUENCY,
            KRA_DEDUCTION_APPLICABLE, KRA_POINT_DEDUCTION, 
             Created_By, Export_Type)
            values ${valuesSql}
          `,
          { replacements, transaction: t }
        );
      }

      await t.commit();
    }

    // ================= LOAD MODE =================
    const [rows] = await sequelize.query(
      `
        select
          UTD as utd,
          SEQ as seq,
          KRI_NAME as kpi,
          DESCRIPTION as description,
          POINTS as points,
          [LEVEL] as level,
          FREQUENCY as frequency,
          KRA_POINT_DEDUCTION as kraPointDeduction,                          -- ✅ Ye
          KRA_DEDUCTION_APPLICABLE as kraDeductionApplicable  
        from KPI_MST
        where DESIGNATION = :DESIGNATION
          and isnull(Export_Type,1) = 1
        order by SEQ
      `,
      { replacements: { DESIGNATION: parseInt(DESIGNATION, 10) } }
    );

    return res.status(200).send({
      Status: true,
      message: Array.isArray(DATA) ? "KRA Master saved successfully" : "KRA Master loaded",
      data: rows,
    });
  } catch (e) {
    if (t) await t.rollback();
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};
exports.getKpiMasterFrequencyByDesignation = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const DESIGNATION = req.body?.Designation;

  if (!DESIGNATION) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Designation is required" });
  }

  try {
    const [rows] = await sequelize.query(
      `
      select distinct upper(ltrim(rtrim(isnull(FREQUENCY,'')))) as FREQUENCY
      from KPI_MST
      where DESIGNATION = :DESIGNATION
        and isnull(Export_Type,1) = 1
        and isnull(ltrim(rtrim(FREQUENCY)),'') <> ''
      `,
      { replacements: { DESIGNATION: parseInt(DESIGNATION, 10) } }
    );

    const freqs = (rows || [])
      .map((r) => String(r.FREQUENCY || "").trim().toUpperCase())
      .filter(Boolean);

    return res.status(200).send({
      Status: true,
      frequency: freqs[0] || "",
      multiple: freqs.length > 1,
      all: freqs,
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

exports.saveKpiReviewPointsUnified = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const DESIGNATION = req.body?.Designation;
  const YEAR = req.body?.Year;
  const MONTH = req.body?.Month;
  const FREQUENCY = req.body?.Frequency;
  const PERIOD_KEY = req.body?.PeriodKey;
  const LEVEL_TYPE = req.body?.LevelType;
  const DATA = req.body?.Data;
  const ACTION = req.body?.Action;
  const EMPCODE = req.body?.EMPCODE;
  const STATUS = req.body?.Status;
  const Approved_By = req.body?.Approved_By || req.headers?.name || null;
  const Overwrite_Other_Frequencies = !!req.body?.Overwrite_Other_Frequencies;
  const SendWhatsApp = req.body?.SendWhatsApp === true;
  const compcode = req.headers.compcode;

  console.log('🔵 API CALLED | Action:', ACTION, '| LevelType:', LEVEL_TYPE, '| SendWhatsApp:', SendWhatsApp);

  // ✅ Background task holder: response jaane ke baad chalega
  let bgTask = null;

  const normalizeText = (v) => (v ?? "").toString().trim().replace(/\s+/g, " ");

  const getEmployeeByCode = async (empcode) => {
    if (!empcode) return null;
    const [emp] = await sequelize.query(`
      SELECT EMPCODE, EMPFIRSTNAME, MOBILE_NO
      FROM EMPLOYEEMASTER WITH (NOLOCK)
      WHERE ISNULL(Export_Type, 0) < 3 and LASTWOR_DATE is null
      AND EMPCODE = :empcode
    `, {
      replacements: { empcode: String(empcode).trim() }
    });
    return emp.length > 0 ? emp[0] : null;
  };

  if (!DESIGNATION || !YEAR || !MONTH || !FREQUENCY) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Designation, Year, Month, Frequency are required" });
  }

  try {
    // ======================= LOAD MODE =======================
    if (ACTION === 'LOAD') {
      let whereClause = `DESIGNATION = :DESIGNATION and [YEAR] = :YEAR and [MONTH] = :MONTH and FREQUENCY = :FREQUENCY and isnull(Export_Type,1) = 1`;
      const replacements = { DESIGNATION: parseInt(DESIGNATION, 10), YEAR: parseInt(YEAR, 10), MONTH: parseInt(MONTH, 10), FREQUENCY: String(FREQUENCY) };

      if (PERIOD_KEY) {
        whereClause += ` and PERIOD_KEY = :PERIOD_KEY`;
        replacements.PERIOD_KEY = String(PERIOD_KEY);
      }
      if (LEVEL_TYPE && LEVEL_TYPE !== 'ALL') {
        whereClause += ` and LEVEL_TYPE = :LEVEL_TYPE`;
        replacements.LEVEL_TYPE = String(LEVEL_TYPE);
      }

      const [rows] = await sequelize.query(
        `select PERIOD_KEY, EMPCODE, KPI_SEQ, POINTS, REMARK, TOTAL, LEVEL_TYPE, APPROVAL_STATUS, AVERAGE_POINTS
         from KPI_REVIEW_POINTS where ${whereClause}
         order by PERIOD_KEY, LEVEL_TYPE, EMPCODE, KPI_SEQ`,
        { replacements }
      );

      return res.status(200).send({ Status: true, message: "Data loaded", data: rows });
    }

    // ======================= APPROVE =======================
    if (ACTION === 'APPROVE') {
      if (!EMPCODE || !PERIOD_KEY) {
        await sequelize?.close();
        return res.status(400).send({ Status: false, Message: "EMPCODE and PeriodKey required" });
      }

      const [levelCheck] = await sequelize.query(
        `SELECT
           SUM(CASE WHEN LEVEL_TYPE = 'L1' AND POINTS IS NOT NULL AND POINTS >= 0 THEN 1 ELSE 0 END) as L1_COUNT,
           SUM(CASE WHEN LEVEL_TYPE = 'L2' AND POINTS IS NOT NULL AND POINTS >= 0 THEN 1 ELSE 0 END) as L2_COUNT
         FROM KPI_REVIEW_POINTS
         WHERE DESIGNATION = :DESIGNATION
           AND [YEAR] = :YEAR
           AND [MONTH] = :MONTH
           AND FREQUENCY = :FREQUENCY
           AND PERIOD_KEY = :PERIOD_KEY
           AND EMPCODE = :EMPCODE
           AND LEVEL_TYPE IN ('L1','L2')
           AND isnull(Export_Type,1) = 1`,
        {
          replacements: {
            DESIGNATION: parseInt(DESIGNATION, 10),
            YEAR: parseInt(YEAR, 10),
            MONTH: parseInt(MONTH, 10),
            FREQUENCY: String(FREQUENCY),
            PERIOD_KEY: String(PERIOD_KEY),
            EMPCODE: String(EMPCODE)
          }
        }
      );

      const l1Count = parseInt(levelCheck?.[0]?.L1_COUNT || '0', 10);
      const l2Count = parseInt(levelCheck?.[0]?.L2_COUNT || '0', 10);

      if (l1Count === 0) {
        await sequelize?.close();
        return res.status(400).send({
          Status: false,
          Message: "Cannot approve: Level 1 points are missing. Level 1 review is compulsory."
        });
      }

      const hasLevel2 = l2Count > 0;

      await sequelize.query(
        `UPDATE KPI_REVIEW_POINTS
         SET APPROVAL_STATUS = 'APPROVED'
         WHERE DESIGNATION = :DESIGNATION
           AND [YEAR] = :YEAR
           AND [MONTH] = :MONTH
           AND FREQUENCY = :FREQUENCY
           AND PERIOD_KEY = :PERIOD_KEY
           AND EMPCODE = :EMPCODE
           AND LEVEL_TYPE IN ('L1','L2')
           AND isnull(Export_Type,1) = 1`,
        {
          replacements: {
            DESIGNATION: parseInt(DESIGNATION, 10),
            YEAR: parseInt(YEAR, 10),
            MONTH: parseInt(MONTH, 10),
            FREQUENCY: String(FREQUENCY),
            PERIOD_KEY: String(PERIOD_KEY),
            EMPCODE: String(EMPCODE)
          }
        }
      );

      const rep2 = {
        DESIGNATION2: parseInt(DESIGNATION, 10),
        YEAR2: parseInt(YEAR, 10),
        MONTH2: parseInt(MONTH, 10),
        FREQUENCY2: String(FREQUENCY),
        PERIOD_KEY2: String(PERIOD_KEY),
        EMPCODE2: String(EMPCODE)
      };

      if (hasLevel2) {
        await sequelize.query(
          `UPDATE KPI_REVIEW_POINTS
           SET AVERAGE_POINTS = (
             SELECT AVG(CAST(POINTS AS DECIMAL(10,2)))
             FROM KPI_REVIEW_POINTS t2
             WHERE t2.DESIGNATION = KPI_REVIEW_POINTS.DESIGNATION
               AND t2.[YEAR] = KPI_REVIEW_POINTS.[YEAR]
               AND t2.[MONTH] = KPI_REVIEW_POINTS.[MONTH]
               AND t2.FREQUENCY = KPI_REVIEW_POINTS.FREQUENCY
               AND t2.PERIOD_KEY = KPI_REVIEW_POINTS.PERIOD_KEY
               AND t2.EMPCODE = KPI_REVIEW_POINTS.EMPCODE
               AND t2.KPI_SEQ = KPI_REVIEW_POINTS.KPI_SEQ
               AND t2.LEVEL_TYPE IN ('L1','L2')
               AND isnull(t2.Export_Type,1) = 1
           )
           WHERE DESIGNATION = :DESIGNATION2
             AND [YEAR] = :YEAR2
             AND [MONTH] = :MONTH2
             AND FREQUENCY = :FREQUENCY2
             AND PERIOD_KEY = :PERIOD_KEY2
             AND EMPCODE = :EMPCODE2
             AND LEVEL_TYPE IN ('L1','L2')
             AND isnull(Export_Type,1) = 1`,
          { replacements: rep2 }
        );
      } else {
        await sequelize.query(
          `UPDATE KPI_REVIEW_POINTS
           SET AVERAGE_POINTS = (
             SELECT POINTS
             FROM KPI_REVIEW_POINTS t2
             WHERE t2.DESIGNATION = KPI_REVIEW_POINTS.DESIGNATION
               AND t2.[YEAR] = KPI_REVIEW_POINTS.[YEAR]
               AND t2.[MONTH] = KPI_REVIEW_POINTS.[MONTH]
               AND t2.FREQUENCY = KPI_REVIEW_POINTS.FREQUENCY
               AND t2.PERIOD_KEY = KPI_REVIEW_POINTS.PERIOD_KEY
               AND t2.EMPCODE = KPI_REVIEW_POINTS.EMPCODE
               AND t2.KPI_SEQ = KPI_REVIEW_POINTS.KPI_SEQ
               AND t2.LEVEL_TYPE = 'L1'
               AND isnull(t2.Export_Type,1) = 1
           )
           WHERE DESIGNATION = :DESIGNATION2
             AND [YEAR] = :YEAR2
             AND [MONTH] = :MONTH2
             AND FREQUENCY = :FREQUENCY2
             AND PERIOD_KEY = :PERIOD_KEY2
             AND EMPCODE = :EMPCODE2
             AND LEVEL_TYPE IN ('L1','L2')
             AND isnull(Export_Type,1) = 1`,
          { replacements: rep2 }
        );
      }

      // ✅ WhatsApp ab background mein (response block nahi hoga)
      if (SendWhatsApp) {
        bgTask = async () => {
          console.log('🟢 APPROVE WhatsApp - Start');
          try {
            const [empInfo] = await sequelize.query(`
              SELECT e.EMPCODE, e.MOBILE_NO, e.EMPFIRSTNAME, c.comp_name
              FROM EMPLOYEEMASTER e WITH (NOLOCK)
              CROSS JOIN (SELECT TOP 1 comp_name FROM comp_mst WITH (NOLOCK)) c
              WHERE e.EMPCODE = :EMPCODE
                AND e.LASTWOR_DATE IS NULL
                AND ISNULL(e.Export_Type, 0) < 3
            `, {
              replacements: { EMPCODE: String(EMPCODE) }
            });

            if (empInfo.length > 0 && empInfo[0].MOBILE_NO) {
              console.log('📱 SENDING to:', empInfo[0].EMPFIRSTNAME, empInfo[0].MOBILE_NO);

              const monthName = new Date(0, MONTH - 1).toLocaleString('en', { month: 'long' });
              const result = await SendWhatsAppMessgae(
                compcode,
                empInfo[0].MOBILE_NO,
                "kpi_approved_msg",
                [
                  { type: "text", text: empInfo[0].EMPFIRSTNAME || "Employee" },
                  { type: "text", text: monthName },
                  { type: "text", text: String(YEAR) },
                  { type: "text", text: empInfo[0].comp_name || "Company" }
                ]
              );
              console.log('✅ APPROVE WhatsApp SENT | Response:', result);
            } else {
              console.log('🔴 NO MOBILE for employee:', EMPCODE);
            }
          } catch (waErr) {
            console.log('🔴 APPROVE WhatsApp ERROR:', waErr.message);
          }
        };
      }

      return res.status(200).send({ Status: true, message: "APPROVED successfully" });
    }

    // ======================= EMPLOYEE VIEW =======================
    if (ACTION === 'EMPLOYEE_VIEW') {
      if (!EMPCODE) {
        await sequelize?.close();
        return res.status(400).send({ Status: false, Message: "EMPCODE required" });
      }

      const [rows] = await sequelize.query(
        `select PERIOD_KEY, EMPCODE, KPI_SEQ, POINTS, REMARK, TOTAL, LEVEL_TYPE, APPROVAL_STATUS, AVERAGE_POINTS
         from KPI_REVIEW_POINTS
         where DESIGNATION = :DESIGNATION and [YEAR] = :YEAR and [MONTH] = :MONTH
         and FREQUENCY = :FREQUENCY and EMPCODE = :EMPCODE and isnull(Export_Type,1) = 1
         and APPROVAL_STATUS = 'APPROVED'
         order by PERIOD_KEY, LEVEL_TYPE, KPI_SEQ`,
        {
          replacements: {
            DESIGNATION: parseInt(DESIGNATION, 10),
            YEAR: parseInt(YEAR, 10),
            MONTH: parseInt(MONTH, 10),
            FREQUENCY: String(FREQUENCY),
            EMPCODE: String(EMPCODE)
          }
        }
      );

      return res.status(200).send({ Status: true, message: "Employee data loaded", data: rows });
    }

    // ======================= SAVE MODE =======================
    if (!PERIOD_KEY || !LEVEL_TYPE) {
      await sequelize?.close();
      return res.status(400).send({ Status: false, Message: "PeriodKey and LevelType are required for SAVE" });
    }

    const baseRep = {
      DESIGNATION: parseInt(DESIGNATION, 10),
      YEAR: parseInt(YEAR, 10),
      MONTH: parseInt(MONTH, 10),
      FREQUENCY: String(FREQUENCY),
      PERIOD_KEY: String(PERIOD_KEY),
      LEVEL_TYPE: String(LEVEL_TYPE)
    };

    // ✅ Dono independent queries parallel (ek round-trip bachta hai)
    const [[allApprovedRows], [existing]] = await Promise.all([
      sequelize.query(
        `SELECT EMPCODE, KPI_SEQ
         FROM KPI_REVIEW_POINTS
         WHERE DESIGNATION = :DESIGNATION
           AND [YEAR] = :YEAR
           AND [MONTH] = :MONTH
           AND FREQUENCY = :FREQUENCY
           AND PERIOD_KEY = :PERIOD_KEY
           AND LEVEL_TYPE = :LEVEL_TYPE
           AND isnull(Export_Type,1) = 1
           AND APPROVAL_STATUS = 'APPROVED'`,
        { replacements: baseRep }
      ),
      sequelize.query(
        `select EMPCODE, KPI_SEQ, POINTS, REMARK, TOTAL from KPI_REVIEW_POINTS
         where DESIGNATION = :DESIGNATION and [YEAR] = :YEAR and [MONTH] = :MONTH
         and FREQUENCY = :FREQUENCY and PERIOD_KEY = :PERIOD_KEY and LEVEL_TYPE = :LEVEL_TYPE
         and isnull(Export_Type,1) = 1`,
        { replacements: baseRep }
      )
    ]);

    const approvedMap = new Map();
    for (const row of allApprovedRows || []) {
      const empcode = String(row.EMPCODE);
      if (!approvedMap.has(empcode)) approvedMap.set(empcode, new Set());
      approvedMap.get(empcode).add(parseInt(row.KPI_SEQ, 10));
    }

    const incomingRows = [];
    for (const empRow of (DATA || [])) {
      const empcode = (empRow?.EMPCODE ?? "").toString().trim();
      if (!empcode) continue;
      const scores = empRow?.scores || {};
      const total = empRow?.total === "" || empRow?.total === null || empRow?.total === undefined ? null : parseFloat(String(empRow.total));

      const approvedKpiSeqs = approvedMap.get(empcode) || new Set();

      for (const [kpiSeqStr, val] of Object.entries(scores)) {
        const kpiSeq = parseInt(String(kpiSeqStr), 10);
        if (!Number.isFinite(kpiSeq)) continue;
        if (approvedKpiSeqs.has(kpiSeq)) continue;

        const scoreObj = (typeof val === "object" && val !== null) ? val : {};
        const pointsStr = (scoreObj.points != null) ? String(scoreObj.points) : "";
        const remark = normalizeText(scoreObj.remark || "");

        if (pointsStr === "" || pointsStr === null || pointsStr === undefined) continue;
        const points = parseFloat(pointsStr);
        if (!Number.isFinite(points) || points < 0) continue;

        incomingRows.push({ empcode, kpiSeq, points, remark, total: Number.isFinite(total) ? total : null });
      }
    }

    const keyOf = (empcode, kpiSeq) => `${empcode}|${kpiSeq}`;
    const existingMap = new Map();
    for (const r of existing || []) existingMap.set(keyOf(String(r.EMPCODE), parseInt(r.KPI_SEQ, 10)), r);
    const incomingMap = new Map();
    for (const r of incomingRows) incomingMap.set(keyOf(r.empcode, r.kpiSeq), r);

    const keysToSoftDelete = [];
    const rowsToInsert = [];

    for (const row of incomingRows) {
      const k = keyOf(row.empcode, row.kpiSeq);
      const ex = existingMap.get(k);
      if (!ex) { rowsToInsert.push(row); continue; }
      const exPoints = ex.POINTS == null ? null : parseInt(ex.POINTS, 10);
      const exRemark = normalizeText(ex.REMARK);
      const exTotal = ex.TOTAL == null ? null : parseInt(ex.TOTAL, 10);
      if (exPoints !== row.points || exRemark !== row.remark || exTotal !== row.total) {
        keysToSoftDelete.push({ empcode: row.empcode, kpiSeq: row.kpiSeq });
        rowsToInsert.push(row);
      }
    }

    for (const r of existing || []) {
      const k = keyOf(String(r.EMPCODE), parseInt(r.KPI_SEQ, 10));
      if (!incomingMap.has(k)) keysToSoftDelete.push({ empcode: String(r.EMPCODE), kpiSeq: parseInt(r.KPI_SEQ, 10) });
    }

    const uniq = new Map();
    for (const k of keysToSoftDelete) uniq.set(keyOf(k.empcode, k.kpiSeq), k);
    const uniqKeys = Array.from(uniq.values());

    const rep = { ...baseRep, EXPORT_TYPE: 1 };

    const overwriteSql = Overwrite_Other_Frequencies
      ? `update KPI_REVIEW_POINTS set Export_Type = 33 where DESIGNATION = :DESIGNATION and [YEAR] = :YEAR and [MONTH] = :MONTH and FREQUENCY <> :FREQUENCY and isnull(Export_Type,1) = 1;`
      : "";

    let softDeleteSql = "";
    if (uniqKeys.length > 0) {
      const orSql = uniqKeys.map((x, i) => {
        rep[`E_${i}`] = x.empcode;
        rep[`S_${i}`] = x.kpiSeq;
        return `(EMPCODE = :E_${i} and KPI_SEQ = :S_${i})`;
      }).join(" OR ");
      softDeleteSql = `update KPI_REVIEW_POINTS set Export_Type = 33 where DESIGNATION = :DESIGNATION and [YEAR] = :YEAR and [MONTH] = :MONTH and FREQUENCY = :FREQUENCY and PERIOD_KEY = :PERIOD_KEY and LEVEL_TYPE = :LEVEL_TYPE and isnull(Export_Type,1) = 1 and (${orSql});`;
    }

    let insertSql = "";
    if (rowsToInsert.length > 0) {
      const valuesSql = rowsToInsert.map((r, i) => {
        rep[`IE_${i}`] = r.empcode;
        rep[`IS_${i}`] = r.kpiSeq;
        rep[`IP_${i}`] = r.points;
        rep[`IR_${i}`] = r.remark;
        rep[`IT_${i}`] = r.total;
        return `(:DESIGNATION,:YEAR,:MONTH,:FREQUENCY,:PERIOD_KEY,:LEVEL_TYPE,:IE_${i},:IS_${i},:IP_${i},:IR_${i},:IT_${i},:EXPORT_TYPE)`;
      }).join(", ");
      insertSql = `insert into KPI_REVIEW_POINTS (DESIGNATION,[YEAR],[MONTH],FREQUENCY,PERIOD_KEY,LEVEL_TYPE,EMPCODE,KPI_SEQ,POINTS,REMARK,TOTAL,Export_Type) values ${valuesSql};`;
    }

    const writeBatchSql = `BEGIN TRY BEGIN TRAN; ${overwriteSql} ${softDeleteSql} ${insertSql} COMMIT TRAN; END TRY BEGIN CATCH IF @@TRANCOUNT > 0 ROLLBACK TRAN; THROW; END CATCH`;
    await sequelize.query(writeBatchSql, { replacements: rep });

    // ✅ WhatsApp SAVE: background mein (duplicate prevention same)
    if (SendWhatsApp) {
      bgTask = async () => {
        console.log('🟢 SAVE WhatsApp - Start | LevelType:', LEVEL_TYPE);
        try {
          const monthName = new Date(0, MONTH - 1).toLocaleString('en', { month: 'long' });
          const savedEmployees = DATA || [];
          const [comapny] = await sequelize.query(`select comp_name from comp_mst WITH (NOLOCK)`);
          const companyName = comapny[0]?.[0]?.comp_name || "Company";

          if (LEVEL_TYPE === 'L1') {
            const alreadyMessaged = new Set();
            console.log('🟢 L1 - Sending to unique Reporting_2');

            for (const empRow of savedEmployees) {
              const empcode = (empRow?.EMPCODE ?? "").toString().trim();
              if (!empcode) continue;

              const [empData] = await sequelize.query(`
                SELECT Reporting_2 FROM EMPLOYEEMASTER WITH (NOLOCK)
                WHERE ISNULL(Export_Type, 0) < 3 AND EMPCODE = :empcode and LASTWOR_DATE is null
              `, { replacements: { empcode: String(empcode) } });

              if (empData.length > 0 && empData[0]?.Reporting_2) {
                const reporting2Code = String(empData[0].Reporting_2);

                if (alreadyMessaged.has(reporting2Code)) {
                  console.log(`⏭️ SKIP: Reporting_2 ${reporting2Code} already messaged`);
                  continue;
                }
                alreadyMessaged.add(reporting2Code);

                const targetEmp = await getEmployeeByCode(reporting2Code);
                if (targetEmp && targetEmp.MOBILE_NO) {
                  console.log('📱 SENDING to:', targetEmp.EMPFIRSTNAME, targetEmp.MOBILE_NO);

                  const result = await SendWhatsAppMessgae(
                    compcode, targetEmp.MOBILE_NO, "kpi_level1_submit",
                    [
                      { type: "text", text: targetEmp.EMPFIRSTNAME || "Employee" },
                      { type: "text", text: monthName },
                      { type: "text", text: String(YEAR) },
                      { type: "text", text: companyName }
                    ]
                  );
                  console.log('✅ L1 WhatsApp SENT | Response:', result);
                } else {
                  console.log('🔴 NO MOBILE for Reporting_2:', reporting2Code);
                }
              }
            }
          }

          if (LEVEL_TYPE === 'L2') {
            const alreadyMessaged = new Set();
            console.log('🟢 L2 - Sending to unique Reporting_3');

            for (const empRow of savedEmployees) {
              const empcode = (empRow?.EMPCODE ?? "").toString().trim();
              if (!empcode) continue;

              const [empData] = await sequelize.query(`
                SELECT Reporting_3 FROM EMPLOYEEMASTER WITH (NOLOCK)
                WHERE ISNULL(Export_Type, 0) < 3 AND EMPCODE = :empcode AND LASTWOR_DATE is null
              `, { replacements: { empcode: String(empcode) } });

              if (empData.length > 0 && empData[0]?.Reporting_3) {
                const reporting3Code = String(empData[0].Reporting_3);

                if (alreadyMessaged.has(reporting3Code)) {
                  console.log(`⏭️ SKIP: Reporting_3 ${reporting3Code} already messaged`);
                  continue;
                }
                alreadyMessaged.add(reporting3Code);

                const targetEmp = await getEmployeeByCode(reporting3Code);
                if (targetEmp && targetEmp.MOBILE_NO) {
                  console.log('📱 SENDING to:', targetEmp.EMPFIRSTNAME, targetEmp.MOBILE_NO);

                  const result = await SendWhatsAppMessgae(
                    compcode, targetEmp.MOBILE_NO, "kpi_level2_submit",
                    [
                      { type: "text", text: targetEmp.EMPFIRSTNAME || "Approver" },
                      { type: "text", text: monthName },
                      { type: "text", text: String(YEAR) },
                      { type: "text", text: companyName }
                    ]
                  );
                  console.log('✅ L2 WhatsApp SENT | Response:', result);
                } else {
                  console.log('🔴 NO MOBILE for Reporting_3:', reporting3Code);
                }
              }
            }
          }
        } catch (waErr) {
          console.log('🔴 WhatsApp ERROR:', waErr.message);
        }
      };
    } else {
      console.log('🔴 SAVE WhatsApp - SendWhatsApp is FALSE');
    }

    return res.status(200).send({ Status: true, message: "Saved successfully" });

  } catch (e) {
    console.log('🔴 MAIN ERROR:', e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    // ✅ Response jaa chuka hai. Agar background task hai to wo chalao, phir connection close.
    if (bgTask) {
      setImmediate(async () => {
        try {
          await bgTask();
        } catch (err) {
          console.log('🔴 BG task error:', err.message);
        } finally {
          try { await sequelize?.close(); } catch (closeErr) {
            console.log('Connection close error:', closeErr.message);
          }
        }
      });
    } else {
      try {
        await sequelize?.close();
      } catch (closeErr) {
        console.log('Connection close error:', closeErr.message);
      }
    }
  }
};


exports.getEmployeesByDesignation = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const DESIGNATION = req.body?.Designation;
  const LOC_CODE = req.body?.Loc_Code;
  const REPORTING_TYPE = req.body?.ReportingType;
  const EmpCode = req.body?.EmpCode;

  if (!DESIGNATION) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Designation is required" });
  }

  try {
    let reportingCondition = '';
    if (REPORTING_TYPE && EmpCode) {
      reportingCondition = `AND E.${REPORTING_TYPE} = :EmpCode`;
    }

    const [rows] = await sequelize.query(
      `
      select
        E.EMPCODE,
        E.EMPLOYEEDESIGNATION,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as EmployeeName
      from EMPLOYEEMASTER E
      where isnull(E.Export_Type,0) < 3 AND E.LASTWOR_DATE IS NULL 
           ${LOC_CODE ? "and E.Location in (:LOC_CODE)" : ""}
        ${DESIGNATION ? "and E.EMPLOYEEDESIGNATION = (select Misc_Name from Misc_Mst where Misc_Type = 95 and Misc_Code = :DESIGNATION)" : ""}
        ${reportingCondition}
      order by EmployeeName
      `,
      {
        replacements: {
          ...(DESIGNATION ? { DESIGNATION: parseInt(DESIGNATION, 10) } : {}),
          ...(LOC_CODE ? { LOC_CODE } : {}),
          ...(REPORTING_TYPE && EmpCode ? { EmpCode: String(EmpCode) } : {}),
        },
      }
    );

    return res.status(200).send({ Status: true, data: rows });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};


exports.saveKpiReviewPoints = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const DESIGNATION = req.body?.Designation;
  const YEAR = req.body?.Year;
  const MONTH = req.body?.Month;
  const FREQUENCY = req.body?.Frequency;
  const PERIOD_KEY = req.body?.PeriodKey;
  const DATA = req.body?.Data;

  // ✅ frontend will send this when user clicks YES on warning popup
  const Overwrite_Other_Frequencies = !!req.body?.Overwrite_Other_Frequencies;

  const normalizeText = (v) => (v ?? "").toString().trim().replace(/\s+/g, " ");

  if (!DESIGNATION || !YEAR || !MONTH || !FREQUENCY) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "Designation, Year, Month, Frequency are required",
    });
  }

  try {
    // =========================================================
    // LOAD MODE
    // =========================================================
    if (!Array.isArray(DATA)) {
      const [rows] = await sequelize.query(
        `
        select
          PERIOD_KEY,
          EMPCODE,
          KPI_SEQ,
          POINTS,
          TOTAL,
          LEVEL1_REMARK,
          LEVEL2_REMARK
        from KPI_REVIEW_POINTS
        where DESIGNATION = :DESIGNATION
          and [YEAR] = :YEAR
          and [MONTH] = :MONTH
          and FREQUENCY = :FREQUENCY
          and isnull(Export_Type,1) = 1
          ${PERIOD_KEY ? "and PERIOD_KEY = :PERIOD_KEY" : ""}
        order by PERIOD_KEY, EMPCODE, KPI_SEQ
        `,
        {
          replacements: {
            DESIGNATION: parseInt(DESIGNATION, 10),
            YEAR: parseInt(YEAR, 10),
            MONTH: parseInt(MONTH, 10),
            FREQUENCY: String(FREQUENCY),
            ...(PERIOD_KEY ? { PERIOD_KEY: String(PERIOD_KEY) } : {}),
          },
        }
      );

      return res.status(200).send({
        Status: true,
        message: "Review KRA points loaded",
        data: rows,
      });
    }

    // =========================================================
    // SAVE MODE
    // =========================================================
    if (!PERIOD_KEY) {
      await sequelize?.close();
      return res.status(400).send({
        Status: false,
        Message: "PeriodKey is required in SAVE mode",
      });
    }

    // =============== 1) Flatten incoming payload (EmpRow[] -> rows) ===============
    const incomingRows = [];
    for (const empRow of DATA) {
      const empcode = (empRow?.EMPCODE ?? "").toString().trim();
      if (!empcode) continue;

      const scores = empRow?.scores || {};
      const total =
        empRow?.total === "" || empRow?.total === null || empRow?.total === undefined
          ? null
          : parseInt(String(empRow.total), 10);

      const l1 = normalizeText(empRow?.level1Remark);
      const l2 = normalizeText(empRow?.level2Remark);

      for (const [kpiSeqStr, val] of Object.entries(scores)) {
        const kpiSeq = parseInt(String(kpiSeqStr), 10);
        if (!Number.isFinite(kpiSeq)) continue;

        if (val === "" || val === null || val === undefined) continue;

        const points = parseInt(String(val), 10);
        if (!Number.isFinite(points) || points < 0) continue;

        incomingRows.push({
          empcode,
          kpiSeq,
          points,
          total: Number.isFinite(total) ? total : null,
          level1: l1,
          level2: l2,
        });
      }
    }

    // =============== 2) Fetch existing ACTIVE rows (same frequency + same period) ===============
    const [existing] = await sequelize.query(
      `
      select EMPCODE, KPI_SEQ, POINTS, TOTAL, LEVEL1_REMARK, LEVEL2_REMARK
      from KPI_REVIEW_POINTS
      where DESIGNATION = :DESIGNATION
        and [YEAR] = :YEAR
        and [MONTH] = :MONTH
        and FREQUENCY = :FREQUENCY
        and PERIOD_KEY = :PERIOD_KEY
        and isnull(Export_Type,1) = 1
      `,
      {
        replacements: {
          DESIGNATION: parseInt(DESIGNATION, 10),
          YEAR: parseInt(YEAR, 10),
          MONTH: parseInt(MONTH, 10),
          FREQUENCY: String(FREQUENCY),
          PERIOD_KEY: String(PERIOD_KEY),
        },
      }
    );

    const keyOf = (empcode, kpiSeq) => `${empcode}|${kpiSeq}`;

    const existingMap = new Map();
    for (const r of existing || []) {
      existingMap.set(keyOf(String(r.EMPCODE), parseInt(r.KPI_SEQ, 10)), r);
    }

    const incomingMap = new Map();
    for (const r of incomingRows) {
      incomingMap.set(keyOf(r.empcode, r.kpiSeq), r);
    }

    const keysToSoftDelete = []; // [{empcode,kpiSeq}]
    const rowsToInsert = [];     // incoming rows

    // =============== 3) Compare (incoming vs existing) ===============
    for (const row of incomingRows) {
      const k = keyOf(row.empcode, row.kpiSeq);
      const ex = existingMap.get(k);

      // new record
      if (!ex) {
        rowsToInsert.push(row);
        continue;
      }

      const exPoints = ex.POINTS === null || ex.POINTS === undefined ? null : parseInt(ex.POINTS, 10);
      const exTotal = ex.TOTAL === null || ex.TOTAL === undefined ? null : parseInt(ex.TOTAL, 10);
      const exL1 = normalizeText(ex.LEVEL1_REMARK);
      const exL2 = normalizeText(ex.LEVEL2_REMARK);

      const changed =
        exPoints !== row.points ||
        exTotal !== row.total ||
        exL1 !== row.level1 ||
        exL2 !== row.level2;

      if (changed) {
        keysToSoftDelete.push({ empcode: row.empcode, kpiSeq: row.kpiSeq });
        rowsToInsert.push(row);
      }
    }

    // removed rows (existing active but not in incoming)
    for (const r of existing || []) {
      const k = keyOf(String(r.EMPCODE), parseInt(r.KPI_SEQ, 10));
      if (!incomingMap.has(k)) {
        keysToSoftDelete.push({ empcode: String(r.EMPCODE), kpiSeq: parseInt(r.KPI_SEQ, 10) });
      }
    }

    // unique keys
    const uniq = new Map();
    for (const k of keysToSoftDelete) uniq.set(keyOf(k.empcode, k.kpiSeq), k);
    const uniqKeys = Array.from(uniq.values());

    // =============== 4+5) Writes WITHOUT sequelize.transaction():
    // We will do SQL TRANSACTION in a single batch for UPDATE+INSERT
    const rep = {
      DESIGNATION: parseInt(DESIGNATION, 10),
      YEAR: parseInt(YEAR, 10),
      MONTH: parseInt(MONTH, 10),
      FREQUENCY: String(FREQUENCY),
      PERIOD_KEY: String(PERIOD_KEY),
      EXPORT_TYPE: 1,
    };

    // (A) overwrite other frequencies (only when user confirmed YES and pressed SAVE)
    const overwriteSql = Overwrite_Other_Frequencies
      ? `
        update KPI_REVIEW_POINTS
        set Export_Type = 33
        where DESIGNATION = :DESIGNATION
          and [YEAR] = :YEAR
          and [MONTH] = :MONTH
          and FREQUENCY <> :FREQUENCY
          and isnull(Export_Type,1) = 1;
      `
      : "";

    // (B) soft delete changed/removed rows of SAME freq+period
    let softDeleteSql = "";
    if (uniqKeys.length > 0) {
      const orSql = uniqKeys
        .map((x, i) => {
          rep[`E_${i}`] = x.empcode;
          rep[`S_${i}`] = x.kpiSeq;
          return `(EMPCODE = :E_${i} and KPI_SEQ = :S_${i})`;
        })
        .join(" OR ");

      softDeleteSql = `
        update KPI_REVIEW_POINTS
        set Export_Type = 33
        where DESIGNATION = :DESIGNATION
          and [YEAR] = :YEAR
          and [MONTH] = :MONTH
          and FREQUENCY = :FREQUENCY
          and PERIOD_KEY = :PERIOD_KEY
          and isnull(Export_Type,1) = 1
          and (${orSql});
      `;
    }

    // (C) insert new active rows
    let insertSql = "";
    if (rowsToInsert.length > 0) {
      const valuesSql = rowsToInsert
        .map((r, i) => {
          rep[`IE_${i}`] = r.empcode;
          rep[`IS_${i}`] = r.kpiSeq;
          rep[`IP_${i}`] = r.points;
          rep[`IT_${i}`] = r.total;
          rep[`IL1_${i}`] = r.level1;
          rep[`IL2_${i}`] = r.level2;

          return `(:DESIGNATION,:YEAR,:MONTH,:FREQUENCY,:PERIOD_KEY,:IE_${i},:IS_${i},:IP_${i},:IT_${i},:IL1_${i},:IL2_${i},:EXPORT_TYPE)`;
        })
        .join(", ");

      insertSql = `
        insert into KPI_REVIEW_POINTS
          (DESIGNATION,[YEAR],[MONTH],FREQUENCY,PERIOD_KEY,EMPCODE,KPI_SEQ,POINTS,TOTAL,LEVEL1_REMARK,LEVEL2_REMARK,Export_Type)
        values ${valuesSql};
      `;
    }

    // If nothing to update/insert, still ok.
    const writeBatchSql = `
      BEGIN TRY
        BEGIN TRAN;

        ${overwriteSql}
        ${softDeleteSql}
        ${insertSql}

        COMMIT TRAN;
      END TRY
      BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK TRAN;
        THROW;
      END CATCH
    `;

    await sequelize.query(writeBatchSql, { replacements: rep });

    // =============== 6) Return latest active (same period) ===============
    const [latest] = await sequelize.query(
      `
      select
        PERIOD_KEY,
        EMPCODE,
        KPI_SEQ,
        POINTS,
        TOTAL,
        LEVEL1_REMARK,
        LEVEL2_REMARK
      from KPI_REVIEW_POINTS
      where DESIGNATION = :DESIGNATION
        and [YEAR] = :YEAR
        and [MONTH] = :MONTH
        and FREQUENCY = :FREQUENCY
        and PERIOD_KEY = :PERIOD_KEY
        and isnull(Export_Type,1) = 1
      order by EMPCODE, KPI_SEQ
      `,
      {
        replacements: {
          DESIGNATION: parseInt(DESIGNATION, 10),
          YEAR: parseInt(YEAR, 10),
          MONTH: parseInt(MONTH, 10),
          FREQUENCY: String(FREQUENCY),
          PERIOD_KEY: String(PERIOD_KEY),
        },
      }
    );

    return res.status(200).send({
      Status: true,
      message: "Review KRA points saved successfully",
      data: latest,
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

exports.checkKpiReviewPointsConflict = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const DESIGNATION = req.body?.Designation;
  const YEAR = req.body?.Year;
  const MONTH = req.body?.Month;
  const FREQUENCY = req.body?.Frequency;

  if (!DESIGNATION || !YEAR || !MONTH || !FREQUENCY) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "Designation, Year, Month, Frequency are required",
    });
  }

  try {
    const [rows] = await sequelize.query(
      `
      select distinct FREQUENCY
      from KPI_REVIEW_POINTS
      where DESIGNATION = :DESIGNATION
        and [YEAR] = :YEAR
        and [MONTH] = :MONTH
        and isnull(Export_Type,1) = 1
        and FREQUENCY <> :FREQUENCY
      `,
      {
        replacements: {
          DESIGNATION: parseInt(DESIGNATION, 10),
          YEAR: parseInt(YEAR, 10),
          MONTH: parseInt(MONTH, 10),
          FREQUENCY: String(FREQUENCY),
        },
      }
    );

    const conflictFrequencies = (rows || []).map((r) => String(r.FREQUENCY));
    return res.status(200).send({
      Status: true,
      hasConflict: conflictFrequencies.length > 0,
      conflictFrequencies,
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

exports.getPmsDataView = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const Loc_code = req.body?.Loc_code;
  const DateFrom = req.body?.DateFrom;
  const DateTo = req.body?.DateTo;
  const Year = req.body?.YEAR;
  const Month = req.body?.MONTH;
  const user_id = req.body?.user_id;
  const EMPCODE = req.body?.EMPCODE;

  const usePeriodFilter = Year !== undefined && Year !== null && Month !== undefined && Month !== null;

  console.log(req.body)
  console.log(usePeriodFilter, "usePeriodFilter")
  if (!usePeriodFilter && (!DateFrom || !DateTo)) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "DateFrom and DateTo are required (or provide Year and Month)",
    });
  }

  try {
    const isAdmin = parseInt(user_id, 10) == 1;

    const replacements = {};
    let periodWhereSql;

    if (usePeriodFilter) {
      replacements.Year = parseInt(Year, 10);
      replacements.Month = parseInt(Month, 10);
      periodWhereSql = `R.[YEAR] = :Year and R.[MONTH] = :Month`;
    } else {
      replacements.DateFrom = `${DateFrom} 00:00:00`;
      replacements.DateTo = `${DateTo} 23:59:59`;
      periodWhereSql = `R.Created_At between :DateFrom and :DateTo`;
    }

    let empFilterSql = "";
    if (!isAdmin) {
      if (!EMPCODE) {
        await sequelize?.close();
        return res.status(400).send({
          Status: false,
          Message: "EMPCODE is required for self view",
        });
      }
      empFilterSql = ` and R.EMPCODE = :EMPCODE `;
      replacements.EMPCODE = EMPCODE;
    }

    const rowQuery = `
      select
        R.PERIOD_KEY,
        R.EMPCODE,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as EmployeeName,
        E.EMPLOYEEDESIGNATION,
        E.Loc_Code,
        R.KPI_SEQ,
        K.KRI_NAME,
        R.AVERAGE_POINTS as POINTS,
        R.TOTAL,
        R.LEVEL1_REMARK,
        R.LEVEL2_REMARK,
        R.FREQUENCY,
        R.[YEAR],
        R.[MONTH],
        R.Created_At
      from KPI_REVIEW_POINTS R
      inner join EMPLOYEEMASTER E
        on E.EMPCODE = R.EMPCODE
       and isnull(E.Export_Type,0) < 3 AND E.LASTWOR_DATE IS NULL 
      left join KPI_MST K
        on K.DESIGNATION = R.DESIGNATION
       and K.SEQ = R.KPI_SEQ
       and isnull(K.Export_Type,1) = 1
      where isnull(R.Export_Type,1) = 1
      AND (
        (
            R.LEVEL_TYPE = 'L2'
            AND R.APPROVAL_STATUS = 'APPROVED'
        )
        OR
        (
            R.LEVEL_TYPE = 'L1'
            AND R.APPROVAL_STATUS = 'APPROVED'
            AND NOT EXISTS (
                SELECT 1
                FROM KPI_REVIEW_POINTS R2
                WHERE R2.EMPCODE = R.EMPCODE
                  AND R2.PERIOD_KEY = R.PERIOD_KEY
                  AND R2.KPI_SEQ = R.KPI_SEQ
                   AND R2.[YEAR] = R.[YEAR]          -- naya
                  AND R2.[MONTH] = R.[MONTH]        -- naya
                  AND ISNULL(R2.Export_Type, 1) = 1
                  AND R2.LEVEL_TYPE = 'L2'
                  AND R2.APPROVAL_STATUS = 'APPROVED'
            )
        )
      )
        and ${periodWhereSql}
        ${empFilterSql}

      order by R.Created_At desc, R.EMPCODE, R.KPI_SEQ
      `
    console.log(rowQuery)
    const [rows] = await sequelize.query(
      rowQuery,
      { replacements }
    );

    return res.status(200).send({
      Status: true,
      result: rows || [],
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

exports.getPmsYearlyTotal = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const Loc_code = req.body?.Loc_code;
  const FYStartYear = req.body?.FYStartYear; // e.g. 2026 => Apr 2026 - Mar 2027
  const user_id = req.body?.user_id;
  const EMPCODE = req.body?.EMPCODE;

  if (!FYStartYear) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "FYStartYear is required" });
  }

  try {
    const isAdmin = parseInt(user_id, 10) == 1;
    const replacements = {
      FYStart: parseInt(FYStartYear, 10),
      FYEnd: parseInt(FYStartYear, 10) + 1,
    };

    let empFilterSql = "";
    if (!isAdmin) {
      if (!EMPCODE) {
        await sequelize?.close();
        return res.status(400).send({ Status: false, Message: "EMPCODE is required for self view" });
      }
      empFilterSql = ` and R.EMPCODE = :EMPCODE `;
      replacements.EMPCODE = EMPCODE;
    }

    // Same shape as getPmsDataView: raw per-period rows (one per PERIOD_KEY + KPI_SEQ),
    // same L2/L1 dedup priority - NOT pre-summed here, so the app's existing
    // mergeWithMaster() sums POINTS and counts distinct PERIOD_KEY per KPI_SEQ itself,
    // exactly like it already does for the Month total.
    const [rows] = await sequelize.query(
      `
      select
        R.PERIOD_KEY,
        R.EMPCODE,
        ltrim(rtrim(concat(isnull(E.TITLE,''), case when isnull(E.TITLE,'')='' then '' else ' ' end,
          isnull(E.EMPFIRSTNAME,''), case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
          isnull(E.EMPLASTNAME,'')))) as EmployeeName,
        E.EMPLOYEEDESIGNATION,
        E.Loc_Code,
        R.KPI_SEQ,
        K.KRI_NAME,
        R.AVERAGE_POINTS as POINTS,
        R.TOTAL,
        R.LEVEL1_REMARK,
        R.LEVEL2_REMARK,
        'YEARLY' as FREQUENCY,
        R.[YEAR],
        R.[MONTH],
        R.Created_At
      from KPI_REVIEW_POINTS R
      inner join EMPLOYEEMASTER E
        on E.EMPCODE = R.EMPCODE
       and isnull(E.Export_Type,0) < 3 AND E.LASTWOR_DATE IS NULL
      left join KPI_MST K
        on K.DESIGNATION = R.DESIGNATION
       and K.SEQ = R.KPI_SEQ
       and isnull(K.Export_Type,1) = 1
      where isnull(R.Export_Type,1) = 1
        and (
          (
              R.LEVEL_TYPE = 'L2'
              AND R.APPROVAL_STATUS = 'APPROVED'
          )
          OR
          (
              R.LEVEL_TYPE = 'L1'
              AND R.APPROVAL_STATUS = 'APPROVED'
              AND NOT EXISTS (
                  SELECT 1
                  FROM KPI_REVIEW_POINTS R2
                  WHERE R2.EMPCODE = R.EMPCODE
                    AND R2.PERIOD_KEY = R.PERIOD_KEY
                    AND R2.KPI_SEQ = R.KPI_SEQ
                    AND ISNULL(R2.Export_Type, 1) = 1
                     AND R2.[YEAR] = R.[YEAR]          -- naya
                      AND R2.[MONTH] = R.[MONTH]        -- naya
                    AND R2.LEVEL_TYPE = 'L2'
                    AND R2.APPROVAL_STATUS = 'APPROVED'
              )
          )
        )
        and (
          (R.[YEAR] = :FYStart and R.[MONTH] >= 4)
          or (R.[YEAR] = :FYEnd and R.[MONTH] <= 3)
        )
        ${empFilterSql}
      order by R.Created_At desc, R.EMPCODE, R.KPI_SEQ
      `,
      { replacements }
    );

    return res.status(200).send({ Status: true, result: rows || [] });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

exports.softdeleteKpiRow = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const DESIGNATION = parseInt(req.body?.Designation, 10);
    const UTD = parseInt(req.body?.UTD, 10);

    if (!DESIGNATION || !UTD) {
      return res.status(400).send({ Status: false, Message: "Designation and UTD are required" });
    }

    await sequelize.query(
      `
      update KPI_MST
      set Export_Type = 33
      where DESIGNATION = :DESIGNATION
        and UTD = :UTD
        and isnull(Export_Type,1) = 1
      `,
      { replacements: { DESIGNATION, UTD } }
    );

    return res.status(200).send({ Status: true, message: "Row deleted (soft)" });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};
exports.getMyPerformanceDashboard = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const EmpCode =
    (req.headers?.empcode ?? "").toString().trim() ||
    (req.body?.EMPCODE ?? "").toString().trim() ||
    (req.body?.empcode ?? "").toString().trim() ||
    (req.query?.empcode ?? "").toString().trim() ||
    (req.query?.EMPCODE ?? "").toString().trim();

  const Frequency = (req.body?.Frequency ?? req.query?.Frequency ?? "MONTHLY").toString().trim().toUpperCase();

  const SLAB_TYPE_LEVEL1 = 679; // Senior & Executive
  const SLAB_TYPE_LEVEL2 = 680; // Top Management
  const CYCLE_LENGTH_MONTHS = 6;

  const normalizeText = (v) => (v ?? "").toString().trim().replace(/\s+/g, " ");
  const ymKey = (y, m) => parseInt(y, 10) * 100 + parseInt(m, 10);

  function monthDiffInclusive(fy, fm, ty, tm) {
    const a = fy * 12 + (fm - 1);
    const b = ty * 12 + (tm - 1);
    return b - a + 1;
  }

  function monthAdd(y, m, add) {
    const idx = y * 12 + (m - 1) + add;
    const ny = Math.floor(idx / 12);
    const nm = (idx % 12) + 1;
    return { y: ny, m: nm };
  }

  function ymToIndex(y, m) {
    return y * 12 + (m - 1);
  }

  function indexToYm(idx) {
    const y = Math.floor(idx / 12);
    const m = (idx % 12) + 1;
    return { y, m };
  }

  function getCycleInfo(joiningDate, currentDate) {
    const joinIdx = ymToIndex(joiningDate.getFullYear(), joiningDate.getMonth() + 1);
    const currentIdx = ymToIndex(currentDate.getFullYear(), currentDate.getMonth() + 1);

    const totalMonths = currentIdx - joinIdx + 1;
    const completedCycles = Math.floor(totalMonths / CYCLE_LENGTH_MONTHS);
    const monthsInCurrentCycle = totalMonths % CYCLE_LENGTH_MONTHS || CYCLE_LENGTH_MONTHS;

    const currentCycleStartIdx = currentIdx - monthsInCurrentCycle + 1;
    const currentCycleStart = indexToYm(currentCycleStartIdx);
    const currentCycleEnd = indexToYm(currentIdx);

    let previousCycleStart = null;
    let previousCycleEnd = null;

    if (completedCycles > 0 || monthsInCurrentCycle < CYCLE_LENGTH_MONTHS) {
      const prevCycleStartIdx = currentCycleStartIdx - CYCLE_LENGTH_MONTHS;
      if (prevCycleStartIdx >= joinIdx) {
        previousCycleStart = indexToYm(prevCycleStartIdx);
        previousCycleEnd = indexToYm(prevCycleStartIdx + CYCLE_LENGTH_MONTHS - 1);
      }
    }

    return { currentCycleStart, currentCycleEnd, previousCycleStart, previousCycleEnd };
  }

  function parseNumFromText(s) {
    const t = normalizeText(s).replace(/%/g, "");
    const n = parseFloat(t);
    return Number.isFinite(n) ? n : null;
  }

  function parseBand(bandLabelRaw) {
    const s = normalizeText(bandLabelRaw).replace(/%/g, "");

    if (s.startsWith(">=")) {
      const min = parseNumFromText(s.slice(2));
      return min == null ? null : { min, max: null, label: bandLabelRaw };
    }
    if (s.startsWith(">")) {
      const min = parseNumFromText(s.slice(1));
      return min == null ? null : { min, max: null, label: bandLabelRaw };
    }
    if (s.includes("-")) {
      const [a, b] = s.split("-").map((x) => x.trim());
      const min = parseNumFromText(a);
      const max = parseNumFromText(b);
      if (min == null || max == null) return null;
      return { min, max, label: bandLabelRaw };
    }
    return null;
  }

  function findSlab(slabsParsed, percent) {
    for (const s of slabsParsed) {
      if (!s) continue;
      if (s.max == null) {
        if (percent >= s.min) return s;
      } else {
        if (percent >= s.min && percent < s.max) return s;
      }
    }
    for (let i = slabsParsed.length - 1; i >= 0; i--) {
      const s = slabsParsed[i];
      if (s && s.max != null && percent === s.max) return s;
    }
    return null;
  }

  function buildExpectedPeriodKeys(freq) {
    if (freq === "WEEKLY") return ["W1", "W2", "W3", "W4"];
    if (freq === "MONTHLY") return ["M"];
    if (freq === "QUARTERLY") return ["Q1", "Q2", "Q3", "Q4"];
    if (freq === "HALF_YEARLY") return ["H1", "H2"];
    if (freq === "YEARLY") return ["Y"];
    return ["M"];
  }

  function statusFromPercent(p) {
    if (p < 70) return { key: "LOW", label: "Needs Improvement", color: "red" };
    if (p < 85) return { key: "NORMAL", label: "Average", color: "amber" };
    if (p < 95) return { key: "GOOD", label: "Good", color: "blue" };
    return { key: "EXCELLENT", label: "Excellent", color: "green" };
  }

  if (!EmpCode) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "EMPCODE is required (header empcode or body EMPCODE)" });
  }

  try {
    // ===================== 1) Employee + Designation + REAL Joining Date =====================
    const [empRows] = await sequelize.query(
      `
      select top 1
        E.EMPCODE,
        E.CURRENTJOINDATE,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as EmployeeName,
        ltrim(rtrim(isnull(E.EMPLOYEEDESIGNATION,''))) as EmployeeDesignation
      from EMPLOYEEMASTER E
      where ltrim(rtrim(E.EMPCODE)) = :EMPCODE
        and isnull(E.Export_Type,0) < 3 and E.LASTWOR_DATE is null
      `,
      { replacements: { EMPCODE: EmpCode } }
    );

    const emp = empRows?.[0];
    if (!emp) return res.status(404).send({ Status: false, Message: "Employee not found" });

    if (!emp.CURRENTJOINDATE) {
      return res.status(400).send({
        Status: false,
        Message: "Joining date (CURRENTJOINDATE) is not set for this employee in EMPLOYEEMASTER",
      });
    }

    const joiningDate = new Date(emp.CURRENTJOINDATE);
    const now = new Date();

    // ===================== 2) Designation code (Misc_Mst Type=95) =====================
    const [desRows] = await sequelize.query(
      `
      select top 1 Misc_Code as DesignationCode, Misc_Name as DesignationName
      from Misc_Mst
      where Misc_Type = 95
        and isnull(export_type,0) < 3
        and ltrim(rtrim(isnull(Misc_Name,''))) = ltrim(rtrim(:DESIGNATION_NAME))
      `,
      { replacements: { DESIGNATION_NAME: emp.EmployeeDesignation } }
    );

    const designationCode = parseInt(desRows?.[0]?.DesignationCode, 10);
    if (!designationCode) {
      return res.status(400).send({
        Status: false,
        Message: `Designation not mapped in Misc_Mst (Type=95) for employee designation: ${emp.EmployeeDesignation}`,
      });
    }

    // ===================== 3) KPI Master + Level =====================
    const [kpiMaster] = await sequelize.query(
      `
      select SEQ as seq, KRI_NAME as name, POINTS as maxPoints, [LEVEL] as level
      from KPI_MST
      where DESIGNATION = :DESIGNATION
        and isnull(Export_Type,1) = 1
      order by SEQ
      `,
      { replacements: { DESIGNATION: designationCode } }
    );

    const baseEmployee = {
      EMPCODE: emp.EMPCODE,
      EmployeeName: emp.EmployeeName,
      designationCode,
      designationName: desRows?.[0]?.DesignationName || emp.EmployeeDesignation,
      level: null,
      joiningDate,
    };

    if (!kpiMaster?.length) {
      return res.status(200).send({
        Status: true,
        message: "No active KPI Master found for this employee designation",
        data: {
          employee: baseEmployee,
          slabs: [],
          cycle: { current: null, previous: null },
          current: null,
          previous: null,
        },
      });
    }

    const perPeriodMaxPoints = kpiMaster.reduce((s, k) => s + (parseFloat(k.maxPoints) || 0), 0);
    const level = parseInt(kpiMaster?.[0]?.level, 10) || 1;

    // ===================== 4) Slabs (Misc 679/680) =====================
    const slabType = level === 2 ? SLAB_TYPE_LEVEL2 : SLAB_TYPE_LEVEL1;

    const [slabRows] = await sequelize.query(
      `
      select Misc_Name as BandLabel, Misc_Abbr as IncrementValue
      from Misc_Mst
      where Misc_Type = :MISC_TYPE
        and isnull(export_type,0) < 3
      order by Misc_Code
      `,
      { replacements: { MISC_TYPE: slabType } }
    );

    let slabsParsed = (slabRows || [])
      .map((r) => {
        const band = parseBand(r.BandLabel);
        const inc = parseNumFromText(r.IncrementValue);
        if (!band || inc == null) return null;
        return { ...band, increment: inc };
      })
      .filter(Boolean)
      .sort((a, b) => a.min - b.min);

    const slabs = slabsParsed.map((s) => ({
      bandLabel: s.label,
      min: s.min,
      max: s.max,
      incrementPoints: s.increment,
    }));

    // ===================== 5) 6-Month Cycle from REAL joining date =====================
    const cycleInfo = getCycleInfo(joiningDate, now);

    // ===================== helper: compute points/kpi/state for a given range =====================
    async function computeRange(fromY, fromM, toY, toM) {
      const fromKey = ymKey(fromY, fromM);
      const toKey = ymKey(toY, toM);

      const periodKeys = buildExpectedPeriodKeys(Frequency);
      const monthsCount = monthDiffInclusive(fromY, fromM, toY, toM);
      const expectedPeriodCount = monthsCount * periodKeys.length;
      const totalPossiblePoints = perPeriodMaxPoints * expectedPeriodCount;

      // ============ QUERY ALL APPROVED DATA FOR THIS RANGE ============
      // ✅ FIX: Query me L1 + L2 dono ka data lo, AVERAGE_POINTS use karo
      const [periodData] = await sequelize.query(
        `
        select [YEAR] as Y, [MONTH] as M, PERIOD_KEY as PeriodKey,
               KPI_SEQ, LEVEL_TYPE, POINTS, AVERAGE_POINTS
        from KPI_REVIEW_POINTS
        where ltrim(rtrim(EMPCODE)) = ltrim(rtrim(:EMPCODE))
          and FREQUENCY = :FREQUENCY
          and APPROVAL_STATUS = 'APPROVED'
          and isnull(Export_Type,1) = 1
          and (([YEAR] * 100) + [MONTH]) between :FROMKEY and :TOKEY
        order by [YEAR], [MONTH], PERIOD_KEY, KPI_SEQ, LEVEL_TYPE
        `,
        { replacements: { EMPCODE: EmpCode, FREQUENCY: Frequency, FROMKEY: fromKey, TOKEY: toKey } }
      );

      // ============ BUILD MAP FOR AVAILABLE DATA ONLY ============
      // ✅ FIX: Sirf available periods ka hi data consider karo
      const periodMap = new Map();
      const availablePeriodsSet = new Set(); // Track which periods actually have data

      for (const r of periodData || []) {
        const pk = `${parseInt(r.Y, 10)}-${parseInt(r.M, 10)}-${String(r.PeriodKey)}`;
        if (!periodMap.has(pk)) periodMap.set(pk, new Map()); // KPI_SEQ → {L1: points, L2: points}
        const kpiSeq = parseInt(r.KPI_SEQ, 10);
        if (!periodMap.get(pk).has(kpiSeq)) periodMap.get(pk).set(kpiSeq, { L1: 0, L2: 0 });
        const levelType = String(r.LEVEL_TYPE || '').toUpperCase();
        if (levelType === 'L1') periodMap.get(pk).get(kpiSeq).L1 = parseFloat(r.POINTS) || 0;
        if (levelType === 'L2') periodMap.get(pk).get(kpiSeq).L2 = parseFloat(r.POINTS) || 0;

        availablePeriodsSet.add(pk);
      }

      // ============ CALCULATE PERIOD SCORES (ONLY FOR AVAILABLE DATA) ============
      const periods = [];
      let obtainedTotal = 0;
      let availablePeriodsCount = 0;
      let totalPointsEarned = 0;
      let totalPointsPossibleForAvailable = 0;

      // Iterate only through periods that have data
      for (const key of availablePeriodsSet) {
        const [yStr, mStr, pk] = key.split('-');
        const y = parseInt(yStr, 10);
        const m = parseInt(mStr, 10);

        const kpiMap = periodMap.get(key);

        let periodObtained = 0;
        let periodPossible = perPeriodMaxPoints;

        if (kpiMap) {
          // Approver logic: L1 > 0 && L2 > 0 → (L1 + L2)/2, sirf L1 → L1, sirf L2 → L2
          for (const [kpiSeq, levels] of kpiMap.entries()) {
            const l1 = levels.L1 || 0;
            const l2 = levels.L2 || 0;

            if (l1 > 0 && l2 > 0) {
              periodObtained += (l1 + l2) / 2;
            } else if (l1 > 0) {
              periodObtained += l1;
            } else if (l2 > 0) {
              periodObtained += l2;
            }
          }
        }

        // ✅ FIX: Only count periods where we have actual data
        if (periodObtained > 0 || Object.keys(kpiMap || {}).length > 0) {
          availablePeriodsCount++;
          totalPointsEarned += periodObtained;
          totalPointsPossibleForAvailable += periodPossible;
        }

        const percent = periodPossible ? (periodObtained * 100) / periodPossible : 0;

        periods.push({
          year: y,
          month: m,
          periodKey: pk,
          obtainedPoints: Math.round(periodObtained * 100) / 100,
          possiblePoints: Math.round(periodPossible * 100) / 100,
          percent: Math.round(percent * 100) / 100,
        });
      }

      // ============ AVERAGE PERCENT - ONLY BASED ON AVAILABLE DATA ============
      // ✅ FIX: Average based on available data only
      const overallPercent = availablePeriodsCount > 0
        ? Math.min(100, (totalPointsEarned * 100) / totalPointsPossibleForAvailable)
        : 0;

      const slab = findSlab(slabsParsed, overallPercent);
      const expectedIncrementPercent = slab?.increment ?? 0;

      // ============ KPI BREAKDOWN - ONLY BASED ON AVAILABLE DATA ============
      const kpiObtainedMap = new Map();
      const kpiAvailableCount = new Map(); // Track how many periods each KPI has data

      for (const [pk, kpiMap] of periodMap.entries()) {
        for (const [kpiSeq, levels] of kpiMap.entries()) {
          const l1 = levels.L1 || 0;
          const l2 = levels.L2 || 0;

          let obtained = 0;
          if (l1 > 0 && l2 > 0) {
            obtained += (l1 + l2) / 2;
          } else if (l1 > 0) {
            obtained += l1;
          } else if (l2 > 0) {
            obtained += l2;
          }

          if (!kpiObtainedMap.has(kpiSeq)) kpiObtainedMap.set(kpiSeq, 0);
          kpiObtainedMap.set(kpiSeq, kpiObtainedMap.get(kpiSeq) + obtained);

          if (!kpiAvailableCount.has(kpiSeq)) kpiAvailableCount.set(kpiSeq, 0);
          kpiAvailableCount.set(kpiSeq, kpiAvailableCount.get(kpiSeq) + 1);
        }
      }

      const kpiBreakdown = (kpiMaster || []).map((k) => {
        const seq = parseInt(k.seq, 10);
        const obtained = kpiObtainedMap.get(seq) ?? 0;
        const availablePeriods = kpiAvailableCount.get(seq) ?? 0;

        const maxPoints = parseFloat(k.maxPoints) || 0;
        // ✅ FIX: possible points based on available periods only
        const possible = maxPoints * availablePeriods;
        const percent = possible ? Math.min(100, (obtained * 100) / possible) : 0;

        const st = statusFromPercent(percent);

        return {
          seq,
          name: String(k.name || ""),
          obtainedPoints: Math.round(obtained * 100) / 100,
          possiblePoints: Math.round(possible * 100) / 100,
          percent: Math.round(percent * 100) / 100,
          status: st,
        };
      });

      const weak = [...kpiBreakdown].sort((a, b) => a.percent - b.percent).slice(0, 3);
      const strong = [...kpiBreakdown].sort((a, b) => b.percent - a.percent).slice(0, 3);

      const insights = [
        ...weak.map((x) => ({ type: "WEAK", message: `Focus needed: ${x.name} (${x.percent}%)` })),
        ...strong.map((x) => ({ type: "STRONG", message: `Excellent: ${x.name} (${x.percent}%)` })),
      ];

      const minEligibleSlab = slabsParsed.find((s) => (s.increment ?? 0) > 0) || null;
      const curSlab = slab || null;
      const nextSlab = slabsParsed.find((s) => s.min > (curSlab?.min ?? overallPercent)) || null;
      const eligible = !!minEligibleSlab && overallPercent >= minEligibleSlab.min;
      const additionalPercentNeeded = nextSlab ? Math.max(0, nextSlab.min - overallPercent) : 0;

      const state = {
        eligible,
        minimumRequirement: minEligibleSlab
          ? { percent: minEligibleSlab.min, bandLabel: minEligibleSlab.label, incrementPoints: minEligibleSlab.increment }
          : null,
        currentStanding: curSlab
          ? { percent: Math.round(overallPercent * 100) / 100, bandLabel: curSlab.label, incrementPoints: curSlab.increment }
          : null,
        nextGoal: nextSlab
          ? {
            requiredPercent: nextSlab.min,
            bandLabel: nextSlab.label,
            incrementPoints: nextSlab.increment,
            additionalPercentNeeded: Math.round(additionalPercentNeeded * 100) / 100,
          }
          : null,
      };

      return {
        selection: { from: { year: fromY, month: fromM }, to: { year: toY, month: toM }, frequency: Frequency },
        summary: {
          obtainedPoints: Math.round(totalPointsEarned * 100) / 100,
          totalPossiblePoints: Math.round(totalPointsPossibleForAvailable * 100) / 100,
          percent: Math.round(overallPercent * 100) / 100,
          band: curSlab?.label || null,
          expectedIncrementPercent,
          // ✅ ADDED: Available periods info
          availablePeriods: availablePeriodsCount,
          totalPeriods: expectedPeriodCount,
        },
        periods,
        kpiBreakdown,
        insights,
        state,
      };
    }

    // ===================== 6) Current cycle (always) =====================
    const currentResult = await computeRange(
      cycleInfo.currentCycleStart.y,
      cycleInfo.currentCycleStart.m,
      cycleInfo.currentCycleEnd.y,
      cycleInfo.currentCycleEnd.m
    );

    // ===================== 7) Previous cycle (only if it exists for this employee) =====================
    let previousResult = null;
    if (cycleInfo.previousCycleStart && cycleInfo.previousCycleEnd) {
      previousResult = await computeRange(
        cycleInfo.previousCycleStart.y,
        cycleInfo.previousCycleStart.m,
        cycleInfo.previousCycleEnd.y,
        cycleInfo.previousCycleEnd.m
      );
    }

    return res.status(200).send({
      Status: true,
      message: "Dashboard computed",
      data: {
        employee: { ...baseEmployee, level },
        slabs,
        cycle: {
          current: { from: cycleInfo.currentCycleStart, to: cycleInfo.currentCycleEnd },
          previous: cycleInfo.previousCycleStart
            ? { from: cycleInfo.previousCycleStart, to: cycleInfo.previousCycleEnd }
            : null,
        },
        current: currentResult,
        previous: previousResult,
      },
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};
exports.getPerformanceTrendGraph = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const EmpCode =
    (req.headers?.empcode ?? "").toString().trim() ||
    (req.body?.EMPCODE ?? "").toString().trim() ||
    (req.body?.empcode ?? "").toString().trim() ||
    (req.query?.empcode ?? "").toString().trim() ||
    (req.query?.EMPCODE ?? "").toString().trim();

  const Frequency = (req.body?.Frequency ?? req.query?.Frequency ?? "MONTHLY")
    .toString()
    .trim()
    .toUpperCase();

  // ============================================================
  // ✅ ADD: Month & Year Filter (Frontend se aayega)
  // ============================================================
  const selectedMonth = parseInt(req.body?.Month || req.query?.Month || new Date().getMonth() + 1, 10);
  const selectedYear = parseInt(req.body?.Year || req.query?.Year || new Date().getFullYear(), 10);

  // Use selected values for queries
  const queryYear = selectedYear;
  const queryMonth = selectedMonth;
  const previousYear = queryYear - 1;

  if (!EmpCode) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "EMPCODE is required (header empcode or body EMPCODE)",
    });
  }

  // ============ HELPERS ============
  const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];
  const shortMonth = (m) => (MONTH_NAMES[m - 1] || "").slice(0, 3);
  const fullMonth = (m) => MONTH_NAMES[m - 1] || String(m);

  try {
    // ============ 1) Get employee's designation ============
    const [empRows] = await sequelize.query(
      `
      select top 1
        E.EMPCODE,
        ltrim(rtrim(isnull(E.EMPLOYEEDESIGNATION,''))) as EmployeeDesignation
      from EMPLOYEEMASTER E
      where ltrim(rtrim(E.EMPCODE)) = :EMPCODE
        and isnull(E.Export_Type,0) < 3 and E.LASTWOR_DATE is null
      `,
      { replacements: { EMPCODE: EmpCode } }
    );

    const emp = empRows?.[0];
    if (!emp) {
      return res.status(404).send({ Status: false, Message: "Employee not found" });
    }

    const [desRows] = await sequelize.query(
      `
      select top 1 Misc_Code as DesignationCode
      from Misc_Mst
      where Misc_Type = 95
        and isnull(export_type,0) < 3
        and ltrim(rtrim(isnull(Misc_Name,''))) = ltrim(rtrim(:DESIGNATION_NAME))
      `,
      { replacements: { DESIGNATION_NAME: emp.EmployeeDesignation } }
    );

    const designationCode = parseInt(desRows?.[0]?.DesignationCode, 10);
    if (!designationCode) {
      return res.status(200).send({
        Status: true,
        message: "No designation mapping found",
        data: [],
      });
    }

    // ============ 2) Get KPI Max Points total (per period max) ============
    const [kpiMaster] = await sequelize.query(
      `
      select isnull(sum(cast(POINTS as float)), 0) as MaxPerPeriod
      from KPI_MST
      where DESIGNATION = :DESIGNATION
        and isnull(Export_Type,1) = 1
      `,
      { replacements: { DESIGNATION: designationCode } }
    );

    const perPeriodMaxPoints = parseFloat(kpiMaster?.[0]?.MaxPerPeriod) || 0;

    if (perPeriodMaxPoints <= 0) {
      return res.status(200).send({
        Status: true,
        message: "No KPI Master defined or max points are 0",
        data: [],
      });
    }

    // buildRow function - Approver logic
    const buildRow = (label, obtained, possible, periodCount) => {
      const cappedObtained = Math.min(obtained, possible);
      const percent = possible > 0 ? (cappedObtained * 100) / possible : 0;
      return {
        label,
        value: Math.min(100, Math.round(percent * 100) / 100),
        trend: Math.min(100, Math.round(percent * 100) / 100),
        obtainedPoints: Math.round(cappedObtained * 100) / 100,
        possiblePoints: Math.round(possible * 100) / 100,
        periodCount: periodCount || 0,
      };
    };

    let data = [];

    // ============================================================
    // WEEKLY -> Selected month Week 1 to Week 4
    // ============================================================
    if (Frequency === "WEEKLY") {
      const [rows] = await sequelize.query(
        `
        select
          PERIOD_KEY,
          KPI_SEQ,
          LEVEL_TYPE,
          POINTS
        from KPI_REVIEW_POINTS
        where ltrim(rtrim(EMPCODE)) = ltrim(rtrim(:EMPCODE))
          and [YEAR] = :YEAR
          and [MONTH] = :MONTH
          and FREQUENCY = 'WEEKLY'
          and APPROVAL_STATUS = 'APPROVED'
          and isnull(Export_Type,1) = 1
        `,
        {
          replacements: {
            EMPCODE: EmpCode,
            YEAR: queryYear,
            MONTH: queryMonth,
          },
        }
      );

      const periodKpiMap = new Map();
      const periodCountMap = new Map();

      for (const r of rows || []) {
        const pk = String(r.PERIOD_KEY);
        const kpiSeq = parseInt(r.KPI_SEQ, 10);
        const levelType = String(r.LEVEL_TYPE || '').toUpperCase();
        const points = parseFloat(r.POINTS) || 0;

        if (!periodKpiMap.has(pk)) periodKpiMap.set(pk, new Map());
        if (!periodKpiMap.get(pk).has(kpiSeq)) periodKpiMap.get(pk).set(kpiSeq, { L1: 0, L2: 0 });

        if (levelType === 'L1') periodKpiMap.get(pk).get(kpiSeq).L1 = points;
        if (levelType === 'L2') periodKpiMap.get(pk).get(kpiSeq).L2 = points;

        if (!periodCountMap.has(pk)) periodCountMap.set(pk, 0);
        periodCountMap.set(pk, periodCountMap.get(pk) + 1);
      }

      const monthName = fullMonth(queryMonth);
      for (let w = 1; w <= 4; w++) {
        const pk = `W${w}`;
        const kpiMap = periodKpiMap.get(pk);
        const periodCount = periodCountMap.get(pk) || 0;

        let obtained = 0;
        if (kpiMap && periodCount > 0) {
          for (const [kpiSeq, levels] of kpiMap.entries()) {
            const l1 = levels.L1 || 0;
            const l2 = levels.L2 || 0;

            if (l1 > 0 && l2 > 0) {
              obtained += (l1 + l2) / 2;
            } else if (l1 > 0) {
              obtained += l1;
            } else if (l2 > 0) {
              obtained += l2;
            }
          }
        }

        data.push(buildRow(`${monthName} Week ${w}`, obtained, perPeriodMaxPoints, periodCount));
      }
    }

    // ============================================================
    // MONTHLY -> Selected year Jan to Dec
    // ============================================================
    else if (Frequency === "MONTHLY") {
      const [rows] = await sequelize.query(
        `
        select
          [MONTH] as M,
          KPI_SEQ,
          LEVEL_TYPE,
          POINTS
        from KPI_REVIEW_POINTS
        where ltrim(rtrim(EMPCODE)) = ltrim(rtrim(:EMPCODE))
          and [YEAR] = :YEAR
          and FREQUENCY = 'MONTHLY'
          and APPROVAL_STATUS = 'APPROVED'
          and isnull(Export_Type,1) = 1
        `,
        {
          replacements: {
            EMPCODE: EmpCode,
            YEAR: queryYear,
          },
        }
      );

      const monthKpiMap = new Map();
      const monthCountMap = new Map();

      for (const r of rows || []) {
        const m = parseInt(r.M, 10);
        const kpiSeq = parseInt(r.KPI_SEQ, 10);
        const levelType = String(r.LEVEL_TYPE || '').toUpperCase();
        const points = parseFloat(r.POINTS) || 0;

        if (!monthKpiMap.has(m)) monthKpiMap.set(m, new Map());
        if (!monthKpiMap.get(m).has(kpiSeq)) monthKpiMap.get(m).set(kpiSeq, { L1: 0, L2: 0 });

        if (levelType === 'L1') monthKpiMap.get(m).get(kpiSeq).L1 = points;
        if (levelType === 'L2') monthKpiMap.get(m).get(kpiSeq).L2 = points;

        if (!monthCountMap.has(m)) monthCountMap.set(m, 0);
        monthCountMap.set(m, monthCountMap.get(m) + 1);
      }

      for (let m = 1; m <= 12; m++) {
        const kpiMap = monthKpiMap.get(m);
        const periodCount = monthCountMap.get(m) || 0;

        let obtained = 0;
        if (kpiMap && periodCount > 0) {
          for (const [kpiSeq, levels] of kpiMap.entries()) {
            const l1 = levels.L1 || 0;
            const l2 = levels.L2 || 0;

            if (l1 > 0 && l2 > 0) {
              obtained += (l1 + l2) / 2;
            } else if (l1 > 0) {
              obtained += l1;
            } else if (l2 > 0) {
              obtained += l2;
            }
          }
        }

        data.push(buildRow(`${shortMonth(m)} ${queryYear}`, obtained, perPeriodMaxPoints, periodCount));
      }
    }

    // ============================================================
    // QUARTERLY -> Selected year Q1 to Q4
    // ============================================================
    else if (Frequency === "QUARTERLY") {
      const [rows] = await sequelize.query(
        `
        select
          PERIOD_KEY,
          KPI_SEQ,
          LEVEL_TYPE,
          POINTS
        from KPI_REVIEW_POINTS
        where ltrim(rtrim(EMPCODE)) = ltrim(rtrim(:EMPCODE))
          and [YEAR] = :YEAR
          and FREQUENCY = 'QUARTERLY'
          and APPROVAL_STATUS = 'APPROVED'
          and isnull(Export_Type,1) = 1
        `,
        {
          replacements: {
            EMPCODE: EmpCode,
            YEAR: queryYear,
          },
        }
      );

      const periodKpiMap = new Map();
      const periodCountMap = new Map();

      for (const r of rows || []) {
        const pk = String(r.PERIOD_KEY);
        const kpiSeq = parseInt(r.KPI_SEQ, 10);
        const levelType = String(r.LEVEL_TYPE || '').toUpperCase();
        const points = parseFloat(r.POINTS) || 0;

        if (!periodKpiMap.has(pk)) periodKpiMap.set(pk, new Map());
        if (!periodKpiMap.get(pk).has(kpiSeq)) periodKpiMap.get(pk).set(kpiSeq, { L1: 0, L2: 0 });

        if (levelType === 'L1') periodKpiMap.get(pk).get(kpiSeq).L1 = points;
        if (levelType === 'L2') periodKpiMap.get(pk).get(kpiSeq).L2 = points;

        if (!periodCountMap.has(pk)) periodCountMap.set(pk, 0);
        periodCountMap.set(pk, periodCountMap.get(pk) + 1);
      }

      const quarterLabels = [
        "Q1 (Jan-Mar)",
        "Q2 (Apr-Jun)",
        "Q3 (Jul-Sep)",
        "Q4 (Oct-Dec)",
      ];

      for (let q = 1; q <= 4; q++) {
        const pk = `Q${q}`;
        const kpiMap = periodKpiMap.get(pk);
        const periodCount = periodCountMap.get(pk) || 0;

        let obtained = 0;
        if (kpiMap && periodCount > 0) {
          for (const [kpiSeq, levels] of kpiMap.entries()) {
            const l1 = levels.L1 || 0;
            const l2 = levels.L2 || 0;

            if (l1 > 0 && l2 > 0) {
              obtained += (l1 + l2) / 2;
            } else if (l1 > 0) {
              obtained += l1;
            } else if (l2 > 0) {
              obtained += l2;
            }
          }
        }

        data.push(
          buildRow(`${quarterLabels[q - 1]} ${queryYear}`, obtained, perPeriodMaxPoints, periodCount)
        );
      }
    }

    // ============================================================
    // HALF_YEARLY -> H1 (Jan-Jun) + H2 (Jul-Dec) of selected year
    // ============================================================
    else if (Frequency === "HALF_YEARLY") {
      const [rows] = await sequelize.query(
        `
        select
          PERIOD_KEY,
          KPI_SEQ,
          LEVEL_TYPE,
          POINTS
        from KPI_REVIEW_POINTS
        where ltrim(rtrim(EMPCODE)) = ltrim(rtrim(:EMPCODE))
          and [YEAR] = :YEAR
          and FREQUENCY = 'HALF_YEARLY'
          and APPROVAL_STATUS = 'APPROVED'
          and isnull(Export_Type,1) = 1
        `,
        {
          replacements: {
            EMPCODE: EmpCode,
            YEAR: queryYear,
          },
        }
      );

      const periodKpiMap = new Map();
      const periodCountMap = new Map();

      for (const r of rows || []) {
        const pk = String(r.PERIOD_KEY);
        const kpiSeq = parseInt(r.KPI_SEQ, 10);
        const levelType = String(r.LEVEL_TYPE || '').toUpperCase();
        const points = parseFloat(r.POINTS) || 0;

        if (!periodKpiMap.has(pk)) periodKpiMap.set(pk, new Map());
        if (!periodKpiMap.get(pk).has(kpiSeq)) periodKpiMap.get(pk).set(kpiSeq, { L1: 0, L2: 0 });

        if (levelType === 'L1') periodKpiMap.get(pk).get(kpiSeq).L1 = points;
        if (levelType === 'L2') periodKpiMap.get(pk).get(kpiSeq).L2 = points;

        if (!periodCountMap.has(pk)) periodCountMap.set(pk, 0);
        periodCountMap.set(pk, periodCountMap.get(pk) + 1);
      }

      // H1 = Jan-Jun
      let h1Total = 0;
      let h1Count = 0;
      const h1KpiMap = periodKpiMap.get("H1");
      h1Count = periodCountMap.get("H1") || 0;
      if (h1KpiMap && h1Count > 0) {
        for (const [kpiSeq, levels] of h1KpiMap.entries()) {
          const l1 = levels.L1 || 0;
          const l2 = levels.L2 || 0;

          if (l1 > 0 && l2 > 0) {
            h1Total += (l1 + l2) / 2;
          } else if (l1 > 0) {
            h1Total += l1;
          } else if (l2 > 0) {
            h1Total += l2;
          }
        }
      }

      // H2 = Jul-Dec
      let h2Total = 0;
      let h2Count = 0;
      const h2KpiMap = periodKpiMap.get("H2");
      h2Count = periodCountMap.get("H2") || 0;
      if (h2KpiMap && h2Count > 0) {
        for (const [kpiSeq, levels] of h2KpiMap.entries()) {
          const l1 = levels.L1 || 0;
          const l2 = levels.L2 || 0;

          if (l1 > 0 && l2 > 0) {
            h2Total += (l1 + l2) / 2;
          } else if (l1 > 0) {
            h2Total += l1;
          } else if (l2 > 0) {
            h2Total += l2;
          }
        }
      }

      data.push(buildRow(`H1 (Jan-Jun) ${queryYear}`, h1Total, perPeriodMaxPoints, h1Count));
      data.push(buildRow(`H2 (Jul-Dec) ${queryYear}`, h2Total, perPeriodMaxPoints, h2Count));
    }

    // ============================================================
    // YEARLY -> Previous year + Selected year
    // ============================================================
    else if (Frequency === "YEARLY") {
      const [rows] = await sequelize.query(
        `
        select
          [YEAR] as Y,
          KPI_SEQ,
          LEVEL_TYPE,
          POINTS
        from KPI_REVIEW_POINTS
        where ltrim(rtrim(EMPCODE)) = ltrim(rtrim(:EMPCODE))
          and [YEAR] in (:PREV_YEAR, :CUR_YEAR)
          and FREQUENCY = 'YEARLY'
          and APPROVAL_STATUS = 'APPROVED'
          and isnull(Export_Type,1) = 1
        `,
        {
          replacements: {
            EMPCODE: EmpCode,
            PREV_YEAR: previousYear,
            CUR_YEAR: queryYear,
          },
        }
      );

      const yearKpiMap = new Map();
      const yearCountMap = new Map();

      for (const r of rows || []) {
        const y = parseInt(r.Y, 10);
        const kpiSeq = parseInt(r.KPI_SEQ, 10);
        const levelType = String(r.LEVEL_TYPE || '').toUpperCase();
        const points = parseFloat(r.POINTS) || 0;

        if (!yearKpiMap.has(y)) yearKpiMap.set(y, new Map());
        if (!yearKpiMap.get(y).has(kpiSeq)) yearKpiMap.get(y).set(kpiSeq, { L1: 0, L2: 0 });

        if (levelType === 'L1') yearKpiMap.get(y).get(kpiSeq).L1 = points;
        if (levelType === 'L2') yearKpiMap.get(y).get(kpiSeq).L2 = points;

        if (!yearCountMap.has(y)) yearCountMap.set(y, 0);
        yearCountMap.set(y, yearCountMap.get(y) + 1);
      }

      // Previous year
      let prevObtained = 0;
      let prevCount = 0;
      const prevKpiMap = yearKpiMap.get(previousYear);
      prevCount = yearCountMap.get(previousYear) || 0;
      if (prevKpiMap && prevCount > 0) {
        for (const [kpiSeq, levels] of prevKpiMap.entries()) {
          const l1 = levels.L1 || 0;
          const l2 = levels.L2 || 0;

          if (l1 > 0 && l2 > 0) {
            prevObtained += (l1 + l2) / 2;
          } else if (l1 > 0) {
            prevObtained += l1;
          } else if (l2 > 0) {
            prevObtained += l2;
          }
        }
      }

      // Current year
      let curObtained = 0;
      let curCount = 0;
      const curKpiMap = yearKpiMap.get(queryYear);
      curCount = yearCountMap.get(queryYear) || 0;
      if (curKpiMap && curCount > 0) {
        for (const [kpiSeq, levels] of curKpiMap.entries()) {
          const l1 = levels.L1 || 0;
          const l2 = levels.L2 || 0;

          if (l1 > 0 && l2 > 0) {
            curObtained += (l1 + l2) / 2;
          } else if (l1 > 0) {
            curObtained += l1;
          } else if (l2 > 0) {
            curObtained += l2;
          }
        }
      }

      data.push(buildRow(`${previousYear}`, prevObtained, perPeriodMaxPoints, prevCount));
      data.push(buildRow(`${queryYear}`, curObtained, perPeriodMaxPoints, curCount));
    }

    // ============================================================
    // DEFAULT -> Fallback to monthly
    // ============================================================
    else {
      return res.status(400).send({
        Status: false,
        Message: `Invalid Frequency: ${Frequency}. Allowed: WEEKLY, MONTHLY, QUARTERLY, HALF_YEARLY, YEARLY`,
      });
    }

    return res.status(200).send({
      Status: true,
      message: "Performance trend graph loaded",
      frequency: Frequency,
      selectedYear: queryYear,
      selectedMonth: queryMonth,
      data,
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({
      Status: false,
      Message: "Internal Server Error",
    });
  } finally {
    await sequelize?.close();
  }
};


exports.getActiveReviewFrequency = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const EMPCODE = req.body?.EMPCODE || req.query?.EMPCODE || req.headers?.empcode;

  if (!EMPCODE) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "EMPCODE is required" });
  }

  try {
    // First get employee's designation
    const [empRows] = await sequelize.query(
      `
      select top 1
        E.EMPCODE,
        ltrim(rtrim(isnull(E.EMPLOYEEDESIGNATION,''))) as EmployeeDesignation
      from EMPLOYEEMASTER E
      where ltrim(rtrim(E.EMPCODE)) = :EMPCODE
        and isnull(E.Export_Type,0) < 3 AND E.LASTWOR_DATE IS NULL 
      `,
      { replacements: { EMPCODE } }
    );

    const emp = empRows?.[0];
    if (!emp) {
      await sequelize?.close();
      return res.status(404).send({ Status: false, Message: "Employee not found" });
    }

    // Get designation code
    const [desRows] = await sequelize.query(
      `
      select top 1 Misc_Code as DesignationCode
      from Misc_Mst
      where Misc_Type = 95
        and isnull(export_type,0) < 3
        and ltrim(rtrim(isnull(Misc_Name,''))) = ltrim(rtrim(:DESIGNATION_NAME))
      `,
      { replacements: { DESIGNATION_NAME: emp.EmployeeDesignation } }
    );

    const designationCode = parseInt(desRows?.[0]?.DesignationCode, 10);
    if (!designationCode) {
      await sequelize?.close();
      return res.status(200).send({
        Status: true,
        frequency: "MONTHLY", // Default fallback
        message: "No designation mapping found, using default MONTHLY",
      });
    }

    // Get the most recent active frequency for this designation
    const [freqRows] = await sequelize.query(
      `
      select top 1 FREQUENCY
      from KPI_REVIEW_POINTS
      where DESIGNATION = :DESIGNATION
        and isnull(Export_Type,1) = 1
      group by FREQUENCY
      order by max([YEAR]) desc, max([MONTH]) desc
      `,
      { replacements: { DESIGNATION: designationCode } }
    );

    const activeFrequency = freqRows?.[0]?.FREQUENCY || "MONTHLY";

    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      frequency: activeFrequency,
      designationCode,
      designationName: emp.EmployeeDesignation,
    });
  } catch (e) {
    console.log(e);
    await sequelize?.close();
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  }
};



exports.saveEmployeeDailyTask = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const t = await sequelize.transaction();
  const data = req.body.formData;
  console.log(data, "Incoming Daily Task data");

  try {
    let targetUTD = data.UTD;

    // ---------- Approve/Reject karne wale ka naam ----------
    let actionBy = (req.headers.name || "").toString().replace(/\s+/g, " ").trim() || null;

    if (!actionBy) {
      const loginEmpCode = String(req.headers.empcode || "").trim();
      if (loginEmpCode) {
        const [empRow] = await sequelize.query(
          `SELECT TOP 1 LTRIM(RTRIM(CONCAT(ISNULL(EMPFIRSTNAME,''), ' ', ISNULL(EMPLASTNAME,'')))) AS Name
             FROM EMPLOYEEMASTER
            WHERE LTRIM(RTRIM(EMPCODE)) = :code AND ISNULL(Export_Type,0) < 3`,
          {
            replacements: { code: loginEmpCode },
            type: sequelize.QueryTypes.SELECT,
            transaction: t,
          }
        );
        actionBy = (empRow?.Name || "").replace(/\s+/g, " ").trim() || null;
      }
    }
    console.log("ACTION_BY:", actionBy, "| empcode:", req.headers.empcode, "| name:", req.headers.name);

    if (targetUTD) {
      // ---------- UPDATE ----------
      await sequelize.query(
        `UPDATE Employee_Daily_Task SET
            Emp_Name        = :Emp_Name,
            Emp_Code        = :Emp_Code,
            Emp_date        = :Emp_date,
            Task            = :Task,
            Task_Desc       = :Task_Desc,
            Task_Type       = :Task_Type,
            Status          = :Status,
            Est_Duration    = :Est_Duration,
            Started_Time    = :Started_Time,
            Ending_Time     = :Ending_Time,
            Act_Duration    = :Act_Duration,
            Paused_Duration = :Paused_Duration,
            Act_Duration_Base = :Act_Duration_Base,
            Paused_Duration_Base = :Paused_Duration_Base,
            Timer_State     = :Timer_State,
            Last_Action_At  = :Last_Action_At,
            Emp_Remark      = :Emp_Remark,
            Remark_TL       = :Remark_TL,
            Remark_CTO      = :Remark_CTO,
            Remark_GM       = :Remark_GM,
            Remark_CEO      = :Remark_CEO,
            Remark_Director = :Remark_Director,
            Status_Flag_TL       = :Status_Flag_TL,
            Status_Flag_CTO      = :Status_Flag_CTO,
            Status_Flag_GM       = :Status_Flag_GM,
            Status_Flag_CEO      = :Status_Flag_CEO,
            Status_Flag_Director = :Status_Flag_Director,

            Action_By_TL = CASE WHEN :Action_Flag = 'Status_Flag_TL' AND :Status_Flag_TL IS NOT NULL
              AND (ISNULL(:Status_Flag_TL,'') <> ISNULL(Status_Flag_TL,'') OR ISNULL(:Remark_TL,'') <> ISNULL(Remark_TL,'') OR Action_By_TL IS NULL)
              THEN :Action_By ELSE Action_By_TL END,
            Action_At_TL = CASE WHEN :Action_Flag = 'Status_Flag_TL' AND :Status_Flag_TL IS NOT NULL
              AND (ISNULL(:Status_Flag_TL,'') <> ISNULL(Status_Flag_TL,'') OR ISNULL(:Remark_TL,'') <> ISNULL(Remark_TL,'') OR Action_At_TL IS NULL)
              THEN GETDATE() ELSE Action_At_TL END,

            Action_By_CTO = CASE WHEN :Action_Flag = 'Status_Flag_CTO' AND :Status_Flag_CTO IS NOT NULL
              AND (ISNULL(:Status_Flag_CTO,'') <> ISNULL(Status_Flag_CTO,'') OR ISNULL(:Remark_CTO,'') <> ISNULL(Remark_CTO,'') OR Action_By_CTO IS NULL)
              THEN :Action_By ELSE Action_By_CTO END,
            Action_At_CTO = CASE WHEN :Action_Flag = 'Status_Flag_CTO' AND :Status_Flag_CTO IS NOT NULL
              AND (ISNULL(:Status_Flag_CTO,'') <> ISNULL(Status_Flag_CTO,'') OR ISNULL(:Remark_CTO,'') <> ISNULL(Remark_CTO,'') OR Action_At_CTO IS NULL)
              THEN GETDATE() ELSE Action_At_CTO END,

            Action_By_Director = CASE WHEN :Action_Flag = 'Status_Flag_Director' AND :Status_Flag_Director IS NOT NULL
              AND (ISNULL(:Status_Flag_Director,'') <> ISNULL(Status_Flag_Director,'') OR ISNULL(:Remark_Director,'') <> ISNULL(Remark_Director,'') OR Action_By_Director IS NULL)
              THEN :Action_By ELSE Action_By_Director END,
            Action_At_Director = CASE WHEN :Action_Flag = 'Status_Flag_Director' AND :Status_Flag_Director IS NOT NULL
              AND (ISNULL(:Status_Flag_Director,'') <> ISNULL(Status_Flag_Director,'') OR ISNULL(:Remark_Director,'') <> ISNULL(Remark_Director,'') OR Action_At_Director IS NULL)
              THEN GETDATE() ELSE Action_At_Director END,

            Image1          = :Image1,
            Image2          = :Image2,
            Image3          = :Image3,
            ExcelFile       = :ExcelFile,
            emp_pending_task_date = :emp_pending_task_date,
            QA_REMARK       = :QA_REMARK,
            QA_UPDATE_DATE  = :QA_UPDATE_DATE,
            Manager_Task_UPD = ISNULL(:Manager_Task_UPD, Manager_Task_UPD),
            Assigned_By      = ISNULL(:Assigned_By, Assigned_By),
            Loc_Code        = :Loc_Code
        WHERE UTD = :UTD`,
        {
          replacements: {
            Emp_Name: data.Emp_Name || null,
            Emp_Code: data.Emp_Code || null,
            Emp_date: data.Emp_date || null,
            Task: data.Task || null,
            Task_Desc: data.Task_Desc || null,
            Task_Type: data.Task_Type || null,
            Status: data.Status || null,
            Est_Duration: data.Est_Duration || null,
            Started_Time: data.Started_Time || null,
            Ending_Time: data.Ending_Time || null,
            Act_Duration: data.Act_Duration || null,
            Paused_Duration: data.Paused_Duration || null,
            Act_Duration_Base: data.Act_Duration_Base || null,
            Paused_Duration_Base: data.Paused_Duration_Base || null,
            Timer_State: data.Timer_State || null,
            Last_Action_At: data.Last_Action_At || null,
            Emp_Remark: data.Emp_Remark || null,
            Remark_TL: data.Remark_TL || null,
            Remark_CTO: data.Remark_CTO || null,
            Remark_GM: data.Remark_GM || null,
            Remark_CEO: data.Remark_CEO || null,
            Remark_Director: data.Remark_Director || null,
            Status_Flag_TL: data.Status_Flag_TL || null,
            Status_Flag_CTO: data.Status_Flag_CTO || null,
            Status_Flag_GM: data.Status_Flag_GM || null,
            Status_Flag_CEO: data.Status_Flag_CEO || null,
            Status_Flag_Director: data.Status_Flag_Director || null,
            Image1: data.Image1 || null,
            Image2: data.Image2 || null,
            Image3: data.Image3 || null,
            ExcelFile: data.ExcelFile || null,
            emp_pending_task_date: data.emp_pending_task_date || null,
            QA_REMARK: data.QA_REMARK || null,
            QA_UPDATE_DATE: data.QA_UPDATE_DATE || null,
            Manager_Task_UPD: data.Manager_Task_UPD || null,
            Assigned_By: data.Assigned_By || null,
            Loc_Code: data.Loc_Code || null,
            Action_By: actionBy,                         // ✅ ye missing tha
            Action_Flag: data.Action_Flag || null,
            UTD: targetUTD,
          },
          transaction: t,
        }
      );
    } else {
      // ---------- INSERT ----------
      const insertResult = await sequelize.query(
        `INSERT INTO Employee_Daily_Task (
            Emp_Name, Emp_Code, Emp_date, Task,
            Task_Desc, Task_Type, Status,
            Est_Duration, Started_Time, Ending_Time,
            Act_Duration, Paused_Duration,
            Act_Duration_Base, Paused_Duration_Base,
            Timer_State, Last_Action_At,
            Emp_Remark, Remark_TL, Remark_CTO, Remark_GM, Remark_CEO, Remark_Director,
            Status_Flag_TL, Status_Flag_CTO, Status_Flag_GM, Status_Flag_CEO, Status_Flag_Director,
            Image1, Image2, Image3, ExcelFile,
            emp_pending_task_date, QA_REMARK, QA_UPDATE_DATE,Manager_Task_UPD,Assigned_By,
            Loc_Code, Create_by, Created_At
        )
        OUTPUT INSERTED.UTD
        VALUES (
            :Emp_Name, :Emp_Code, :Emp_date, :Task,
            :Task_Desc, :Task_Type, :Status,
            :Est_Duration, :Started_Time, :Ending_Time,
            :Act_Duration, :Paused_Duration,
            :Act_Duration_Base, :Paused_Duration_Base,
            :Timer_State, :Last_Action_At,
            :Emp_Remark, :Remark_TL, :Remark_CTO, :Remark_GM, :Remark_CEO, :Remark_Director,
            :Status_Flag_TL, :Status_Flag_CTO, :Status_Flag_GM, :Status_Flag_CEO, :Status_Flag_Director,
            :Image1, :Image2, :Image3, :ExcelFile,
            :emp_pending_task_date, :QA_REMARK, :QA_UPDATE_DATE,:Manager_Task_UPD,:Assigned_By,
            :Loc_Code, :Create_by, GETDATE()
        )`,
        {
          replacements: {
            Emp_Name: data.Emp_Name || null,
            Emp_Code: data.Emp_Code || null,
            Emp_date: data.Emp_date || null,
            Task: data.Task || null,
            Task_Desc: data.Task_Desc || null,
            Task_Type: data.Task_Type || null,
            Status: data.Status || null,
            Est_Duration: data.Est_Duration || null,
            Started_Time: data.Started_Time || null,
            Ending_Time: data.Ending_Time || null,
            Act_Duration: data.Act_Duration || null,
            Paused_Duration: data.Paused_Duration || null,
            Act_Duration_Base: data.Act_Duration_Base || null,
            Paused_Duration_Base: data.Paused_Duration_Base || null,
            Timer_State: data.Timer_State || null,
            Last_Action_At: data.Last_Action_At || null,
            Emp_Remark: data.Emp_Remark || null,
            Remark_TL: data.Remark_TL || null,
            Remark_CTO: data.Remark_CTO || null,
            Remark_GM: data.Remark_GM || null,
            Remark_CEO: data.Remark_CEO || null,
            Remark_Director: data.Remark_Director || null,
            Status_Flag_TL: data.Status_Flag_TL || null,
            Status_Flag_CTO: data.Status_Flag_CTO || null,
            Status_Flag_GM: data.Status_Flag_GM || null,
            Status_Flag_CEO: data.Status_Flag_CEO || null,
            Status_Flag_Director: data.Status_Flag_Director || null,
            Image1: data.Image1 || null,
            Image2: data.Image2 || null,
            Image3: data.Image3 || null,
            ExcelFile: data.ExcelFile || null,
            emp_pending_task_date: data.emp_pending_task_date || null,
            QA_REMARK: data.QA_REMARK || null,
            QA_UPDATE_DATE: data.QA_UPDATE_DATE || null,
            Manager_Task_UPD: data.Manager_Task_UPD || null,
            Assigned_By: data.Assigned_By || null,
            Loc_Code: data.Loc_Code || null,
            Create_by: data.Emp_Code || null,
          },
          transaction: t,
          type: sequelize.QueryTypes.INSERT,
        }
      );
      var newUTD = insertResult?.[0]?.[0]?.UTD ?? insertResult?.[0]?.UTD;
      targetUTD = newUTD;
    }

    await t.commit();
    res.status(200).send({
      Status: true,
      Message: data.UTD ? "Task updated successfully" : "Task saved successfully",
      Result: { UTD: targetUTD },
    });
  } catch (error) {
    console.error("Error in saveEmployeeDailyTask:", error);
    if (t) await t.rollback();
    res.status(500).send({
      Status: false,
      Message: "Error occurred while saving task",
      Result: null,
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.getEmployeeDailyTask = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Emp_Code, Emp_date } = req.body;

  try {
    const result = await sequelize.query(
      `SELECT * FROM Employee_Daily_Task
             WHERE Emp_Code = :Emp_Code
             ${Emp_date ? "AND Emp_date = :Emp_date" : ""}
             ORDER BY UTD DESC`,
      {
        replacements: { Emp_Code, Emp_date },
        type: sequelize.QueryTypes.SELECT,
      }
    );

    res.status(200).send({
      Status: true,
      Message: "Data fetched successfully",
      Result: result,
    });
  } catch (error) {
    console.error("Error in getEmployeeDailyTask:", error);
    res.status(500).send({
      Status: false,
      Message: "Error occurred while fetching task",
      Result: null,
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

// exports.getEmployeePendingTasks
exports.getEmployeePendingTasks = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Emp_Code } = req.body;

  try {
    const result = await sequelize.query(
      `SELECT * FROM Employee_Daily_Task
       WHERE Emp_Code = :Emp_Code
       AND Status = '3'
       ORDER BY Emp_date DESC, UTD DESC`,
      {
        replacements: { Emp_Code },
        type: sequelize.QueryTypes.SELECT,
      }
    );

    res.status(200).send({
      Status: true,
      Message: "Data fetched successfully",
      Result: result,
    });
  } catch (error) {
    console.error("Error in getEmployeePendingTasks:", error);
    res.status(500).send({
      Status: false,
      Message: "Error occurred while fetching pending tasks",
      Result: null,
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};


 
// exports.getManagerViewDataTask = async function (req, res) {
//   const sequelize = await dbname(req, req.headers.compcode);
//   const { loc_code, dateFrom, dateTo, Emp_Code, DESIGNATION } = req.body;

//   const currentUserEmpCode =
//     req.headers.empcode || req.headers.EMPCODE || req.headers.name;

//   try {
//     let empCodeCondition = "";
//     let replacements = { loc_code, dateFrom, dateTo };

//     if (Emp_Code && Emp_Code.trim() !== "") {
//       const empCodes = Emp_Code.split(",").map((code) => code.trim()).filter(Boolean);
//       if (empCodes.length > 0) {
//         const empPlaceholders = empCodes.map((_, index) => `:empCode${index}`).join(",");
//         empCodeCondition = `AND edt.Emp_Code IN (${empPlaceholders})`;
//         empCodes.forEach((code, index) => {
//           replacements[`empCode${index}`] = code;
//         });
//       }
//     } else {
//       empCodeCondition = `
//         AND EXISTS (
//           SELECT 1 FROM EMPLOYEEMASTER em 
//           WHERE LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
//           AND (
//             LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
//             OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
//             OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
//           )
//         )
//       `;
//       replacements.currentUserEmpCode = currentUserEmpCode;
//     }

//     // ✅ MAIN QUERY
//     const result = await sequelize.query(
//       `SELECT 
//          edt.*,
//          LTRIM(RTRIM(r1.EMPLOYEEDESIGNATION)) AS Reporting_1_Designation,
//          LTRIM(RTRIM(r2.EMPLOYEEDESIGNATION)) AS Reporting_2_Designation,
//          LTRIM(RTRIM(r3.EMPLOYEEDESIGNATION)) AS Reporting_3_Designation
//        FROM Employee_Daily_Task edt
//        LEFT JOIN EMPLOYEEMASTER em ON LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
//        LEFT JOIN EMPLOYEEMASTER r1 ON LTRIM(RTRIM(r1.EMPCODE)) = LTRIM(RTRIM(em.Reporting_1))
//        LEFT JOIN EMPLOYEEMASTER r2 ON LTRIM(RTRIM(r2.EMPCODE)) = LTRIM(RTRIM(em.Reporting_2))
//        LEFT JOIN EMPLOYEEMASTER r3 ON LTRIM(RTRIM(r3.EMPCODE)) = LTRIM(RTRIM(em.Reporting_3))
//        WHERE edt.Emp_date BETWEEN :dateFrom AND :dateTo
//        ${loc_code ? "AND edt.Loc_Code = :loc_code" : ""}
//        ${empCodeCondition}
//        ORDER BY edt.Emp_date DESC, edt.UTD DESC`,
//       { replacements, type: sequelize.QueryTypes.SELECT }
//     );

//     // ✅ Header designations — Emp_Code ke hisaab se filter
//     let headerEmpCondition = "";
//     let headerReplacements = { currentUserEmpCode };

//     if (Emp_Code && Emp_Code.trim() !== "") {
//       // Specific employees selected → sirf unhi ki designations
//       const empCodes = Emp_Code.split(",").map((c) => c.trim()).filter(Boolean);
//       if (empCodes.length > 0) {
//         const placeholders = empCodes.map((_, i) => `:hEmp${i}`).join(",");
//         headerEmpCondition = `AND LTRIM(RTRIM(em.EMPCODE)) IN (${placeholders})`;
//         empCodes.forEach((code, i) => {
//           headerReplacements[`hEmp${i}`] = code;
//         });
//       }
//     } else {
//       // "All" → current user ke saare reportees
//       headerEmpCondition = `
//         AND (
//           LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
//           OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
//           OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
//         )
//       `;
//     }

//     const headerRows = await sequelize.query(
//       `SELECT DISTINCT
//          LTRIM(RTRIM(r1.EMPLOYEEDESIGNATION)) AS Reporting_1_Designation,
//          LTRIM(RTRIM(r2.EMPLOYEEDESIGNATION)) AS Reporting_2_Designation,
//          LTRIM(RTRIM(r3.EMPLOYEEDESIGNATION)) AS Reporting_3_Designation
//        FROM EMPLOYEEMASTER em
//        LEFT JOIN EMPLOYEEMASTER r1 ON LTRIM(RTRIM(r1.EMPCODE)) = LTRIM(RTRIM(em.Reporting_1))
//        LEFT JOIN EMPLOYEEMASTER r2 ON LTRIM(RTRIM(r2.EMPCODE)) = LTRIM(RTRIM(em.Reporting_2))
//        LEFT JOIN EMPLOYEEMASTER r3 ON LTRIM(RTRIM(r3.EMPCODE)) = LTRIM(RTRIM(em.Reporting_3))
//        WHERE ISNULL(em.Export_Type, 0) < 3
//          AND em.LASTWOR_DATE IS NULL
//          ${headerEmpCondition}`,
//       {
//         replacements: headerReplacements,
//         type: sequelize.QueryTypes.SELECT,
//       }
//     );

//     const r1Set = new Set();
//     const r2Set = new Set();
//     const r3Set = new Set();
//     for (const row of headerRows || []) {
//       if (row.Reporting_1_Designation) r1Set.add(row.Reporting_1_Designation);
//       if (row.Reporting_2_Designation) r2Set.add(row.Reporting_2_Designation);
//       if (row.Reporting_3_Designation) r3Set.add(row.Reporting_3_Designation);
//     }

//     const headerDesignations = {
//       Reporting_1_Designation: Array.from(r1Set).join(" / "),
//       Reporting_2_Designation: Array.from(r2Set).join(" / "),
//       Reporting_3_Designation: Array.from(r3Set).join(" / "),
//     };

//     // ✅ Reporting employees
//     let reportingEmployeeCondition = "";
//     let reportingReplacements = { loc_code, dateFrom, dateTo };

//     if (!Emp_Code || Emp_Code.trim() === "") {
//       reportingEmployeeCondition = `
//         AND EXISTS (
//           SELECT 1 FROM EMPLOYEEMASTER em 
//           WHERE LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
//           AND (
//             LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
//             OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
//             OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
//           )
//         )
//       `;
//       reportingReplacements.currentUserEmpCode = currentUserEmpCode;
//     }

//     const reportingEmployees = await sequelize.query(
//       `SELECT DISTINCT
//           LTRIM(RTRIM(edt.Emp_Code)) AS Emp_Code,
//           LTRIM(RTRIM(edt.Emp_Name)) AS Emp_Name
//        FROM Employee_Daily_Task edt
//        WHERE edt.Emp_date BETWEEN :dateFrom AND :dateTo
//        ${loc_code ? "AND edt.Loc_Code = :loc_code" : ""}
//        AND edt.Emp_Code IS NOT NULL
//        AND LTRIM(RTRIM(edt.Emp_Code)) <> ''
//        ${reportingEmployeeCondition}
//        ORDER BY LTRIM(RTRIM(edt.Emp_Code))`,
//       {
//         replacements: reportingReplacements,
//         type: sequelize.QueryTypes.SELECT,
//       }
//     );

//     // ✅ Response
//     if (Emp_Code && Emp_Code.trim() !== "") {
//       const selectedEmpCodes = Emp_Code.split(",").map(code => code.trim()).filter(Boolean);
//       const filteredReportingEmployees = reportingEmployees.filter(emp =>
//         selectedEmpCodes.includes(emp.Emp_Code)
//       );

//       res.status(200).send({
//         Status: true,
//         Message: "Data fetched successfully",
//         Result: result,
//         reportingEmployees: filteredReportingEmployees,
//         totalReporting: filteredReportingEmployees.length,
//         headerDesignations,
//       });
//     } else {
//       res.status(200).send({
//         Status: true,
//         Message: "Data fetched successfully",
//         Result: result,
//         reportingEmployees: reportingEmployees,
//         totalReporting: reportingEmployees.length,
//         headerDesignations,
//       });
//     }

//   } catch (error) {
//     console.error("Error in getManagerViewTask:", error);
//     res.status(500).send({
//       Status: false,
//       Message: "Error occurred while fetching manager view data",
//       Result: null
//     });
//   } finally {
//     if (sequelize) await sequelize.close();
//   }
// };

exports.getManagerViewDataTask = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { loc_code, dateFrom, dateTo, Emp_Code, Designation } = req.body;

  const currentUserEmpCode =
    req.headers.empcode || req.headers.EMPCODE || req.headers.name;

  try {
    // ============================================================
    // ✅ Designation codes -> names (Misc_Mst Type=95)
    // ============================================================
    let designationNames = [];
    if (Designation && String(Designation).trim() !== "") {
      const desCodes = String(Designation)
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean)
        .map((c) => parseInt(c, 10))
        .filter(Number.isFinite);

      if (desCodes.length > 0) {
        const desPlaceholders = desCodes.map((_, i) => `:desCode${i}`).join(",");
        const desReplacements = {};
        desCodes.forEach((code, i) => {
          desReplacements[`desCode${i}`] = code;
        });

        const [desRows] = await sequelize.query(
          `SELECT LTRIM(RTRIM(Misc_Name)) AS Misc_Name
             FROM Misc_Mst
            WHERE Misc_Type = 95 AND Misc_Code IN (${desPlaceholders})`,
          { replacements: desReplacements }
        );
        designationNames = (desRows || []).map((r) => r.Misc_Name).filter(Boolean);
      }
    }

    let empCodeCondition = "";
    let replacements = { loc_code, dateFrom, dateTo };

    if (Emp_Code && Emp_Code.trim() !== "") {
      const empCodes = Emp_Code.split(",").map((code) => code.trim()).filter(Boolean);
      if (empCodes.length > 0) {
        const empPlaceholders = empCodes.map((_, index) => `:empCode${index}`).join(",");
        empCodeCondition = `AND edt.Emp_Code IN (${empPlaceholders})`;
        empCodes.forEach((code, index) => {
          replacements[`empCode${index}`] = code;
        });
      }
    } else {
      empCodeCondition = `
        AND EXISTS (
          SELECT 1 FROM EMPLOYEEMASTER em 
          WHERE LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
          AND (
            LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
          )
        )
      `;
      replacements.currentUserEmpCode = currentUserEmpCode;
    }

    // ✅ Designation condition (main query ke liye)
    let designationCondition = "";
    if (designationNames.length > 0) {
      const namePlaceholders = designationNames.map((_, i) => `:desName${i}`).join(",");
      designationCondition = `
        AND EXISTS (
          SELECT 1 FROM EMPLOYEEMASTER emd
          WHERE LTRIM(RTRIM(emd.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
            AND LTRIM(RTRIM(emd.EMPLOYEEDESIGNATION)) IN (${namePlaceholders})
        )
      `;
      designationNames.forEach((name, i) => {
        replacements[`desName${i}`] = name;
      });
    }

    // ✅ MAIN QUERY
    const result = await sequelize.query(
      `SELECT 
         edt.*,
         LTRIM(RTRIM(r1.EMPLOYEEDESIGNATION)) AS Reporting_1_Designation,
         LTRIM(RTRIM(r2.EMPLOYEEDESIGNATION)) AS Reporting_2_Designation,
         LTRIM(RTRIM(r3.EMPLOYEEDESIGNATION)) AS Reporting_3_Designation
       FROM Employee_Daily_Task edt
       LEFT JOIN EMPLOYEEMASTER em ON LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
       LEFT JOIN EMPLOYEEMASTER r1 ON LTRIM(RTRIM(r1.EMPCODE)) = LTRIM(RTRIM(em.Reporting_1))
       LEFT JOIN EMPLOYEEMASTER r2 ON LTRIM(RTRIM(r2.EMPCODE)) = LTRIM(RTRIM(em.Reporting_2))
       LEFT JOIN EMPLOYEEMASTER r3 ON LTRIM(RTRIM(r3.EMPCODE)) = LTRIM(RTRIM(em.Reporting_3))
       WHERE edt.Emp_date BETWEEN :dateFrom AND :dateTo
       ${loc_code ? "AND edt.Loc_Code = :loc_code" : ""}
       ${empCodeCondition}
       ${designationCondition}
       ORDER BY edt.Emp_date ASC, edt.UTD ASC`,
      { replacements, type: sequelize.QueryTypes.SELECT }
    );

    // ✅ Header designations — Emp_Code ke hisaab se filter
    let headerEmpCondition = "";
    let headerReplacements = { currentUserEmpCode };

    if (Emp_Code && Emp_Code.trim() !== "") {
      const empCodes = Emp_Code.split(",").map((c) => c.trim()).filter(Boolean);
      if (empCodes.length > 0) {
        const placeholders = empCodes.map((_, i) => `:hEmp${i}`).join(",");
        headerEmpCondition = `AND LTRIM(RTRIM(em.EMPCODE)) IN (${placeholders})`;
        empCodes.forEach((code, i) => {
          headerReplacements[`hEmp${i}`] = code;
        });
      }
    } else {
      headerEmpCondition = `
        AND (
          LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
          OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
          OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
        )
      `;
    }

    // ✅ Designation condition (header query ke liye)
    if (designationNames.length > 0) {
      const namePlaceholders = designationNames.map((_, i) => `:hDesName${i}`).join(",");
      headerEmpCondition += `
        AND LTRIM(RTRIM(em.EMPLOYEEDESIGNATION)) IN (${namePlaceholders})
      `;
      designationNames.forEach((name, i) => {
        headerReplacements[`hDesName${i}`] = name;
      });
    }

    const headerRows = await sequelize.query(
      `SELECT DISTINCT
         LTRIM(RTRIM(r1.EMPLOYEEDESIGNATION)) AS Reporting_1_Designation,
         LTRIM(RTRIM(r2.EMPLOYEEDESIGNATION)) AS Reporting_2_Designation,
         LTRIM(RTRIM(r3.EMPLOYEEDESIGNATION)) AS Reporting_3_Designation
       FROM EMPLOYEEMASTER em
       LEFT JOIN EMPLOYEEMASTER r1 ON LTRIM(RTRIM(r1.EMPCODE)) = LTRIM(RTRIM(em.Reporting_1))
       LEFT JOIN EMPLOYEEMASTER r2 ON LTRIM(RTRIM(r2.EMPCODE)) = LTRIM(RTRIM(em.Reporting_2))
       LEFT JOIN EMPLOYEEMASTER r3 ON LTRIM(RTRIM(r3.EMPCODE)) = LTRIM(RTRIM(em.Reporting_3))
       WHERE ISNULL(em.Export_Type, 0) < 3
         AND em.LASTWOR_DATE IS NULL
         ${headerEmpCondition}`,
      {
        replacements: headerReplacements,
        type: sequelize.QueryTypes.SELECT,
      }
    );

    const r1Set = new Set();
    const r2Set = new Set();
    const r3Set = new Set();
    for (const row of headerRows || []) {
      if (row.Reporting_1_Designation) r1Set.add(row.Reporting_1_Designation);
      if (row.Reporting_2_Designation) r2Set.add(row.Reporting_2_Designation);
      if (row.Reporting_3_Designation) r3Set.add(row.Reporting_3_Designation);
    }

    const headerDesignations = {
      Reporting_1_Designation: Array.from(r1Set).join(" / "),
      Reporting_2_Designation: Array.from(r2Set).join(" / "),
      Reporting_3_Designation: Array.from(r3Set).join(" / "),
    };

    // ✅ Reporting employees
    let reportingEmployeeCondition = "";
    let reportingReplacements = { loc_code, dateFrom, dateTo };

    if (!Emp_Code || Emp_Code.trim() === "") {
      reportingEmployeeCondition = `
        AND EXISTS (
          SELECT 1 FROM EMPLOYEEMASTER em 
          WHERE LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
          AND (
            LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
          )
        )
      `;
      reportingReplacements.currentUserEmpCode = currentUserEmpCode;
    }

    // ✅ Designation condition (reporting employees query ke liye)
    if (designationNames.length > 0) {
      const namePlaceholders = designationNames.map((_, i) => `:rDesName${i}`).join(",");
      reportingEmployeeCondition += `
        AND EXISTS (
          SELECT 1 FROM EMPLOYEEMASTER emd
          WHERE LTRIM(RTRIM(emd.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
            AND LTRIM(RTRIM(emd.EMPLOYEEDESIGNATION)) IN (${namePlaceholders})
        )
      `;
      designationNames.forEach((name, i) => {
        reportingReplacements[`rDesName${i}`] = name;
      });
    }

    const reportingEmployees = await sequelize.query(
      `SELECT DISTINCT
          LTRIM(RTRIM(edt.Emp_Code)) AS Emp_Code,
          LTRIM(RTRIM(edt.Emp_Name)) AS Emp_Name
       FROM Employee_Daily_Task edt
       WHERE edt.Emp_date BETWEEN :dateFrom AND :dateTo
       ${loc_code ? "AND edt.Loc_Code = :loc_code" : ""}
       AND edt.Emp_Code IS NOT NULL
       AND LTRIM(RTRIM(edt.Emp_Code)) <> ''
       ${reportingEmployeeCondition}
       ORDER BY LTRIM(RTRIM(edt.Emp_Code))`,
      {
        replacements: reportingReplacements,
        type: sequelize.QueryTypes.SELECT,
      }
    );

    // ✅ Response
    if (Emp_Code && Emp_Code.trim() !== "") {
      const selectedEmpCodes = Emp_Code.split(",").map(code => code.trim()).filter(Boolean);
      const filteredReportingEmployees = reportingEmployees.filter(emp =>
        selectedEmpCodes.includes(emp.Emp_Code)
      );

      res.status(200).send({
        Status: true,
        Message: "Data fetched successfully",
        Result: result,
        reportingEmployees: filteredReportingEmployees,
        totalReporting: filteredReportingEmployees.length,
        headerDesignations,
      });
    } else {
      res.status(200).send({
        Status: true,
        Message: "Data fetched successfully",
        Result: result,
        reportingEmployees: reportingEmployees,
        totalReporting: reportingEmployees.length,
        headerDesignations,
      });
    }

  } catch (error) {
    console.error("Error in getManagerViewTask:", error);
    res.status(500).send({
      Status: false,
      Message: "Error occurred while fetching manager view data",
      Result: null
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.TotalReportData = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { loc_code, dateFrom, dateTo, Emp_Code } = req.body;

  // Get current user's emp code from headers
  const currentUserEmpCode = req.headers.empcode || req.headers.EMPCODE || req.headers.name;

  try {
    let empCodeCondition = "";
    let replacements = { loc_code, dateFrom, dateTo };

    // If specific employee(s) selected
    if (Emp_Code && Emp_Code.trim() !== "") {
      const empCodes = Emp_Code.split(",").map((code) => code.trim()).filter(Boolean);
      if (empCodes.length > 0) {
        const empPlaceholders = empCodes.map((_, index) => `:empCode${index}`).join(",");
        empCodeCondition = `AND edt.Emp_Code IN (${empPlaceholders})`;
        empCodes.forEach((code, index) => {
          replacements[`empCode${index}`] = code;
        });
      }
    } else {
      // If "All" is selected, only show employees who report to the current user
      empCodeCondition = `
        AND EXISTS (
          SELECT 1 FROM EMPLOYEEMASTER em 
          WHERE LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
          AND (
            LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
          )
        )
      `;
      replacements.currentUserEmpCode = currentUserEmpCode;
    }

    // Main query to fetch task data
    const result = await sequelize.query(
      `SELECT 
         edt.*,
         LTRIM(RTRIM(r1.EMPLOYEEDESIGNATION)) AS Reporting_1_Designation,
         LTRIM(RTRIM(r2.EMPLOYEEDESIGNATION)) AS Reporting_2_Designation,
         LTRIM(RTRIM(r3.EMPLOYEEDESIGNATION)) AS Reporting_3_Designation
       FROM Employee_Daily_Task edt
       LEFT JOIN EMPLOYEEMASTER em ON LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
       LEFT JOIN EMPLOYEEMASTER r1 ON LTRIM(RTRIM(r1.EMPCODE)) = LTRIM(RTRIM(em.Reporting_1))
       LEFT JOIN EMPLOYEEMASTER r2 ON LTRIM(RTRIM(r2.EMPCODE)) = LTRIM(RTRIM(em.Reporting_2))
       LEFT JOIN EMPLOYEEMASTER r3 ON LTRIM(RTRIM(r3.EMPCODE)) = LTRIM(RTRIM(em.Reporting_3))
       WHERE edt.Emp_date BETWEEN :dateFrom AND :dateTo
       ${loc_code ? "AND edt.Loc_Code = :loc_code" : ""}
       ${empCodeCondition}
       ORDER BY edt.Emp_date DESC, edt.UTD DESC`,
      { replacements, type: sequelize.QueryTypes.SELECT }
    );

    // Query to get unique reporting employees
    let reportingEmployeeCondition = "";
    let reportingReplacements = { loc_code, dateFrom, dateTo };

    if (!Emp_Code || Emp_Code.trim() === "") {
      reportingEmployeeCondition = `
        AND EXISTS (
          SELECT 1 FROM EMPLOYEEMASTER em 
          WHERE LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
          AND (
            LTRIM(RTRIM(em.Reporting_1)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_2)) = :currentUserEmpCode
            OR LTRIM(RTRIM(em.Reporting_3)) = :currentUserEmpCode
          )
        )
      `;
      reportingReplacements.currentUserEmpCode = currentUserEmpCode;
    }

    const reportingEmployees = await sequelize.query(
      `SELECT DISTINCT
          LTRIM(RTRIM(edt.Emp_Code)) AS Emp_Code,
          LTRIM(RTRIM(edt.Emp_Name)) AS Emp_Name
       FROM Employee_Daily_Task edt
       WHERE edt.Emp_date BETWEEN :dateFrom AND :dateTo
       ${loc_code ? "AND edt.Loc_Code = :loc_code" : ""}
       AND edt.Emp_Code IS NOT NULL
       AND LTRIM(RTRIM(edt.Emp_Code)) <> ''
       ${reportingEmployeeCondition}
       ORDER BY LTRIM(RTRIM(edt.Emp_Code))`,
      {
        replacements: reportingReplacements,
        type: sequelize.QueryTypes.SELECT,
      }
    );

    // If specific employees selected, filter reportingEmployees to only those
    if (Emp_Code && Emp_Code.trim() !== "") {
      const selectedEmpCodes = Emp_Code.split(",").map(code => code.trim()).filter(Boolean);
      const filteredReportingEmployees = reportingEmployees.filter(emp =>
        selectedEmpCodes.includes(emp.Emp_Code)
      );

      res.status(200).send({
        Status: true,
        Message: "Data fetched successfully",
        Result: result,
        reportingEmployees: filteredReportingEmployees,
        totalReporting: filteredReportingEmployees.length,
      });
    } else {
      res.status(200).send({
        Status: true,
        Message: "Data fetched successfully",
        Result: result,
        reportingEmployees: reportingEmployees,
        totalReporting: reportingEmployees.length,
      });
    }

  } catch (error) {
    console.error("Error in getManagerViewTask:", error);
    res.status(500).send({
      Status: false,
      Message: "Error occurred while fetching manager view data",
      Result: null
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.EmployeeCode = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const branch = req.body.branch;
    const Emp_Code = req.body.Emp_Code;

    console.log(req.body, "EmployeeCode request");

    let branchCondition = "";
    let reportingCondition = "";

    if (branch) {
      const locationQuery = `
        SELECT Misc_Code
        FROM Misc_Mst
        WHERE Misc_Type = 85
          AND Misc_HOD IN (${branch})
      `;

      const [results] = await sequelize.query(locationQuery);

      const miscCodes = results
        .map((row) => row.Misc_Code)
        .join(",");

      if (miscCodes) {
        branchCondition = ` AND LOCATION IN (${miscCodes})`;
      }
    }

    if (Emp_Code) {
      reportingCondition = `
        AND (
          Reporting_1 = '${Emp_Code}'
          OR Reporting_2 = '${Emp_Code}'
          OR Reporting_3 = '${Emp_Code}'
        )
      `;
    }
    const query = `
      SELECT 
        [EMPCODE] AS [value],
        CONCAT(
          EMPCODE,
          ' ',
          EMPFIRSTNAME,
          ' ',
          EMPLASTNAME
        ) AS [label]
      FROM [dbo].[EMPLOYEEMASTER] AS [Employeemaster]
      WHERE export_type < 3
        AND LASTWOR_DATE IS NULL
        ${branchCondition}
        ${reportingCondition}
    `;
    const [data] = await sequelize.query(query);

    if (!data || data.length === 0) {
      return res.status(200).send({
        success: true,
        data: [],
        message: "No employee found",
      });
    }

    return res.status(200).send({
      success: true,
      data: data,
    });

  } catch (e) {
    console.log(e);

    return res.status(500).send({
      success: false,
      message: e.message,
    });

  } finally {
    await sequelize.close();
  }
};
exports.GetEmployeeListForPMS = async function (req, res) {
  console.log(req.query, "GetEmployeeListNew");
  const sequelize = await dbname(req, req.headers.compcode);
  try {
    const candCode = req.query.GEL_EMPCODE;
    if (candCode == "" || candCode == undefined || candCode == null) {
      return res.status(500).send({
        Status: false,
        Message: "Emp Code is mandatory",
      });
    }

    const result = await sequelize.query(
      `
      SELECT concat(EmpCode,' - ',EmpFirstName,' - ',EmpLastName) as Emp_Name, EmpCode as EMP_Code from EmployeeMaster where LASTWOR_DATE is null and  '${candCode}' 
      IN (Reporting_1, Reporting_2,Reporting_3) or empcode in ('${candCode}') order by EmpCode`
    );
    res.status(200).send({
      Status: true,
      Message: "Success",
      Query: "",
      Result: result[0],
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

exports.getManagerViewTask = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const {
    Designation,  // Designation code (Misc_Code from Misc_Mst Type=95)
    Emp_Code,     // Optional: specific employee ka data
    Month,        // Selected month (1-12)
    Year          // Selected year
  } = req.body;

  // Validation
  if (!Designation || !Month || !Year) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "Designation, Month, and Year are required"
    });
  }

  try {
    // ============================================================
    // 1. Get all employees under this designation
    // ============================================================
    const [employees] = await sequelize.query(`
      SELECT EMPCODE, EMPFIRSTNAME, EMPLASTNAME
      FROM EMPLOYEEMASTER E
      WHERE E.EMPLOYEEDESIGNATION = (
        SELECT Misc_Name FROM Misc_Mst
        WHERE Misc_Type = 95 AND Misc_Code = :Designation
      )
      AND ISNULL(E.Export_Type, 0) < 3
      AND E.LASTWOR_DATE IS NULL
    `, {
      replacements: { Designation: parseInt(Designation, 10) }
    });

    if (!employees || employees.length === 0) {
      await sequelize?.close();
      return res.status(200).send({
        Status: true,
        message: "No employees found for this designation",
        data: {
          tasks: [],
          statusCounts: {
            Completed: 0,
            'In Progress': 0,
            Due: 0,
            Overdue: 0
          },
          totalTasks: 0,
          employees: []
        }
      });
    }

    // Employee codes array for IN clause
    const empCodes = employees.map(e => `'${e.EMPCODE}'`).join(',');

    // ============================================================
    // 2. Get tasks for these employees in selected month/year
    // ============================================================
    let query = `
      SELECT
        UTD,
        Emp_Code,
        Emp_Name,
        Task,
        Task_Desc,
        Task_Type,
        Status,
        Est_Duration,
        Started_Time,
        Ending_Time,
        Act_Duration,
        Emp_date,
        Emp_Remark,
        Remark_TL,
        Remark_CTO,
        Remark_GM,
        Remark_CEO,
        Remark_Director,
        Status_Flag_TL,
        Status_Flag_CTO,
        Status_Flag_GM,
        Status_Flag_CEO,
        Status_Flag_Director,
        Image1,
        Image2,
        Image3,
        ExcelFile,
        Loc_Code
      FROM Employee_Daily_Task
      WHERE Emp_Code IN (${empCodes})
        AND MONTH(Emp_date) = :Month
        AND YEAR(Emp_date) = :Year
    `;

    // Agar specific employee diya hai toh filter karo
    if (Emp_Code) {
      query += ` AND Emp_Code = :Emp_Code`;
    }

    query += ` ORDER BY Emp_date DESC, UTD DESC`;

    const replacements = {
      Month: parseInt(Month, 10),
      Year: parseInt(Year, 10),
    };
    if (Emp_Code) {
      replacements.Emp_Code = String(Emp_Code);
    }

    const [tasks] = await sequelize.query(query, { replacements });

    // ============================================================
    // 3. Calculate Status Counts
    // ============================================================
    const statusCounts = {
      Completed: 0,
      'In Progress': 0,
      Due: 0,
      Overdue: 0
    };

    for (const task of tasks || []) {
      const status = task.Status || 'Due';
      if (statusCounts[status] !== undefined) {
        statusCounts[status]++;
      } else {
        statusCounts[status] = 1; // Agar koi new status ho toh
      }
    }

    // ============================================================
    // 4. Format tasks for dashboard
    // ============================================================
    const formattedTasks = (tasks || []).map(task => ({
      utd: task.UTD,
      task: task.Task,
      project: task.Task_Type || 'General',
      status: task.Status || 'Pending',
      due: task.Emp_date ? new Date(task.Emp_date).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      }) : '-',
      priority: task.Status === 'Overdue' ? 'Critical' :
        task.Status === 'Due' ? 'High' :
          task.Status === 'In Progress' ? 'Medium' : 'Low',
      remark: task.Emp_Remark || '',
      taskDesc: task.Task_Desc || '',
      empCode: task.Emp_Code,
      empName: task.Emp_Name || 'Unknown',
      startedTime: task.Started_Time || '',
      endingTime: task.Ending_Time || '',
      estDuration: task.Est_Duration || '',
      actDuration: task.Act_Duration || '',
    }));

    // ============================================================
    // 5. Employee-wise task statistics (for team view)
    // ============================================================
    const employeeTaskStats = employees.map(emp => {
      const empTasks = (tasks || []).filter(t => t.Emp_Code === emp.EMPCODE);
      return {
        empCode: emp.EMPCODE,
        empName: `${emp.EMPFIRSTNAME || ''} ${emp.EMPLASTNAME || ''}`.trim() || emp.EMPCODE,
        totalTasks: empTasks.length,
        completed: empTasks.filter(t => t.Status === 'Completed').length,
        inProgress: empTasks.filter(t => t.Status === 'In Progress').length,
        due: empTasks.filter(t => t.Status === 'Due').length,
        overdue: empTasks.filter(t => t.Status === 'Overdue').length,
      };
    });

    // ============================================================
    // 6. Return response
    // ============================================================
    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      message: "Tasks fetched successfully",
      data: {
        tasks: formattedTasks,
        statusCounts: statusCounts,
        totalTasks: (tasks || []).length,
        employeeTaskStats: employeeTaskStats,
        employees: employees.map(e => ({
          value: e.EMPCODE,
          label: `${e.EMPFIRSTNAME || ''} ${e.EMPLASTNAME || ''}`.trim() || e.EMPCODE,
        })),
      }
    });

  } catch (error) {
    console.error('getManagerViewTask Error:', error);
    await sequelize?.close();
    return res.status(500).send({
      Status: false,
      Message: error.message || "Internal Server Error"
    });
  }
};

// exports.getAttendanceKpiPoints = async function (req, res) {
//   const sequelize = await dbname(req, req.headers.compcode);

//   const {
//     Designation,
//     Year,
//     Month,
//     Frequency,
//     PeriodKey,
//     EmpCode
//   } = req.body;

//   console.log('📌 Request Body:', { Designation, Year, Month, Frequency, PeriodKey, EmpCode });

//   if (!Designation || !Year || !Month || !Frequency || !PeriodKey) {
//     await sequelize?.close();
//     return res.status(400).send({
//       Status: false,
//       Message: "Designation, Year, Month, Frequency, PeriodKey are required",
//     });
//   }

//   try {
//     // 1. Get employees
//     let empQuery = `
//       SELECT EMPCODE,
//              ltrim(rtrim(concat(isnull(TITLE,''), case when isnull(TITLE,'')='' then '' else ' ' end, isnull(EMPFIRSTNAME,''), case when isnull(EMPLASTNAME,'')='' then '' else ' ' end, isnull(EMPLASTNAME,'')))) as EmployeeName
//       FROM EMPLOYEEMASTER
//       WHERE EMPLOYEEDESIGNATION = (
//         SELECT Misc_Name FROM Misc_Mst WHERE Misc_Type = 95 AND Misc_Code = :Designation
//       )
//       AND ISNULL(Export_Type, 0) < 3
//       AND LASTWOR_DATE IS NULL
//     `;

//     const replacements = { Designation: parseInt(Designation, 10) };

//     if (EmpCode) {
//       empQuery += ` AND EMPCODE = :EmpCode`;
//       replacements.EmpCode = String(EmpCode).trim();
//     }

//     const [employees] = await sequelize.query(empQuery, { replacements });

//     if (!employees || employees.length === 0) {
//       return res.status(200).send({
//         Status: true,
//         data: [],
//         message: "No employees found for this designation",
//       });
//     }

//     const empCodes = employees.map(e => e.EMPCODE);
//     const empPlaceholders = empCodes.map((_, i) => `:emp${i}`).join(',');

//     // 2. Determine date range based on PeriodKey
//     let dateFilter = "";
//     const year = parseInt(Year, 10);
//     const month = parseInt(Month, 10);

//     // First day of month
//     const firstDay = new Date(year, month - 1, 1);
//     const lastDay = new Date(year, month, 0); // Last day of month

//     // Helper to format date as YYYYMMDD
//     const formatDate = (d) => {
//       const y = d.getFullYear();
//       const m = String(d.getMonth() + 1).padStart(2, '0');
//       const day = String(d.getDate()).padStart(2, '0');
//       return `${y}${m}${day}`;
//     };

//     const firstDayStr = formatDate(firstDay);
//     const lastDayStr = formatDate(lastDay);

//     // Week mapping
//     const weekRanges = {
//       'W1': { start: 1, end: 7 },
//       'W2': { start: 8, end: 14 },
//       'W3': { start: 15, end: 21 },
//       'W4': { start: 22, end: 31 }
//     };

//     if (Frequency === 'WEEKLY' && weekRanges[PeriodKey]) {
//       const range = weekRanges[PeriodKey];
//       const startDate = new Date(year, month - 1, range.start);
//       const endDate = new Date(year, month - 1, range.end);
//       const startStr = formatDate(startDate);
//       const endStr = formatDate(endDate);
//       dateFilter = `AND CONVERT(date, DATEOFFICE) >= '${startStr}' AND CONVERT(date, DATEOFFICE) <= '${endStr}'`;
//     } else if (PeriodKey === 'M' || PeriodKey === 'Q1' || PeriodKey === 'Q2' || PeriodKey === 'Q3' || PeriodKey === 'Q4' || PeriodKey === 'H1' || PeriodKey === 'H2' || PeriodKey === 'Y') {
//       // Monthly, Quarterly, Half-Yearly, Yearly - full month
//       dateFilter = `AND CONVERT(date, DATEOFFICE) >= '${firstDayStr}' AND CONVERT(date, DATEOFFICE) <= '${lastDayStr}'`;
//     } else {
//       // Default - full month
//       dateFilter = `AND CONVERT(date, DATEOFFICE) >= '${firstDayStr}' AND CONVERT(date, DATEOFFICE) <= '${lastDayStr}'`;
//     }

//     console.log('📌 Date Filter:', dateFilter);

//     // 3. Get attendance data with date filter - ✅ FIXED REPLACEMENTS
//     const attReplacements = {};
//     empCodes.forEach((code, i) => { attReplacements[`emp${i}`] = code; });
//     attReplacements.Year = year;   // ✅ ADDED
//     attReplacements.Month = month; // ✅ ADDED

//     // ✅ Use string concatenation for dateFilter (not named replacements)
//     const attendanceQuery = `
//       SELECT
//         EMP_CODE,
//         CONVERT(date, DATEOFFICE) as dateoffice,
//         STATUS,
//         LEAVETYPE,
//         LEAVE_APPLIED_ON
//       FROM ATTENDANCETABLE
//       WHERE EMP_CODE IN (${empPlaceholders})
//         AND YEAR(CONVERT(date, DATEOFFICE)) = :Year
//         AND MONTH(CONVERT(date, DATEOFFICE)) = :Month
//         ${dateFilter}
//       ORDER BY EMP_CODE, DATEOFFICE
//     `;

//     console.log('📌 Attendance Query:', attendanceQuery);

//     const [attendance] = await sequelize.query(attendanceQuery, {
//       replacements: attReplacements
//     });

//     console.log('📌 Attendance Records Found:', attendance.length);

//     // 4. Get Attendance KPI
//     const [kpiRows] = await sequelize.query(`
//       SELECT UTD, SEQ, POINTS as maxPoints
//       FROM KPI_MST
//       WHERE DESIGNATION = :Designation
//         AND ISNULL(Export_Type, 1) = 1
//         AND KRI_NAME LIKE '%Attendance%'
//     `, {
//       replacements: { Designation: parseInt(Designation, 10) }
//     });

//     if (!kpiRows || kpiRows.length === 0) {
//       return res.status(200).send({
//         Status: true,
//         data: [],
//         message: "No Attendance KPI found for this designation",
//       });
//     }

//     const attendanceKpi = kpiRows[0];
//     const maxPoints = parseFloat(attendanceKpi.maxPoints) || 0;

//     // 5. Process each employee
//     const result = [];

//     for (const emp of employees) {
//       const empCode = String(emp.EMPCODE).trim();
//       const empAttendance = attendance.filter(a => String(a.EMP_CODE).trim() === empCode);

//       let totalDeduction = 0;
//       const deductionDetails = [];
//       const summaryByStatus = {};

//       for (const att of empAttendance) {
//         const status = String(att.STATUS || "").trim().toUpperCase();
//         const leaveType = String(att.LEAVETYPE || "").trim().toUpperCase();
//         const leaveAppliedOn = att.LEAVE_APPLIED_ON ? new Date(att.LEAVE_APPLIED_ON) : null;
//         const dateOffice = att.dateoffice ? new Date(att.dateoffice).toISOString().split('T')[0] : null;

//         let deduction = 0;
//         let reason = "";

//         // Deduction logic
//         if (status === 'P') {
//           deduction = 0;
//           reason = "Present - Full points";
//         } else if (status === 'H') {
//           deduction = 0;
//           reason = "Holiday - No deduction";
//         } else if (status === 'WO') {
//           deduction = 0;
//           reason = "Week Off - No deduction";
//         } else if (status === 'A') {
//           deduction = 3;
//           reason = "Absent - Deduct 3 points";
//         } else if (status === 'HLF' || status === 'HLWP' || status === 'HPL') {
//           deduction = 0.5;
//           reason = "Half Leave - Deduct 0.5 points";
//         } else if (status === 'MP') {
//           deduction = 0.5;
//           reason = "Mispunch - Deduct 0.5 points";
//         } else if (status === 'P5') {
//           deduction = 0.5;
//           reason = "Late arrival (0-5 min) - Deduct 0.5 points";
//         } else if (status === 'PL' || status === 'LWP') {
//           if (leaveAppliedOn && dateOffice) {
//             const leaveDate = new Date(leaveAppliedOn);
//             const officeDate = new Date(dateOffice);

//             // Ignore time part and compare only calendar dates
//             leaveDate.setHours(0, 0, 0, 0);
//             officeDate.setHours(0, 0, 0, 0);

//             const diffDays = Math.round(
//               (officeDate - leaveDate) / (1000 * 60 * 60 * 24)
//             );

//             if (diffDays >= 7) {
//               deduction = 1;
//               reason = `PL/LWP - Applied ${diffDays} days before (≥7) - Deduct 1 point`;
//             } else {
//               deduction = 2;
//               reason = `PL/LWP - Applied ${diffDays} days before (<7) - Deduct 2 points`;
//             }
//           } else {
//             deduction = 2;
//             reason = "PL/LWP - No application date (Default 2 points)";
//           }
//         } else {
//           deduction = 0;
//           reason = `Unknown status "${status}" - No deduction`;
//         }

//         totalDeduction += deduction;
//         deductionDetails.push({
//           date: dateOffice,
//           status,
//           leaveType: leaveType || null,
//           deduction,
//           reason
//         });

//         // Summary by status
//         if (!summaryByStatus[status]) {
//           summaryByStatus[status] = { count: 0, deduction: 0 };
//         }
//         summaryByStatus[status].count += 1;
//         summaryByStatus[status].deduction += deduction;
//       }

//       const finalPoints = Math.max(0, maxPoints - totalDeduction);

//       result.push({
//         EMPCODE: empCode,
//         EmployeeName: emp.EmployeeName,
//         KPI_SEQ: attendanceKpi.SEQ,
//         MAX_POINTS: maxPoints,
//         TOTAL_DEDUCTION: parseFloat(totalDeduction.toFixed(2)),
//         FINAL_POINTS: parseFloat(finalPoints.toFixed(2)),
//         ATTENDANCE_DAYS: empAttendance.length,
//         DEDUCTION_DETAILS: deductionDetails,
//         SUMMARY_BY_STATUS: summaryByStatus
//       });
//     }

//     return res.status(200).send({
//       Status: true,
//       data: result,
//       message: "Attendance KPI points calculated successfully",
//     });

//   } catch (e) {
//     console.error('❌ ERROR in getAttendanceKpiPoints:', e);
//     return res.status(500).send({
//       Status: false,
//       Message: "Internal Server Error",
//       Error: e.message,
//       Stack: process.env.NODE_ENV === 'development' ? e.stack : undefined
//     });
//   } finally {
//     await sequelize?.close();
//   }
// };






exports.getAttendanceKpiPoints = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const {
    Designation,
    Year,
    Month,
    Frequency,
    PeriodKey,
    EmpCode
  } = req.body;

  console.log('📌 Request Body:', { Designation, Year, Month, Frequency, PeriodKey, EmpCode });

  if (!Designation || !Year || !Month || !Frequency || !PeriodKey) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "Designation, Year, Month, Frequency, PeriodKey are required",
    });
  }

  try {
    // 1. Get employees
    let empQuery = `
      SELECT EMPCODE,
             ltrim(rtrim(concat(isnull(TITLE,''), case when isnull(TITLE,'')='' then '' else ' ' end, isnull(EMPFIRSTNAME,''), case when isnull(EMPLASTNAME,'')='' then '' else ' ' end, isnull(EMPLASTNAME,'')))) as EmployeeName
      FROM EMPLOYEEMASTER
      WHERE EMPLOYEEDESIGNATION = (
        SELECT Misc_Name FROM Misc_Mst WHERE Misc_Type = 95 AND Misc_Code = :Designation
      )
      AND ISNULL(Export_Type, 0) < 3
      AND LASTWOR_DATE IS NULL
    `;

    const replacements = { Designation: parseInt(Designation, 10) };

    if (EmpCode) {
      empQuery += ` AND EMPCODE = :EmpCode`;
      replacements.EmpCode = String(EmpCode).trim();
    }

    const [employees] = await sequelize.query(empQuery, { replacements });

    if (!employees || employees.length === 0) {
      return res.status(200).send({
        Status: true,
        data: [],
        message: "No employees found for this designation",
      });
    }

    const empCodes = employees.map(e => e.EMPCODE);
    const empPlaceholders = empCodes.map((_, i) => `:emp${i}`).join(',');

    // 2. Determine date range based on PeriodKey
    let dateFilter = "";
    const year = parseInt(Year, 10);
    const month = parseInt(Month, 10);

    const firstDay = new Date(year, month - 1, 1);
    const lastDay = new Date(year, month, 0);

    const formatDate = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}${m}${day}`;
    };

    const firstDayStr = formatDate(firstDay);
    const lastDayStr = formatDate(lastDay);

    const weekRanges = {
      'W1': { start: 1, end: 7 },
      'W2': { start: 8, end: 14 },
      'W3': { start: 15, end: 21 },
      'W4': { start: 22, end: 31 }
    };

    if (Frequency === 'WEEKLY' && weekRanges[PeriodKey]) {
      const range = weekRanges[PeriodKey];
      const startDate = new Date(year, month - 1, range.start);
      const endDate = new Date(year, month - 1, range.end);
      const startStr = formatDate(startDate);
      const endStr = formatDate(endDate);
      dateFilter = `AND CONVERT(date, DATEOFFICE) >= '${startStr}' AND CONVERT(date, DATEOFFICE) <= '${endStr}'`;
    } else {
      // Monthly, Quarterly, Half-Yearly, Yearly - full month (default)
      dateFilter = `AND CONVERT(date, DATEOFFICE) >= '${firstDayStr}' AND CONVERT(date, DATEOFFICE) <= '${lastDayStr}'`;
    }

    console.log('📌 Date Filter:', dateFilter);

    const attReplacements = {};
    empCodes.forEach((code, i) => { attReplacements[`emp${i}`] = code; });
    attReplacements.Year = year;
    attReplacements.Month = month;

    const attendanceQuery = `
  SELECT
    atn.EMP_CODE,
    CONVERT(date, atn.DATEOFFICE) AS dateoffice,
    atn.STATUS,
    atn.LEAVETYPE,
    atn.LEAVE_APPLIED_ON,
    atn.MIPUNCH_REASON,

    M.Misc_Abbr AS MP_Status,
    M.Assessable_Column AS MP_Assessable_Column

  FROM ATTENDANCETABLE atn

  LEFT JOIN MISC_MST M
    ON M.Misc_Type = 92
    AND M.Misc_Code = atn.MIPUNCH_REASON
    AND ISNULL(M.Export_Type, 0) < 3

  WHERE atn.EMP_CODE IN (${empPlaceholders})
    AND YEAR(CONVERT(date, atn.DATEOFFICE)) = :Year
    AND MONTH(CONVERT(date, atn.DATEOFFICE)) = :Month
    ${dateFilter}

  ORDER BY atn.EMP_CODE, atn.DATEOFFICE
`;

    console.log('📌 Attendance Query:', attendanceQuery);

    const [attendance] = await sequelize.query(attendanceQuery, {
      replacements: attReplacements
    });

    console.log('📌 Attendance Records Found:', attendance.length);

    // 4. Get Attendance KPI
    const [kpiRows] = await sequelize.query(`
      SELECT UTD, SEQ, POINTS as maxPoints
      FROM KPI_MST
      WHERE DESIGNATION = :Designation
        AND ISNULL(Export_Type, 1) = 1
        AND KRI_NAME LIKE '%Attendance%'
    `, {
      replacements: { Designation: parseInt(Designation, 10) }
    });

    if (!kpiRows || kpiRows.length === 0) {
      return res.status(200).send({
        Status: true,
        data: [],
        message: "No Attendance KPI found for this designation",
      });
    }

    const attendanceKpi = kpiRows[0];
    const maxPoints = parseFloat(attendanceKpi.maxPoints) || 0;

    // 5. Process each employee
    const result = [];

    // Late arrival codes like P5, P10, P15, P1H, etc.
    const LATE_ARRIVAL_REGEX = /^P\d+H?$/;

    for (const emp of employees) {
      const empCode = String(emp.EMPCODE).trim();
      const empAttendance = attendance.filter(a => String(a.EMP_CODE).trim() === empCode);

      let totalDeduction = 0;
      const deductionDetails = [];
      const summaryByStatus = {};

      for (const att of empAttendance) {
        const status = String(att.STATUS || "").trim().toUpperCase();
        const mpStatus = String(att.MP_Status || "").trim().toUpperCase();
        const assessableColumn = att.MP_Assessable_Column;
        const assessableCol = Number(String(assessableColumn ?? '').trim());

        const leaveType = String(att.LEAVETYPE || "").trim().toUpperCase();
        const leaveAppliedOn = att.LEAVE_APPLIED_ON ? new Date(att.LEAVE_APPLIED_ON) : null;
        const dateOffice = att.dateoffice ? new Date(att.dateoffice).toISOString().split('T')[0] : null;

        console.log('DEBUG:', { empCode: att.EMP_CODE, date: dateOffice, status, mpStatus, assessableColumn });

        let actualStatus = status;
        let deduction = 0;
        let reason = "";

        const isLateArrivalCode = LATE_ARRIVAL_REGEX.test(status);

        if (isLateArrivalCode && !mpStatus) {
          // 1. Late arrival - status itself carries the code, no mipunch reason
          actualStatus = status;
          deduction = 0.5;
          reason = `Late arrival (${status}) - Deduct 0.5 points`;

        } else if (mpStatus) {
          // 2. MIPUNCH_REASON present -> decide Leave vs Mispunch via Assessable_Column
          const isLeave = [1, 2, 3, 4].includes(assessableCol);

          if (isLeave) {
            actualStatus = mpStatus;

            if (actualStatus === 'HLF' || actualStatus === 'HLWP' || actualStatus === 'HPL') {
              deduction = 0.5;
              reason = `${actualStatus} - Half Leave - Deduct 0.5 points`;

            } else if (actualStatus === 'PL' || actualStatus === 'LWP') {
              if (leaveAppliedOn && dateOffice) {
                const leaveDate = new Date(leaveAppliedOn);
                const officeDate = new Date(dateOffice);
                leaveDate.setHours(0, 0, 0, 0);
                officeDate.setHours(0, 0, 0, 0);
                const diffDays = Math.round((officeDate - leaveDate) / (1000 * 60 * 60 * 24));

                if (diffDays >= 7) {
                  deduction = 1;
                  reason = `${actualStatus} - Applied ${diffDays} days before (≥7) - Deduct 1 point`;
                } else {
                  deduction = 2;
                  reason = `${actualStatus} - Applied ${diffDays} days before (<7) - Deduct 2 points`;
                }
              } else {
                deduction = 2;
                reason = `${actualStatus} - No application date (Default 2 points)`;
              }

            } else {
              // koi aur leave code jo abhi list me nahi hai
              deduction = 0;
              reason = `${actualStatus} - Leave (unmapped) - No deduction`;
            }

          } else {
            // Assessable_Column 1,2,3,4 me nahi -> Mispunch
            actualStatus = 'MP';
            deduction = 0.5;
            reason = `Mispunch (${mpStatus}) - Deduct 0.5 points`;
          }

        } else {
          // 3. Plain STATUS based logic (no mipunch reason, not a late-arrival code)
          if (status === 'P') {
            deduction = 0;
            reason = "Present - Full points";
          } else if (status === 'H') {
            deduction = 0;
            reason = "Holiday - No deduction";
          } else if (status === 'WO') {
            deduction = 0;
            reason = "Week Off - No deduction";
          } else if (status === 'A') {
            deduction = 3;
            reason = "Absent - Deduct 3 points";
          } else {
            deduction = 0;
            reason = `Unknown status "${status}" - No deduction`;
          }
        }

        if (maxPoints < 20 && deduction > 0) {
          const originalDeduction = deduction;
          deduction = Number((deduction / 2).toFixed(2));
          reason += ` (halved from ${originalDeduction} to ${deduction} points because max KPI points are below 20)`;
        }

        totalDeduction += deduction;
        deductionDetails.push({
          date: dateOffice,
          status,
          actualStatus,
          leaveType: leaveType || null,
          deduction,
          reason
        });

        // Summary by resolved status (MP / leave code / P / A / WO / H / P5 etc.)
        if (!summaryByStatus[actualStatus]) {
          summaryByStatus[actualStatus] = { count: 0, deduction: 0 };
        }
        summaryByStatus[actualStatus].count += 1;
        summaryByStatus[actualStatus].deduction += deduction;
      }

      const finalPoints = Math.max(0, maxPoints - totalDeduction);

      result.push({
        EMPCODE: empCode,
        EmployeeName: emp.EmployeeName,
        KPI_SEQ: attendanceKpi.SEQ,
        MAX_POINTS: maxPoints,
        TOTAL_DEDUCTION: parseFloat(totalDeduction.toFixed(2)),
        FINAL_POINTS: parseFloat(finalPoints.toFixed(2)),
        ATTENDANCE_DAYS: empAttendance.length,
        DEDUCTION_DETAILS: deductionDetails,
        SUMMARY_BY_STATUS: summaryByStatus
      });
    }

    return res.status(200).send({
      Status: true,
      data: result,
      message: "Attendance KPI points calculated successfully",
    });

  } catch (e) {
    console.error('❌ ERROR in getAttendanceKpiPoints:', e);
    return res.status(500).send({
      Status: false,
      Message: "Internal Server Error",
      Error: e.message,
      Stack: process.env.NODE_ENV === 'development' ? e.stack : undefined
    });
  } finally {
    await sequelize?.close();
  }
};



exports.getEmployeeViewTask = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Emp_Code, dateFrom, dateTo } = req.body;

  try {
    let dateCondition = "";
    const replacements = { Emp_Code };

    if (dateFrom && dateTo) {
      dateCondition = "AND Emp_date BETWEEN :dateFrom AND :dateTo";
      replacements.dateFrom = dateFrom;
      replacements.dateTo = dateTo;
    } else if (dateTo) {
      dateCondition = "AND Emp_date = :dateTo";
      replacements.dateTo = dateTo;
    }

    const result = await sequelize.query(
      `SELECT * FROM Employee_Daily_Task
             WHERE Emp_Code = :Emp_Code
             ${dateCondition}
             ORDER BY Emp_date ASC, UTD ASC`,
      {
        replacements,
        type: sequelize.QueryTypes.SELECT,
      }
    );

    res.status(200).send({
      Status: true,
      Message: "Data fetched successfully",
      Result: result,
    });
  } catch (error) {
    console.error("Error in getEmployeeViewTask:", error);
    res.status(500).send({
      Status: false,
      Message: "Error occurred while fetching employee view data",
      Result: null,
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.getAllEmployeesByDesignationsForManager = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const { Designations, Loc_Code } = req.body;

    if (!Designations || !Array.isArray(Designations) || Designations.length === 0) {
      await sequelize?.close();
      return res.status(400).send({
        Status: false,
        Message: "Designations array is required and must not be empty"
      });
    }

    const placeholders = Designations.map((_, i) => `:des${i}`).join(',');
    const replacements = {};
    Designations.forEach((code, i) => {
      replacements[`des${i}`] = Number(code);
    });

    const [rows] = await sequelize.query(
      `
      select
        E.EMPCODE,
        E.EMPLOYEEDESIGNATION,
        E.Reporting_1,
        E.Reporting_2,
        E.Reporting_3,
        E.Location,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as EmployeeName
      from EMPLOYEEMASTER E
      where isnull(E.Export_Type,0) < 3
        and E.LASTWOR_DATE is null
        and E.EMPLOYEEDESIGNATION in (
          select Misc_Name from Misc_Mst
          where Misc_Type = 95 and Misc_Code in (${placeholders})
        )
        ${Loc_Code ? "and E.Location in (:LOC_CODE)" : ""}
      order by EmployeeName
      `,
      {
        replacements: {
          ...replacements,
          ...(Loc_Code ? { LOC_CODE: Loc_Code } : {})
        }
      }
    );

    // Return employees with reporting info
    return res.status(200).send({
      Status: true,
      data: rows,
      message: "All employees fetched for selected designations (visible to all managers)"
    });

  } catch (e) {
    console.error("❌ getAllEmployeesByDesignationsForManager ERROR:", e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};
exports.getReportingLevel = async function (req, res) {
  let sequelize;

  try {
    sequelize = await dbname(req, req.headers.compcode);

    const Emp_Code = String(req.body?.Emp_Code || "").trim();

    if (!Emp_Code) {
      return res.status(400).send({
        Status: false,
        Message: "Emp_Code is required",
      });
    }

    const [result] = await sequelize.query(
      `
      SELECT TOP 1
          EMPCODE,
          Reporting_1,
          Reporting_2,
          Reporting_3
      FROM EMPLOYEEMASTER
      WHERE ISNULL(Export_Type, 0) < 3
        AND LASTWOR_DATE IS NULL
        AND (
          LTRIM(RTRIM(Reporting_1)) = :Emp_Code
          OR LTRIM(RTRIM(Reporting_2)) = :Emp_Code
          OR LTRIM(RTRIM(Reporting_3)) = :Emp_Code
        )
      `,
      {
        replacements: {
          Emp_Code,
        },
        type: sequelize.QueryTypes.SELECT,
      }
    );

    if (!result) {
      return res.status(200).send({
        Status: true,
        reportingLevel: "",
        Message: "Reporting level not found",
      });
    }

    let reportingLevel = "";

    if (String(result.Reporting_1 || "").trim() === Emp_Code) {
      reportingLevel = "Reporting_1";
    } else if (String(result.Reporting_2 || "").trim() === Emp_Code) {
      reportingLevel = "Reporting_2";
    } else if (String(result.Reporting_3 || "").trim() === Emp_Code) {
      reportingLevel = "Reporting_3";
    }

    return res.status(200).send({
      Status: true,
      reportingLevel,
    });

  } catch (error) {
    console.error("getReportingLevel Error:", error);

    return res.status(500).send({
      Status: false,
      Message: error.message,
    });

  } finally {
    if (sequelize) {
      await sequelize.close();
    }
  }
};
exports.getReportingChain = async function (req, res) {
  let sequelize;
  try {
    sequelize = await dbname(req, req.headers.compcode);
    const Emp_Code = String(req.body?.Emp_Code || "").trim();

    if (!Emp_Code) {
      return res.status(400).send({ Status: false, Message: "Emp_Code is required" });
    }

    const [result] = await sequelize.query(
      `
      SELECT TOP 1
          e.EMPCODE,
          e.Reporting_1,
          LTRIM(RTRIM(r1.EMPLOYEEDESIGNATION)) AS Reporting_1_Designation,
          LTRIM(RTRIM(r1.EMPCODE)) AS Reporting_1_Emp_Code,        -- 👈 NAYA
          e.Reporting_2,
          LTRIM(RTRIM(r2.EMPLOYEEDESIGNATION)) AS Reporting_2_Designation,
          LTRIM(RTRIM(r2.EMPCODE)) AS Reporting_2_Emp_Code,        -- 👈 NAYA
          e.Reporting_3,
          LTRIM(RTRIM(r3.EMPLOYEEDESIGNATION)) AS Reporting_3_Designation,
          LTRIM(RTRIM(r3.EMPCODE)) AS Reporting_3_Emp_Code         -- 👈 NAYA (ye important hai)
      FROM EMPLOYEEMASTER e
      LEFT JOIN EMPLOYEEMASTER r1 ON LTRIM(RTRIM(r1.EMPCODE)) = LTRIM(RTRIM(e.Reporting_1))
      LEFT JOIN EMPLOYEEMASTER r2 ON LTRIM(RTRIM(r2.EMPCODE)) = LTRIM(RTRIM(e.Reporting_2))
      LEFT JOIN EMPLOYEEMASTER r3 ON LTRIM(RTRIM(r3.EMPCODE)) = LTRIM(RTRIM(e.Reporting_3))
      WHERE e.EMPCODE = :Emp_Code
      `,
      { replacements: { Emp_Code }, type: sequelize.QueryTypes.SELECT }
    );

    if (!result) {
      return res.status(200).send({ Status: true, Result: null, Message: "Employee not found" });
    }

    return res.status(200).send({ Status: true, Result: result });
  } catch (error) {
    console.error("getReportingChain Error:", error);
    return res.status(500).send({ Status: false, Message: error.message });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.getDesignationList = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const [designations] = await sequelize.query(`
      SELECT
        Misc_Code as value,
        Misc_Name as label
      FROM Misc_Mst WITH (NOLOCK)
      WHERE Misc_Type = 95
        AND ISNULL(export_type, 0) < 3
      ORDER BY Misc_Name
    `);

    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      data: designations
    });

  } catch (e) {
    console.log(e);
    await sequelize?.close();
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  }
};
exports.getEmployeesByDesignationManager = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const { Designation } = req.body;

  try {
    let whereClause = `ISNULL(E.Export_Type, 0) < 3 AND E.LASTWOR_DATE IS NULL`;
    let replacements = {};

    if (Designation && Designation !== "All Designations" && Designation !== "all") {
      if (!isNaN(Number(Designation))) {
        whereClause += ` AND E.EMPLOYEEDESIGNATION = (
          SELECT Misc_Name FROM Misc_Mst
          WHERE Misc_Type = 95 AND Misc_Code = :DesignationCode
        )`;
        replacements.DesignationCode = Number(Designation);
      } else {
        whereClause += ` AND E.EMPLOYEEDESIGNATION = :DesignationName`;
        replacements.DesignationName = Designation;
      }
    } else {
      // ✅ FIXED: All Designations - Sirf active designations ke employees
      whereClause += ` AND E.EMPLOYEEDESIGNATION IN (
        SELECT Misc_Name FROM Misc_Mst
        WHERE Misc_Type = 95 AND ISNULL(export_type, 0) < 3
      )`;
    }

    const [employees] = await sequelize.query(`
      SELECT
        E.EMPCODE as value,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as label,
        E.EMPLOYEEDESIGNATION as designation,
        E.Location as location
      FROM EMPLOYEEMASTER E WITH (NOLOCK)
      WHERE ${whereClause}
      ORDER BY label
    `, { replacements });

    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      data: employees
    });

  } catch (e) {
    console.log(e);
    await sequelize?.close();
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  }
};

exports.getKpiTrendData = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const { Designation, EmpCode, Month, Year, Frequency, Loc_Code } = req.body;

  if (!Month || !Year) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Month and Year are required" });
  }

  const month = parseInt(Month, 10);
  const year = parseInt(Year, 10);

  const KPI_TARGET = Number(process.env.KPI_TARGET || 75);

  const norm = (s) => String(s || "").trim().toUpperCase();

  const requestedFrequency = norm(Frequency || "WEEKLY");
  const isMonthly = requestedFrequency === "MONTHLY";

  try {
    // ============================================================
    // 1) EMPLOYEES + DesignationCode (ALL Designations support)
    // ============================================================
    let empWhere = `ISNULL(E.Export_Type, 0) < 3 AND E.LASTWOR_DATE IS NULL`;
    const empRepl = {};

    if (Designation && Designation !== "All Designations" && Designation !== "all") {
      if (!isNaN(Number(Designation))) {
        empWhere += ` AND E.EMPLOYEEDESIGNATION = (
          SELECT Misc_Name FROM Misc_Mst WHERE Misc_Type = 95 AND Misc_Code = :DesCode
        )`;
        empRepl.DesCode = Number(Designation);
      } else {
        empWhere += ` AND E.EMPLOYEEDESIGNATION = :DesName`;
        empRepl.DesName = String(Designation);
      }
    } else {
      // ✅ FIXED: All Designations - Sirf active designations ke employees
      empWhere += ` AND E.EMPLOYEEDESIGNATION IN (
        SELECT Misc_Name FROM Misc_Mst
        WHERE Misc_Type = 95 AND ISNULL(export_type, 0) < 3
      )`;
    }

    if (EmpCode && EmpCode !== "all") {
      empWhere += ` AND E.EMPCODE = :EmpCode`;
      empRepl.EmpCode = String(EmpCode);
    }

    if (Loc_Code) {
      empWhere += ` AND E.Location = :LocCode`;
      empRepl.LocCode = String(Loc_Code);
    }

    const [emps] = await sequelize.query(
      `
      SELECT
        E.EMPCODE,
        E.EMPLOYEEDESIGNATION,
        M.Misc_Code as DesignationCode
      FROM EMPLOYEEMASTER E WITH (NOLOCK)
      LEFT JOIN Misc_Mst M WITH (NOLOCK)
        ON M.Misc_Type = 95
       AND ltrim(rtrim(M.Misc_Name)) = ltrim(rtrim(E.EMPLOYEEDESIGNATION))
       AND ISNULL(M.export_type,0) < 3
      WHERE ${empWhere}
      `,
      { replacements: empRepl }
    );

    if (!emps || emps.length === 0) {
      await sequelize?.close();
      return res.status(200).send({ Status: true, data: [], weekCount: 0 });
    }

    const empCodesSql = emps.map((e) => `'${String(e.EMPCODE).replace(/'/g, "''")}'`).join(",");

    // ============================================================
    // 2) ACTIVE FREQUENCY
    // ============================================================
    let activeFrequency = "MONTHLY";

    if (Designation && Designation !== "all" && Designation !== "All Designations" && !isNaN(Number(Designation))) {
      const [freqRows] = await sequelize.query(
        `
        SELECT TOP 1 UPPER(LTRIM(RTRIM(ISNULL(FREQUENCY,'')))) as FREQUENCY
        FROM KPI_REVIEW_POINTS WITH (NOLOCK)
        WHERE DESIGNATION = :Designation
          AND [YEAR] = :Year AND [MONTH] = :Month
        GROUP BY FREQUENCY
        ORDER BY MAX(UTD) DESC
        `,
        { replacements: { Designation: Number(Designation), Year: year, Month: month } }
      );
      activeFrequency = freqRows?.[0]?.FREQUENCY || "MONTHLY";
    } else {
      const [freqRows] = await sequelize.query(
        `
        SELECT TOP 1 UPPER(LTRIM(RTRIM(ISNULL(FREQUENCY,'')))) as FREQUENCY
        FROM KPI_REVIEW_POINTS WITH (NOLOCK)
        WHERE [YEAR] = :Year AND [MONTH] = :Month
        GROUP BY FREQUENCY
        ORDER BY MAX(UTD) DESC
        `,
        { replacements: { Year: year, Month: month } }
      );
      activeFrequency = freqRows?.[0]?.FREQUENCY || "MONTHLY";
    }

    const effectiveFrequency = isMonthly ? "MONTHLY" : activeFrequency;

    // ============================================================
    // 3) KPI MASTER - Per Designation
    // ============================================================
    const desCodes = [...new Set(emps.map(e => e.DesignationCode).filter(Boolean))];
    const desIn = desCodes.length ? desCodes.join(',') : "NULL";

    const [kpiMaxRows] = await sequelize.query(
      `
      SELECT DESIGNATION, SUM(CAST(POINTS AS FLOAT)) as MaxPerPeriod
      FROM KPI_MST WITH (NOLOCK)
      WHERE DESIGNATION IN (${desIn})
        AND ISNULL(Export_Type, 1) = 1
      GROUP BY DESIGNATION
      `
    );

    const maxPointsMap = new Map();
    (kpiMaxRows || []).forEach(r => maxPointsMap.set(Number(r.DESIGNATION), parseFloat(r.MaxPerPeriod || 0) || 0));

    // ============================================================
    // 4) FETCH KPI_REVIEW_POINTS (APPROVED)
    // ============================================================
    const [rows] = await sequelize.query(
      `
      WITH R AS (
        SELECT *,
          ROW_NUMBER() OVER(
            PARTITION BY EMPCODE, PERIOD_KEY, KPI_SEQ, ISNULL(NULLIF(LEVEL_TYPE,''),'FINAL')
            ORDER BY UTD DESC
          ) as rn
        FROM KPI_REVIEW_POINTS WITH (NOLOCK)
        WHERE EMPCODE IN (${empCodesSql})
          AND [YEAR] = :Year
          AND [MONTH] = :Month
          AND UPPER(LTRIM(RTRIM(ISNULL(FREQUENCY,'')))) = UPPER(LTRIM(RTRIM(:Freq)))
          AND UPPER(LTRIM(RTRIM(ISNULL(APPROVAL_STATUS,'APPROVED')))) = 'APPROVED'
          AND ISNULL(Export_Type,1) = 1
      )
      SELECT EMPCODE, KPI_SEQ, POINTS, LEVEL_TYPE, PERIOD_KEY
      FROM R
      WHERE rn = 1
      `,
      {
        replacements: {
          Year: year,
          Month: month,
          Freq: effectiveFrequency,
        },
      }
    );

    // ============================================================
    // 5) BUILD MAP emp->period->kpiSeq->{L1,L2,FINAL}
    // ============================================================
    const map = new Map();
    for (const r of rows || []) {
      const emp = String(r.EMPCODE);
      const period = norm(r.PERIOD_KEY);
      const seq = parseInt(r.KPI_SEQ, 10);
      const lvl = norm(r.LEVEL_TYPE) || "FINAL";
      const pts = parseFloat(r.POINTS || 0) || 0;

      if (!map.has(emp)) map.set(emp, new Map());
      const empPeriods = map.get(emp);

      if (!empPeriods.has(period)) empPeriods.set(period, new Map());
      const periodKpis = empPeriods.get(period);

      if (!periodKpis.has(seq)) periodKpis.set(seq, { L1: 0, L2: 0, FINAL: 0 });
      const obj = periodKpis.get(seq);

      if (lvl === "L1") obj.L1 = pts;
      else if (lvl === "L2") obj.L2 = pts;
      else obj.FINAL = pts;
    }

    // ============================================================
    // 6) PERIOD KEYS & LABELS - ONLY ACTIVE PERIODS WITH DATA
    // ============================================================
    let periodKeys = [];
    let periodLabels = [];

    if (effectiveFrequency === "WEEKLY") {
      // Sirf wahi weeks include karo jinka data map mein available hai
      const allWeeks = ["W1", "W2", "W3", "W4"];
      const allWeekLabels = ["Week 1", "Week 2", "Week 3", "Week 4"];

      allWeeks.forEach((wk, idx) => {
        // Check karo ki kisi bhi employee ke paas is week ka data hai
        let hasData = false;
        for (const e of emps) {
          const emp = String(e.EMPCODE);
          if (map.get(emp)?.get(wk)) {
            hasData = true;
            break;
          }
        }

        if (hasData) {
          periodKeys.push(wk);
          periodLabels.push(allWeekLabels[idx]);
        }
      });
    } else {
      periodKeys = ["M"];
      periodLabels = [new Date(0, month - 1).toLocaleString("en", { month: "long" })];
    }

    // ============================================================
    // 7) CALCULATE AVERAGE SCORE PER PERIOD
    // ============================================================
    const data = periodKeys.map((pKey, idx) => {
      let sumScore = 0;
      let empCount = 0;

      for (const e of emps) {
        const emp = String(e.EMPCODE);
        const desCode = Number(e.DesignationCode || 0);
        const empMaxPoints = maxPointsMap.get(desCode) || 0;

        const periodKpis = map.get(emp)?.get(pKey);
        if (!periodKpis) continue;

        let totalPoints = 0;
        for (const [_, lv] of periodKpis.entries()) {
          const l1 = lv.L1 || 0;
          const l2 = lv.L2 || 0;
          const fin = lv.FINAL || 0;

          if (l1 > 0 && l2 > 0) totalPoints += (l1 + l2) / 2;
          else if (fin > 0) totalPoints += fin;
          else if (l1 > 0) totalPoints += l1;
          else if (l2 > 0) totalPoints += l2;
        }

        if (totalPoints > 0 && empMaxPoints > 0) {
          sumScore += Math.min((totalPoints * 100) / empMaxPoints, 100);
          empCount++;
        }
      }

      const avg = empCount ? sumScore / empCount : 0;
      return {
        label: periodLabels[idx],
        value: Math.round(avg * 10) / 10,
        trend: Math.round(avg * 10) / 10,
        threshold: KPI_TARGET,
      };
    });

    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      data,
      weekCount: periodKeys.length  // ✅ Sirf active weeks ka count
    });
  } catch (e) {
    console.log(e);
    await sequelize?.close();
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  }
};


exports.getKpiDashboard = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const { Designation, EmpCode, Month, Year, Loc_Code } = req.body;

  const KPI_TARGET = 75;

  // ============================================================
  // SLAB TYPE CONSTANTS
  // ============================================================
  const SLAB_TYPE_LEVEL1 = 679; // Senior & Executive
  const SLAB_TYPE_LEVEL2 = 680; // Top Management

  if (!Month || !Year) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Month and Year are required" });
  }

  const month = parseInt(Month, 10);
  const year = parseInt(Year, 10);

  // ============================================================
  // HELPER FUNCTIONS FOR SLAB PARSING
  // ============================================================
  function parseBand(bandLabelRaw) {
    const s = String(bandLabelRaw || "").trim().replace(/%/g, "").replace(/\s+/g, " ");
    if (!s) return null;

    if (s.startsWith(">=")) {
      const min = parseFloat(s.slice(2));
      return min == null ? null : { min, max: null };
    }
    if (s.startsWith(">")) {
      const min = parseFloat(s.slice(1));
      return min == null ? null : { min, max: null };
    }
    if (s.includes("-")) {
      const [a, b] = s.split("-").map((x) => parseFloat(x.trim()));
      if (a == null || b == null) return null;
      return { min: a, max: b };
    }
    return null;
  }

  function findSlab(slabsParsed, percent) {
    for (const s of slabsParsed) {
      if (!s) continue;
      if (s.max == null) {
        if (percent >= s.min) return s;
      } else {
        if (percent >= s.min && percent < s.max) return s;
      }
    }
    for (let i = slabsParsed.length - 1; i >= 0; i--) {
      const s = slabsParsed[i];
      if (s && s.max != null && percent === s.max) return s;
    }
    return null;
  }

  function parseSlabs(rows) {
    return (rows || [])
      .map((r) => {
        const band = parseBand(r.BandLabel);
        const inc = parseFloat(r.IncrementValue) || 0;
        if (!band) return null;
        return { ...band, increment: inc, label: r.BandLabel };
      })
      .filter(Boolean)
      .sort((a, b) => a.min - b.min);
  }

  try {
    // ============================================================
    // 1) FILTERS
    // ============================================================
    const filters = {
      designation: Designation || "all",
      empCode: EmpCode || "all",
      month,
      year,
      locCode: Loc_Code || null,
    };

    // ============================================================
    // 2) DESIGNATION CODE
    // ============================================================
    let designationCode = null;
    let designationName = null;

    if (Designation && Designation !== "All Designations" && Designation !== "all") {
      if (!isNaN(Number(Designation))) {
        designationCode = Number(Designation);
        const [desRow] = await sequelize.query(`
          SELECT Misc_Name FROM Misc_Mst
          WHERE Misc_Type = 95 AND Misc_Code = :code
        `, { replacements: { code: designationCode } });
        designationName = desRow?.[0]?.Misc_Name || null;
      } else {
        designationName = Designation;
        const [desRow] = await sequelize.query(`
          SELECT Misc_Code FROM Misc_Mst
          WHERE Misc_Type = 95 AND Misc_Name = :name
        `, { replacements: { name: Designation } });
        designationCode = desRow?.[0]?.Misc_Code ? Number(desRow[0].Misc_Code) : null;
      }
    }

    // ============================================================
    // 3) EMPLOYEES - Saare employees
    // ============================================================
    let employeeWhere = `ISNULL(E.Export_Type, 0) < 3 AND E.LASTWOR_DATE IS NULL`;
    let employeeReplacements = {};

    if (designationName) {
      employeeWhere += ` AND E.EMPLOYEEDESIGNATION = :DesignationName`;
      employeeReplacements.DesignationName = designationName;
    } else {
      employeeWhere += ` AND E.EMPLOYEEDESIGNATION IN (
        SELECT Misc_Name FROM Misc_Mst
        WHERE Misc_Type = 95 AND ISNULL(export_type, 0) < 3
      )`;
    }

    if (Loc_Code) {
      employeeWhere += ` AND E.Location = :LocCode`;
      employeeReplacements.LocCode = String(Loc_Code);
    }

    const [employees] = await sequelize.query(`
      SELECT
        E.EMPCODE,
        E.EMPLOYEEDESIGNATION,
        E.Location,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as EmployeeName,
        M.Misc_Code as DesignationCode
      FROM EMPLOYEEMASTER E WITH (NOLOCK)
      LEFT JOIN Misc_Mst M WITH (NOLOCK)
        ON M.Misc_Type = 95
       AND ltrim(rtrim(M.Misc_Name)) = ltrim(rtrim(E.EMPLOYEEDESIGNATION))
       AND ISNULL(M.export_type,0) < 3
      WHERE ${employeeWhere}
      ORDER BY EmployeeName
    `, { replacements: employeeReplacements });

    if (!employees || employees.length === 0) {
      await sequelize?.close();
      return res.status(200).send({
        Status: true,
        Message: "No employees found for selected filters",
        data: {
          aggregateMetrics: { totalEmployees: 0, totalTasks: 0, totalCompleted: 0, totalInProgress: 0, totalPending: 0, totalOverdue: 0, totalOnTime: 0, totalDelayed: 0, completedPercentage: 0, inProgressPercentage: 0, pendingPercentage: 0, onTimePercentage: 0, overduePercentage: 0, averageKPI: 0 },
          taskDistribution: { status: { completed: 0, inProgress: 0, pending: 0, overdue: 0 }, percentages: { completed: 0, inProgress: 0, pending: 0, overdue: 0 } },
          employeeList: [],
          managerAttention: { employeesBelowTarget: 0, totalOverdueTasks: 0, improvedCount: 0, degradedCount: 0, needsAttention: [] },
          topPerformers: [],
          performanceBands: {
            "🏆 Elite": 0,
            Outstanding: 0,
            Excellent: 0,
            Strong: 0,
            Good: 0,
            Developing: 0,
            Critical: 0,
          },
          kraBreakdown: [],
          employeeData: null,
          kpiTarget: KPI_TARGET,
          weekCount: 0
        }
      });
    }

    const empCodesSql = employees.map(e => `'${String(e.EMPCODE).replace(/'/g, "''")}'`).join(',');

    // ============================================================
    // 4) ACTIVE FREQUENCY
    // ============================================================
    let activeFrequency = "MONTHLY";

    if (designationCode) {
      const [freqRows] = await sequelize.query(`
        SELECT TOP 1 UPPER(LTRIM(RTRIM(ISNULL(FREQUENCY,'')))) as FREQUENCY
        FROM KPI_REVIEW_POINTS WITH (NOLOCK)
        WHERE DESIGNATION = :Designation
          AND [YEAR] = :Year AND [MONTH] = :Month
        GROUP BY FREQUENCY
        ORDER BY MAX(UTD) DESC
      `, { replacements: { Designation: designationCode, Year: year, Month: month } });
      activeFrequency = freqRows?.[0]?.FREQUENCY || "MONTHLY";
    } else {
      const [freqRows] = await sequelize.query(`
        SELECT TOP 1 UPPER(LTRIM(RTRIM(ISNULL(FREQUENCY,'')))) as FREQUENCY
        FROM KPI_REVIEW_POINTS WITH (NOLOCK)
        WHERE [YEAR] = :Year AND [MONTH] = :Month
        GROUP BY FREQUENCY
        ORDER BY MAX(UTD) DESC
      `, { replacements: { Year: year, Month: month } });
      activeFrequency = freqRows?.[0]?.FREQUENCY || "MONTHLY";
    }

    const buildPeriods = (m, freq, y) => {
      const F = String(freq || "MONTHLY").toUpperCase();
      const monthLabel = new Date(0, m - 1).toLocaleString('en', { month: 'long' });

      if (F === "WEEKLY") {
        return [
          { key: "W1", label: `Week 1` },
          { key: "W2", label: `Week 2` },
          { key: "W3", label: `Week 3` },
          { key: "W4", label: `Week 4` }
        ];
      }
      if (F === "QUARTERLY") {
        return [
          { key: "Q1", label: `Q1 (Jan-Mar)` },
          { key: "Q2", label: `Q2 (Apr-Jun)` },
          { key: "Q3", label: `Q3 (Jul-Sep)` },
          { key: "Q4", label: `Q4 (Oct-Dec)` }
        ];
      }
      if (F === "HALF_YEARLY") {
        return [
          { key: "H1", label: `H1 (Jan-Jun)` },
          { key: "H2", label: `H2 (Jul-Dec)` }
        ];
      }
      if (F === "YEARLY") return [{ key: "Y", label: `Yearly` }];
      return [{ key: "M", label: `${monthLabel} ${y}` }];
    };

    const periodsList = buildPeriods(month, activeFrequency, year);

    // ============================================================
    // 5) KPI MASTER
    // ============================================================
    const desCodes = [...new Set(employees.map(e => e.DesignationCode).filter(Boolean))];
    const desIn = desCodes.length ? desCodes.join(',') : "NULL";

    const [kpiMaxRows] = await sequelize.query(`
      SELECT DESIGNATION, SUM(CAST(POINTS AS FLOAT)) as MaxPerPeriod
      FROM KPI_MST WITH (NOLOCK)
      WHERE DESIGNATION IN (${desIn})
        AND ISNULL(Export_Type, 1) = 1
      GROUP BY DESIGNATION
    `);

    const maxPointsMap = new Map();
    (kpiMaxRows || []).forEach(r => maxPointsMap.set(Number(r.DESIGNATION), parseFloat(r.MaxPerPeriod || 0) || 0));

    // ============================================================
    // 5.5) FETCH KPI LEVELS (for increment logic)
    // ============================================================
    const [kpiLevelRows] = await sequelize.query(`
      SELECT K.DESIGNATION, K.[LEVEL]
      FROM KPI_MST K WITH (NOLOCK)
      WHERE K.DESIGNATION IN (${desIn})
        AND ISNULL(K.Export_Type, 1) = 1
      GROUP BY K.DESIGNATION, K.[LEVEL]
    `);

    const levelMap = new Map();
    (kpiLevelRows || []).forEach(r => {
      levelMap.set(Number(r.DESIGNATION), parseInt(r.LEVEL, 10) || 1);
    });

    // ============================================================
    // 5.6) FETCH SLABS (679 = Senior & Executive, 680 = Top Management)
    // ============================================================
    const [slabRowsL1] = await sequelize.query(`
      SELECT Misc_Name as BandLabel, Misc_Abbr as IncrementValue
      FROM Misc_Mst WITH (NOLOCK)
      WHERE Misc_Type = :MISC_TYPE
        AND ISNULL(export_type, 0) < 3
      ORDER BY Misc_Code
    `, { replacements: { MISC_TYPE: SLAB_TYPE_LEVEL1 } });

    const [slabRowsL2] = await sequelize.query(`
      SELECT Misc_Name as BandLabel, Misc_Abbr as IncrementValue
      FROM Misc_Mst WITH (NOLOCK)
      WHERE Misc_Type = :MISC_TYPE
        AND ISNULL(export_type, 0) < 3
      ORDER BY Misc_Code
    `, { replacements: { MISC_TYPE: SLAB_TYPE_LEVEL2 } });

    const slabsL1 = parseSlabs(slabRowsL1);
    const slabsL2 = parseSlabs(slabRowsL2);

    // Function to get increment for employee
    function getEmployeeIncrement(kpi, designationCode) {
      const level = levelMap.get(Number(designationCode)) || 1;
      const slabs = level === 2 ? slabsL2 : slabsL1;

      const slab = findSlab(slabs, kpi);
      if (!slab) return null;

      const increment = slab.increment || 0;
      if (increment <= 0) return null;

      return {
        increment,
        bandLabel: slab.label,
        level: level === 2 ? "Top Management" : "Senior & Executive",
        slabType: level === 2 ? SLAB_TYPE_LEVEL2 : SLAB_TYPE_LEVEL1
      };
    }

    // ============================================================
    // 6) KPI_REVIEW_POINTS
    // ============================================================
    const [reviewRows] = await sequelize.query(`
      WITH R AS (
        SELECT *,
          ROW_NUMBER() OVER(
            PARTITION BY EMPCODE, PERIOD_KEY, KPI_SEQ, ISNULL(NULLIF(LEVEL_TYPE,''),'FINAL')
            ORDER BY UTD DESC
          ) as rn
        FROM KPI_REVIEW_POINTS WITH (NOLOCK)
        WHERE EMPCODE IN (${empCodesSql})
          AND [YEAR] = :Year
          AND [MONTH] = :Month
          AND UPPER(LTRIM(RTRIM(ISNULL(FREQUENCY,'')))) = UPPER(LTRIM(RTRIM(:Freq)))
          AND UPPER(LTRIM(RTRIM(ISNULL(APPROVAL_STATUS,'APPROVED')))) = 'APPROVED'
          AND ISNULL(Export_Type,1) = 1
      )
      SELECT EMPCODE, KPI_SEQ, POINTS, LEVEL_TYPE, PERIOD_KEY
      FROM R
      WHERE rn = 1
    `, {
      replacements: {
        Year: year,
        Month: month,
        Freq: activeFrequency
      }
    });

    const normalizePeriodKey = (k) => {
      const s = String(k || "").trim().toUpperCase();
      if (!s) return "M";
      if (["W1", "WK1", "WEEK1", "WEEK 1"].includes(s)) return "W1";
      if (["W2", "WK2", "WEEK2", "WEEK 2"].includes(s)) return "W2";
      if (["W3", "WK3", "WEEK3", "WEEK 3"].includes(s)) return "W3";
      if (["W4", "WK4", "WEEK4", "WEEK 4"].includes(s)) return "W4";
      return s;
    };

    const kpiDataMap = new Map();
    for (const r of reviewRows || []) {
      const emp = String(r.EMPCODE);
      const period = normalizePeriodKey(r.PERIOD_KEY);
      const seq = parseInt(r.KPI_SEQ, 10);
      const lvl = String(r.LEVEL_TYPE || "").trim().toUpperCase() || "FINAL";
      const pts = parseFloat(r.POINTS || 0) || 0;

      if (!kpiDataMap.has(emp)) kpiDataMap.set(emp, new Map());
      const empPeriods = kpiDataMap.get(emp);

      if (!empPeriods.has(period)) empPeriods.set(period, new Map());
      const periodKpis = empPeriods.get(period);

      if (!periodKpis.has(seq)) periodKpis.set(seq, { L1: 0, L2: 0, FINAL: 0 });
      const obj = periodKpis.get(seq);

      if (lvl === "L1") obj.L1 = pts;
      else if (lvl === "L2") obj.L2 = pts;
      else obj.FINAL = pts;
    }

    // ============================================================
    // 6.5) ACTIVE PERIODS COUNT
    // ============================================================
    const activePeriodsCount = periodsList.filter(p => {
      for (const emp of employees) {
        const empCode = String(emp.EMPCODE);
        if (kpiDataMap.get(empCode)?.get(p.key)) {
          return true;
        }
      }
      return false;
    }).length;

    const getPeriodTotalPoints = (empCode, periodKey) => {
      const periodKpis = kpiDataMap.get(String(empCode))?.get(String(periodKey).toUpperCase());
      if (!periodKpis) return 0;

      let sum = 0;
      for (const [_, lv] of periodKpis.entries()) {
        const l1 = lv.L1 || 0;
        const l2 = lv.L2 || 0;
        const fin = lv.FINAL || 0;

        if (l1 > 0 && l2 > 0) sum += (l1 + l2) / 2;
        else if (fin > 0) sum += fin;
        else if (l1 > 0) sum += l1;
        else if (l2 > 0) sum += l2;
      }
      return sum;
    };

    const getPeriodScore = (empCode, periodKey, empMaxPoints) => {
      const pts = getPeriodTotalPoints(empCode, periodKey);
      if (pts > 0 && empMaxPoints > 0) {
        return Math.min((pts * 100) / empMaxPoints, 100);
      }
      return 0;
    };

    // ============================================================
    // 7) TASK DATA
    // ============================================================
    const dateFrom = `${year}-${String(month).padStart(2, "0")}-01`;
    const dateTo = `${month === 12 ? year + 1 : year}-${String(month === 12 ? 1 : month + 1).padStart(2, "0")}-01`;

    const [taskRows] = await sequelize.query(`
      SELECT Emp_Code, Status, Act_Duration, Est_Duration, Started_Time, Ending_Time, Emp_date
      FROM Employee_Daily_Task WITH (NOLOCK)
      WHERE Emp_Code IN (${empCodesSql})
        AND Emp_date >= :dateFrom
        AND Emp_date < :dateTo
        ${Loc_Code ? "AND Loc_Code = :LocCode" : ""}
    `, {
      replacements: {
        dateFrom,
        dateTo,
        ...(Loc_Code ? { LocCode: String(Loc_Code) } : {})
      }
    });

    const taskStatusCategory = (status) => {
      const s = String(status || "").trim().toLowerCase();
      if (!s) return "pending";
      if (["completed", "complete", "done", "closed", "finished", "approved", "c", "comp", "cmp", "1"].includes(s)) return "completed";
      if (["in-progress", "inprogress", "in progress", "working", "started", "ongoing", "wip", "ip", "w", "wp", "2"].includes(s)) return "inProgress";
      if (["overdue", "delayed", "late", "expired", "od", "o", "ovr", "4"].includes(s)) return "overdue";
      return "pending";
    };

    const taskMap = {};
    employees.forEach(e => {
      taskMap[String(e.EMPCODE)] = { total: 0, completed: 0, inProgress: 0, pending: 0, overdue: 0, onTime: 0, delayed: 0 };
    });

    (taskRows || []).forEach(t => {
      const emp = String(t.Emp_Code);
      if (!taskMap[emp]) return;

      taskMap[emp].total++;
      const cat = taskStatusCategory(t.Status);

      if (cat === "completed") {
        taskMap[emp].completed++;
        let onTime = true;
        if (t.Act_Duration && t.Est_Duration) {
          const act = parseFloat(t.Act_Duration) || 0;
          const est = parseFloat(t.Est_Duration) || 0;
          if (est > 0 && act > est * 1.1) onTime = false;
        } else if (t.Ending_Time && t.Est_Duration) {
          const endTime = new Date(`1970-01-01T${t.Ending_Time}`);
          const startTime = t.Started_Time ? new Date(`1970-01-01T${t.Started_Time}`) : new Date(`1970-01-01T00:00:00`);
          const actual = (endTime - startTime) / (1000 * 60 * 60);
          const est = parseFloat(t.Est_Duration) || 0;
          if (est > 0 && actual > est * 1.1) onTime = false;
        }
        if (onTime) taskMap[emp].onTime++;
        else taskMap[emp].delayed++;
      } else if (cat === "inProgress") taskMap[emp].inProgress++;
      else if (cat === "overdue") taskMap[emp].overdue++;
      else taskMap[emp].pending++;
    });

    // ============================================================
    // 8) EMPLOYEE LIST - NEW PERFORMANCE SLABS + INCREMENT
    // ============================================================
    const employeeList = employees.map(emp => {
      const empCode = String(emp.EMPCODE);
      const desCode = Number(emp.DesignationCode || 0);
      const maxPoints = maxPointsMap.get(desCode) || 0;

      let totalObtained = 0;
      let periodCount = 0;
      const periodScores = {};

      for (const p of periodsList) {
        const pts = getPeriodTotalPoints(empCode, p.key);
        const score = getPeriodScore(empCode, p.key, maxPoints);
        periodScores[p.key] = score;

        if (pts > 0) {
          totalObtained += pts;
          periodCount++;
        }
      }

      const obtainedPoints = periodCount > 0 ? Math.round((totalObtained / periodCount) * 10) / 10 : 0;
      const score = maxPoints > 0 ? Math.min((obtainedPoints * 100) / maxPoints, 100) : 0;
      const kpi = Math.round(score * 10) / 10;

      const weekKeys = ["W1", "W2", "W3", "W4"];
      let trend = 0;
      let currentWeekScore = 0;
      let previousWeekScore = 0;
      let currentPeriod = null;
      let previousPeriod = null;

      if (activeFrequency === "WEEKLY") {
        for (let i = weekKeys.length - 1; i >= 0; i--) {
          if (periodScores[weekKeys[i]] > 0) {
            currentPeriod = weekKeys[i];
            currentWeekScore = periodScores[weekKeys[i]] || 0;
            break;
          }
        }

        if (currentPeriod) {
          const currentIdx = weekKeys.indexOf(currentPeriod);
          for (let j = currentIdx - 1; j >= 0; j--) {
            if (periodScores[weekKeys[j]] > 0) {
              previousPeriod = weekKeys[j];
              previousWeekScore = periodScores[weekKeys[j]] || 0;
              break;
            }
          }
        }

        if (previousWeekScore > 0 && currentWeekScore > 0) {
          trend = Math.round((currentWeekScore - previousWeekScore) * 10) / 10;
        } else {
          trend = 0;
        }
      } else {
        trend = 0;
      }

      const tm = taskMap[empCode] || { total: 0, completed: 0, inProgress: 0, pending: 0, overdue: 0, onTime: 0, delayed: 0 };
      const totalTasks = tm.total || 0;

      // ✅ NEW Performance Slab Status
      const status = kpi > 95 ? "Elite" : kpi >= 90 ? "Outstanding" : kpi >= 85 ? "Excellent" : kpi >= 80 ? "Strong" : kpi >= 75 ? "Good" : kpi >= 60 ? "Developing" : "Critical";

      // ✅ NEW: Get increment based on level + band
      const incrementInfo = getEmployeeIncrement(kpi, desCode);

      return {
        Emp_Code: empCode,
        Emp_Name: emp.EmployeeName || "Unknown",
        Designation: emp.EMPLOYEEDESIGNATION || "Unknown",
        DesignationCode: desCode || null,

        kpi,
        obtainedPoints,
        maxPoints,
        periodCount,
        hasKpiData: obtainedPoints > 0,

        trend,
        currentWeekScore: Math.round(currentWeekScore * 10) / 10,
        previousWeekScore: Math.round(previousWeekScore * 10) / 10,
        currentPeriod,
        previousPeriod,

        totalTasks,
        completedCount: tm.completed,
        inProgressCount: tm.inProgress,
        pendingCount: tm.pending,
        overdueCount: tm.overdue,
        onTimeCount: tm.onTime,
        delayedCount: tm.delayed,

        completedPercentage: totalTasks > 0 ? Math.round((tm.completed / totalTasks) * 100) : 0,
        inProgressPercentage: totalTasks > 0 ? Math.round((tm.inProgress / totalTasks) * 100) : 0,
        pendingPercentage: totalTasks > 0 ? Math.round((tm.pending / totalTasks) * 100) : 0,
        overduePercentage: totalTasks > 0 ? Math.round((tm.overdue / totalTasks) * 100) : 0,
        onTimePercentage: tm.completed > 0 ? Math.round((tm.onTime / tm.completed) * 100) : 0,

        status,
        band: kpi > 95 ? "Elite" : kpi >= 90 ? "Outstanding" : kpi >= 85 ? "Excellent" : kpi >= 80 ? "Strong" : kpi >= 75 ? "Good" : kpi >= 60 ? "Developing" : "Critical",

        // ✅ NEW: Increment Fields
        incrementPercent: incrementInfo?.increment || null,
        incrementBand: incrementInfo?.bandLabel || null,
        incrementLevel: incrementInfo?.level || null,
        incrementSlabType: incrementInfo?.slabType || null,
        hasIncrement: !!incrementInfo,
      };
    });

    employeeList.sort((a, b) => b.kpi - a.kpi);

    // ============================================================
    // 9) AGGREGATE METRICS
    // ============================================================
    const withKpi = employeeList.filter(e => e.hasKpiData);
    const overallKpi = withKpi.length
      ? Math.round((withKpi.reduce((s, e) => s + Number(e.kpi || 0), 0) / withKpi.length) * 10) / 10
      : 0;

    const totalTasks = employeeList.reduce((s, e) => s + (e.totalTasks || 0), 0);
    const totalCompleted = employeeList.reduce((s, e) => s + (e.completedCount || 0), 0);
    const totalInProgress = employeeList.reduce((s, e) => s + (e.inProgressCount || 0), 0);
    const totalPending = employeeList.reduce((s, e) => s + (e.pendingCount || 0), 0);
    const totalOverdue = employeeList.reduce((s, e) => s + (e.overdueCount || 0), 0);
    const totalOnTime = employeeList.reduce((s, e) => s + (e.onTimeCount || 0), 0);
    const totalDelayed = employeeList.reduce((s, e) => s + (e.delayedCount || 0), 0);

    const aggregateMetrics = {
      totalEmployees: employeeList.length,
      totalTasks,
      totalCompleted,
      totalInProgress,
      totalPending,
      totalOverdue,
      totalOnTime,
      totalDelayed,
      completedPercentage: totalTasks > 0 ? Math.round((totalCompleted / totalTasks) * 100) : 0,
      inProgressPercentage: totalTasks > 0 ? Math.round((totalInProgress / totalTasks) * 100) : 0,
      pendingPercentage: totalTasks > 0 ? Math.round((totalPending / totalTasks) * 100) : 0,
      onTimePercentage: totalCompleted > 0 ? Math.round((totalOnTime / totalCompleted) * 100) : 0,
      overduePercentage: totalTasks > 0 ? Math.round((totalOverdue / totalTasks) * 100) : 0,
      averageKPI: overallKpi,
    };

    // ============================================================
    // 10) TASK DISTRIBUTION
    // ============================================================
    const taskDistribution = {
      status: {
        completed: totalCompleted,
        inProgress: totalInProgress,
        pending: totalPending,
        overdue: totalOverdue
      },
      percentages: {
        completed: aggregateMetrics.completedPercentage,
        inProgress: aggregateMetrics.inProgressPercentage,
        pending: aggregateMetrics.pendingPercentage,
        overdue: aggregateMetrics.overduePercentage
      }
    };

    // ============================================================
    // 11) MANAGER ATTENTION
    // ============================================================
    const belowTarget = withKpi.filter(e => e.kpi < KPI_TARGET);
    const improvedEmployees = employeeList.filter(e => e.trend > 0);
    const degradedEmployees = employeeList.filter(e => e.trend < 0);

    const managerAttention = {
      employeesBelowTarget: belowTarget.length,
      totalOverdueTasks: totalOverdue,
      improvedCount: improvedEmployees.length,
      degradedCount: degradedEmployees.length,
      needsAttention: withKpi
        .filter(e => e.kpi < 60)
        .sort((a, b) => a.kpi - b.kpi)
        .slice(0, 5)
        .map(e => ({
          empCode: e.Emp_Code,
          name: e.Emp_Name,
          designation: e.Designation,
          kpi: e.kpi,
          overdueTasks: e.overdueCount,
          onTimePct: e.onTimePercentage,
          trend: e.trend,
          // ✅ NEW: Increment Info
          incrementPercent: e.incrementPercent,
          incrementBand: e.incrementBand,
          incrementLevel: e.incrementLevel,
          hasIncrement: e.hasIncrement
        }))
    };

    // ============================================================
    // 12) TOP PERFORMERS
    // ============================================================
    const topPerformers = [...withKpi].slice(0, 5).map((e, i) => ({
      rank: i + 1,
      empCode: e.Emp_Code,
      name: e.Emp_Name,
      designation: e.Designation,
      kpi: e.kpi,
      trend: e.trend,
      completedTasks: e.completedCount,
      onTimePct: e.onTimePercentage,
      periodCount: e.periodCount,
      rating: e.kpi > 95 ? 'Elite' : e.kpi >= 90 ? 'Outstanding' : e.kpi >= 85 ? 'Excellent' : e.kpi >= 80 ? 'Strong' : e.kpi >= 75 ? 'Good' : e.kpi >= 60 ? 'Developing' : 'Critical',
      // ✅ NEW: Increment Info
      incrementPercent: e.incrementPercent,
      incrementBand: e.incrementBand,
      incrementLevel: e.incrementLevel,
      hasIncrement: e.hasIncrement
    }));

    // ============================================================
    // 13) PERFORMANCE BANDS
    // ============================================================
    const performanceBands = {
      "🏆 Elite": withKpi.filter(e => e.band === "Elite").length,
      Outstanding: withKpi.filter(e => e.band === "Outstanding").length,
      Excellent: withKpi.filter(e => e.band === "Excellent").length,
      Strong: withKpi.filter(e => e.band === "Strong").length,
      Good: withKpi.filter(e => e.band === "Good").length,
      Developing: withKpi.filter(e => e.band === "Developing").length,
      Critical: withKpi.filter(e => e.band === "Critical").length
    };

    // ============================================================
    // 14) MOST IMPROVED / MOST DEGRADED
    // ============================================================
    const mostImproved = [...employeeList]
      .filter(e => e.trend > 0)
      .sort((a, b) => b.trend - a.trend)
      .map(e => ({
        empCode: e.Emp_Code,
        name: e.Emp_Name,
        designation: e.Designation,
        trend: e.trend,
        currentWeekScore: e.currentWeekScore,
        previousWeekScore: e.previousWeekScore,
        currentPeriod: e.currentPeriod,
        previousPeriod: e.previousPeriod,
        // ✅ NEW: Increment Info
        incrementPercent: e.incrementPercent,
        incrementBand: e.incrementBand,
        incrementLevel: e.incrementLevel,
        hasIncrement: e.hasIncrement
      }));

    const mostDegraded = [...employeeList]
      .filter(e => e.trend < 0)
      .sort((a, b) => a.trend - b.trend)
      .map(e => ({
        empCode: e.Emp_Code,
        name: e.Emp_Name,
        designation: e.Designation,
        trend: e.trend,
        currentWeekScore: e.currentWeekScore,
        previousWeekScore: e.previousWeekScore,
        currentPeriod: e.currentPeriod,
        previousPeriod: e.previousPeriod,
        // ✅ NEW: Increment Info
        incrementPercent: e.incrementPercent,
        incrementBand: e.incrementBand,
        incrementLevel: e.incrementLevel,
        hasIncrement: e.hasIncrement
      }));

    // ============================================================
    // 15) KPI BREAKDOWN
    // ============================================================
    let kraBreakdown = [];

    if (designationCode) {
      const [kpiMst] = await sequelize.query(`
        SELECT SEQ as kpiSeq, KRI_NAME as name, CAST(POINTS as float) as maxPoints
        FROM KPI_MST WITH (NOLOCK)
        WHERE DESIGNATION = :Designation
          AND ISNULL(Export_Type, 1) = 1
        ORDER BY SEQ
      `, { replacements: { Designation: designationCode } });

      const kpiMasterList = kpiMst || [];
      const perPeriodMaxPoints = kpiMasterList.reduce((s, k) => s + (parseFloat(k.maxPoints) || 0), 0);

      if (kpiMasterList.length > 0) {
        const scopeEmpCodes = employees.map(e => String(e.EMPCODE));

        const avgSeqPoints = (seq) => {
          let sum = 0;
          let cnt = 0;

          for (const empCode of scopeEmpCodes) {
            for (const p of periodsList) {
              const periodKpis = kpiDataMap.get(empCode)?.get(p.key);
              const lv = periodKpis?.get(Number(seq));
              if (!lv) continue;

              const l1 = lv.L1 || 0;
              const l2 = lv.L2 || 0;
              const fin = lv.FINAL || 0;

              let val = 0;
              if (l1 > 0 && l2 > 0) val = (l1 + l2) / 2;
              else if (fin > 0) val = fin;
              else if (l1 > 0) val = l1;
              else if (l2 > 0) val = l2;

              if (val > 0) {
                sum += val;
                cnt++;
              }
            }
          }

          return cnt ? sum / cnt : 0;
        };

        kraBreakdown = kpiMasterList.map(k => {
          const maxPts = parseFloat(k.maxPoints) || 0;
          const avgPts = avgSeqPoints(k.kpiSeq);
          const actualPct = maxPts > 0 ? Math.min((avgPts * 100) / maxPts, 100) : 0;
          const weight = perPeriodMaxPoints > 0 ? Math.round(((maxPts / perPeriodMaxPoints) * 100) * 10) / 10 : 0;

          return {
            name: k.name,
            weight,
            target: 85,
            actual: Math.round(actualPct * 10) / 10
          };
        });
      }
    }

    // ============================================================
    // 16) INDIVIDUAL EMPLOYEE DATA
    // ============================================================
    let employeeData = null;
    if (EmpCode && EmpCode !== "all") {
      const emp = employeeList.find(e => String(e.Emp_Code) === String(EmpCode));
      if (emp) {
        employeeData = {
          ...emp,
          taskStatus: {
            completed: emp.completedCount,
            inProgress: emp.inProgressCount,
            pending: emp.pendingCount,
            overdue: emp.overdueCount
          }
        };
      }
    }

    // ============================================================
    // 17) BUILD FINAL RESPONSE
    // ============================================================
    const response = {
      filters,
      activeFrequency,
      periodsList,
      weekCount: activePeriodsCount,
      aggregateMetrics,
      taskDistribution,
      employeeList,
      trendData: [],
      managerAttention,
      topPerformers,
      performanceBands,
      kraBreakdown,
      employeeData,
      mostImproved,
      mostDegraded,
      kpiTarget: KPI_TARGET,
      // ✅ NEW: Slab Info
      slabsL1,
      slabsL2,
      levelMap: Object.fromEntries(levelMap)
    };

    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      Message: "KPI Dashboard data fetched successfully",
      data: response
    });

  } catch (error) {
    console.error("KPI Dashboard API Error:", error);
    await sequelize?.close();
    return res.status(500).send({
      Status: false,
      Message: error.message || "Internal Server Error"
    });
  }
};

exports.saveEmployeeProject = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const t = await sequelize.transaction();
  const data = req.body.formData;
  console.log(data, "Incoming Employee Project data");

  try {
    if (data.UPD) {
      // ---------- UPDATE ----------
      await sequelize.query(
        `UPDATE Employee_Project SET
                    Emp_Name        = :Emp_Name,
                    Emp_Code        = :Emp_Code,
                    Emp_date        = :Emp_date,
                    Project_Name    = :Project_Name,
                    Project_Desc    = :Project_Desc,
                    Project_Type    = :Project_Type,
                    Status          = :Status,
                    Est_Days        = :Est_Days,
                    Started_Date    = :Started_Date,
                    Ending_Date     = :Ending_Date,
                    Act_Day         = :Act_Day,
                    Paused_Days     = :Paused_Days,
                    Emp_Remark      = :Emp_Remark,
                    Image1          = :Image1,
                    Image2          = :Image2,
                    Image3          = :Image3,
                    ExcelFile       = :ExcelFile,
                    Loc_Code        = :Loc_Code
                WHERE UPD = :UPD`,
        {
          replacements: {
            Emp_Name: data.Emp_Name || null,
            Emp_Code: data.Emp_Code || null,
            Emp_date: data.Emp_date || null,
            Project_Name: data.Project_Name || null,
            Project_Desc: data.Project_Desc || null,
            Project_Type: data.Project_Type || null,
            Status: data.Status || null,
            Est_Days: data.Est_Days || null,
            Started_Date: data.Started_Date || null,
            Ending_Date: data.Ending_Date || null,
            Act_Day: data.Act_Day || null,
            Paused_Days: data.Paused_Days || null,
            Emp_Remark: data.Emp_Remark || null,
            Image1: data.Image1 || null,
            Image2: data.Image2 || null,
            Image3: data.Image3 || null,
            ExcelFile: data.ExcelFile || null,
            Loc_Code: data.Loc_Code || null,
            UPD: data.UPD,
          },
          transaction: t,
        }
      );
    } else {
      // ---------- INSERT ----------
      await sequelize.query(
        `INSERT INTO Employee_Project (
                    Emp_Name, Emp_Code, Emp_date,
                    Project_Name, Project_Desc, Project_Type, Status,
                    Est_Days, Started_Date, Ending_Date, Act_Day, Paused_Days,
                    Emp_Remark,
                    Image1, Image2, Image3, ExcelFile,
                    Loc_Code, Create_by, Created_At
                ) VALUES (
                    :Emp_Name, :Emp_Code, :Emp_date,
                    :Project_Name, :Project_Desc, :Project_Type, :Status,
                    :Est_Days, :Started_Date, :Ending_Date, :Act_Day, :Paused_Days,
                    :Emp_Remark,
                    :Image1, :Image2, :Image3, :ExcelFile,
                    :Loc_Code, :Create_by, GETDATE()
                )`,
        {
          replacements: {
            Emp_Name: data.Emp_Name || null,
            Emp_Code: data.Emp_Code || null,
            Emp_date: data.Emp_date || null,
            Project_Name: data.Project_Name || null,
            Project_Desc: data.Project_Desc || null,
            Project_Type: data.Project_Type || null,
            Status: data.Status || null,
            Est_Days: data.Est_Days || null,
            Started_Date: data.Started_Date || null,
            Ending_Date: data.Ending_Date || null,
            Act_Day: data.Act_Day || null,
            Paused_Days: data.Paused_Days || null,
            Emp_Remark: data.Emp_Remark || null,
            Image1: data.Image1 || null,
            Image2: data.Image2 || null,
            Image3: data.Image3 || null,
            ExcelFile: data.ExcelFile || null,
            Loc_Code: data.Loc_Code || null,
            Create_by: data.Emp_Code || null,
          },
          transaction: t,
        }
      );
    }

    await t.commit();
    res.status(200).send({
      Status: true,
      Message: data.UPD ? "Project updated successfully" : "Project saved successfully",
      Result: null,
    });
  } catch (error) {
    console.error("Error in saveEmployeeProject:", error);
    if (t) await t.rollback();
    res.status(500).send({
      Status: false,
      Message: "Error occurred while saving project",
      Result: null,
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.getEmployeeProject = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Emp_Code, Emp_date } = req.body;

  try {
    const result = await sequelize.query(
      `SELECT * FROM Employee_Project
             WHERE Emp_Code = :Emp_Code
             ${Emp_date ? "AND Emp_date = :Emp_date" : ""}
             ORDER BY UPD DESC`,
      {
        replacements: { Emp_Code, Emp_date },
        type: sequelize.QueryTypes.SELECT,
      }
    );

    res.status(200).send({
      Status: true,
      Message: "Data fetched successfully",
      Result: result,
    });
  } catch (error) {
    console.error("Error in getEmployeeProject:", error);
    res.status(500).send({
      Status: false,
      Message: "Error occurred while fetching project",
      Result: null,
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

async function sendWhatsAppToEmployees(compCode, empCodes, taskData, createdBy) {
  const sequelize = await dbname({ headers: { compcode: compCode } }, compCode);

  try {
    // ✅ Check: Emp_Code valid hai ya nahi
    if (!empCodes || empCodes.trim() === "") {
      await sequelize.close();
      return { success: false, message: "No employee codes provided" };
    }

    // 1️⃣ Employee list fetch karo (mobile numbers + names ke saath)
    const empCodeArray = empCodes.split(',').map(c => c.trim()).filter(c => c !== "");

    if (empCodeArray.length === 0) {
      await sequelize.close();
      return { success: false, message: "No valid employee codes found" };
    }

    // ✅ FIX: Correct way to use placeholders with sequelize
    const placeholders = empCodeArray.map((_, i) => `:emp${i}`).join(',');
    const replacements = {};
    empCodeArray.forEach((code, i) => {
      replacements[`emp${i}`] = code;
    });

    // ✅ FIX: Query with named parameters
    const employees = await sequelize.query(
      `SELECT EMPCODE, MOBILE_NO, EMPFIRSTNAME, EMPLASTNAME 
       FROM EMPLOYEEMASTER 
       WHERE EMPCODE IN (${placeholders}) 
         AND (LASTWOR_DATE IS NULL OR LASTWOR_DATE = '')
         AND (Export_Type < 3 OR Export_Type IS NULL)`,
      {
        replacements: replacements,
        type: sequelize.QueryTypes.SELECT
      }
    );

    // ✅ Check: employees array hai ya nahi
    if (!employees || employees.length === 0) {
      await sequelize.close();
      return {
        success: false,
        message: "No active employees found with valid mobile numbers",
        employees: []
      };
    }

    // 2️⃣ Company name fetch karo
    const companyResult = await sequelize.query(
      `SELECT TOP 1 comp_name FROM comp_mst`,
      { type: sequelize.QueryTypes.SELECT }
    );

    const compName = companyResult[0]?.comp_name || "Company";
    const createdByName = createdBy || taskData.CreatedBy || "Manager";

    // 3️⃣ Task data extract karo
    const empDate = taskData.Emp_date || "";
    const taskTitle = taskData.Task_Title || "New Task";
    const taskDesc = taskData.Task_Desc || "";
    const projectType = taskData.Project_Type || "";
    const priority = taskData.Priority || "";
    const estDate = taskData.Est_Date || "";

    // 4️⃣ Project Type aur Priority ka label convert karo
    const projectTypeMap = {
      "1": "New",
      "2": "Existing"
    };
    const priorityMap = {
      "1": "Low",
      "2": "Medium",
      "3": "High"
    };
    const projectTypeLabel = projectTypeMap[projectType] || projectType || "N/A";
    const priorityLabel = priorityMap[priority] || priority || "N/A";

    // ✅ Format date (DD-MM-YYYY)
    const formatDate = (dateStr) => {
      if (!dateStr) return "";
      const parts = dateStr.split("-");
      if (parts.length === 3) {
        return `${parts[2]}-${parts[1]}-${parts[0]}`;
      }
      return dateStr;
    };

    const formattedEmpDate = formatDate(empDate);
    const formattedEstDate = formatDate(estDate);

    // 5️⃣ Sabhi employees ko WhatsApp bhejo
    let sentCount = 0;
    let failedCount = 0;
    const failedEmployees = [];

    for (const emp of employees) {
      try {
        const employeeName = `${emp.EMPFIRSTNAME || ''} ${emp.EMPLASTNAME || ''}`.trim();
        const mobileNumber = emp.MOBILE_NO;

        if (!mobileNumber) {
          failedCount++;
          failedEmployees.push(`${emp.EMPCODE} - No Mobile Number`);
          continue;
        }
        console.log("📲 WHATSAPP DATA:", {
          mobileNumber: mobileNumber.toString(),
          templateName: "task_assignment",
          parameters: [
            { type: "text", text: createdByName },     // {{1}}
            { type: "text", text: employeeName },       // {{2}}
            { type: "text", text: emp.EMPCODE },        // {{3}}
            { type: "text", text: formattedEmpDate },   // {{4}}
            { type: "text", text: taskTitle },          // {{5}}
            { type: "text", text: taskDesc },           // {{6}}
            { type: "text", text: projectTypeLabel },   // {{7}}
            { type: "text", text: priorityLabel },      // {{8}}
            { type: "text", text: formattedEstDate },   // {{9}}
          ]
        });
        const result = await SendWhatsAppMessgae(
          compCode,
          mobileNumber.toString(),
          "task_assignment",
          [
            { type: "text", text: createdByName },     // {{1}}
            { type: "text", text: employeeName },       // {{2}}
            { type: "text", text: emp.EMPCODE },        // {{3}}
            { type: "text", text: formattedEmpDate },   // {{4}}
            { type: "text", text: taskTitle },          // {{5}}
            { type: "text", text: taskDesc },           // {{6}}
            { type: "text", text: projectTypeLabel },   // {{7}}
            { type: "text", text: priorityLabel },      // {{8}}
            { type: "text", text: formattedEstDate },   // {{9}}
          ]
        );

        if (result && result.success !== false) {
          sentCount++;
          console.log(`✅ WHATSAPP SENT SUCCESSFULLY TO: ${employeeName} (${mobileNumber})`);
        } else {
          failedCount++;
          failedEmployees.push(`${emp.EMPCODE} - ${result?.message || 'Failed'}`);
        }

        // Rate limiting (optional)
        await new Promise(resolve => setTimeout(resolve, 1000));

      } catch (err) {
        failedCount++;
        failedEmployees.push(`${emp.EMPCODE} - ${err.message}`);
      }
    }
    if (failedEmployees.length > 0) {
      failedEmployees.forEach(f => console.log(`   - ${f}`));
    }
    await sequelize.close();
    return {
      success: true,
      sentCount,
      failedCount,
      total: employees.length,
      failedEmployees,
      message: `WhatsApp sent to ${sentCount} out of ${employees.length} employees`
    };

  } catch (error) {
    console.error("Error in sendWhatsAppToEmployees:", error);
    if (sequelize) await sequelize.close();
    return {
      success: false,
      message: error.message || "Failed to send WhatsApp messages",
      error: error.message
    };
  }
}

// ✅ Updated saveManagerTaskEntry function
exports.saveManagerTaskEntry = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const t = await sequelize.transaction();
  const data = req.body.formData;
  const sendWhatsApp = req.body.sendWhatsApp || false;

  // ✅ Login user ka EMPCODE
  const loginEmpCode = req.headers.empcode || req.headers.EMPCODE || null;

  // ✅ createdBy wapas define karo (WhatsApp ke liye)
  const createdBy = req.body.createdBy || data.Emp_Name || "Manager";

  console.log(data, "Incoming Manager Task Entry data");

  const replacements = {
    Emp_Name: data.Emp_Name || null,
    Emp_Code: data.Emp_Code || null,
    Emp_date: data.Emp_date || null,
    Task_Title: data.Task_Title || null,
    Task_Desc: data.Task_Desc || null,
    Project_Type: data.Project_Type || null,
    Priority: data.Priority || null,
    Status: data.Status || null,
    Employee_Task_Status: data.Employee_Task_Status || null,
    Est_Date: data.Est_Date || null,
    Started_Date: data.Started_Date || null,
    Started_Time: data.Started_Time || null,
    Ending_Date: data.Ending_Date || null,
    Ending_Time: data.Ending_Time || null,
    Act_Day: data.Act_Day || null,
    Paused_Days: data.Paused_Days || null,
    Instructions_Remark: data.Instructions_Remark || null,
    Image1: data.Image1 || null,
    Image2: data.Image2 || null,
    Image3: data.Image3 || null,
    ExcelFile: data.ExcelFile || null,
    Loc_Code: data.Loc_Code || null,
  };

  let whatsAppResult = null;
  let transactionCommitted = false;   // ✅ Track karo

  try {
    if (data.UPD) {
      await sequelize.query(
        `UPDATE Manager_Task_Entry SET
                    Emp_Name = :Emp_Name, Emp_Code = :Emp_Code, Emp_date = :Emp_date,
                    Task_Title = :Task_Title, Task_Desc = :Task_Desc, Project_Type = :Project_Type,
                    Priority = :Priority, Status = :Status, Employee_Task_Status = :Employee_Task_Status,
                    Est_Date = :Est_Date, Started_Date = :Started_Date, Started_Time = :Started_Time,
                    Ending_Date = :Ending_Date, Ending_Time = :Ending_Time, Act_Day = :Act_Day,
                    Paused_Days = :Paused_Days, Instructions_Remark = :Instructions_Remark,
                    Image1 = :Image1, Image2 = :Image2, Image3 = :Image3, ExcelFile = :ExcelFile,
                    Loc_Code = :Loc_Code
                WHERE UPD = :UPD`,
        { replacements: { ...replacements, UPD: data.UPD }, transaction: t }
      );
    } else {
      await sequelize.query(
        `INSERT INTO Manager_Task_Entry (
                    Emp_Name, Emp_Code, Emp_date, Task_Title, Task_Desc, Project_Type,
                    Priority, Status, Employee_Task_Status, Est_Date, Started_Date, Started_Time,
                    Ending_Date, Ending_Time, Act_Day, Paused_Days, Instructions_Remark,
                    Image1, Image2, Image3, ExcelFile, Loc_Code, Create_by, Created_At
                ) VALUES (
                    :Emp_Name, :Emp_Code, :Emp_date, :Task_Title, :Task_Desc, :Project_Type,
                    :Priority, :Status, :Employee_Task_Status, :Est_Date, :Started_Date, :Started_Time,
                    :Ending_Date, :Ending_Time, :Act_Day, :Paused_Days, :Instructions_Remark,
                    :Image1, :Image2, :Image3, :ExcelFile, :Loc_Code, :Create_by, GETDATE()
                )`,
        {
          replacements: {
            ...replacements,
            Create_by: loginEmpCode || data.Emp_Code || null
          },
          transaction: t
        }
      );
    }

    await t.commit();
    transactionCommitted = true;   // ✅ Mark karo

    // ✅ WhatsApp section — ab createdBy defined hai
    let whatsAppStatus = "";
    if (sendWhatsApp && data.Emp_Code) {
      whatsAppResult = await sendWhatsAppToEmployees(
        req.headers.compcode,
        data.Emp_Code,
        {
          Emp_date: data.Emp_date,
          Task_Title: data.Task_Title,
          Task_Desc: data.Task_Desc,
          Project_Type: data.Project_Type,
          Priority: data.Priority,
          Est_Date: data.Est_Date,
          CreatedBy: createdBy
        },
        createdBy
      );

      if (whatsAppResult.success) {
        whatsAppStatus = `✅ WhatsApp sent to ${whatsAppResult.sentCount}/${whatsAppResult.total} employees`;
        if (whatsAppResult.failedCount > 0) {
          whatsAppStatus += ` ❌ ${whatsAppResult.failedCount} failed`;
        }
      } else {
        whatsAppStatus = `❌ WhatsApp failed: ${whatsAppResult.message}`;
      }
    }

    res.status(200).send({
      Status: true,
      Message: data.UPD ? "Task updated successfully" : "Task saved successfully",
      WhatsAppStatus: whatsAppStatus || "No WhatsApp sent",
      WhatsAppResult: whatsAppResult,
      Result: null,
    });

  } catch (error) {
    console.error("Error in saveManagerTaskEntry:", error);

    // ✅ Rollback sirf tab karo jab commit na hua ho
    if (t && !transactionCommitted) {
      try {
        await t.rollback();
      } catch (rollbackError) {
        console.error("Rollback error:", rollbackError);
      }
    }

    // ✅ Agar error commit ke BAAD aaya (WhatsApp error), to bhi success response bhejo
    if (transactionCommitted) {
      res.status(200).send({
        Status: true,
        Message: data.UPD ? "Task updated successfully (WhatsApp failed)" : "Task saved successfully (WhatsApp failed)",
        WhatsAppStatus: "❌ WhatsApp failed",
        WhatsAppResult: null,
        Result: null,
      });
    } else {
      res.status(500).send({
        Status: false,
        Message: "Error occurred while saving task",
        Result: null,
      });
    }
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.getManagerTaskEntry = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Date_From, Date_To, Emp_Code } = req.body;
  const loginEmpCode = req.headers.empcode || req.headers.EMPCODE || null;

  try {
    const result = await sequelize.query(
      `SELECT * FROM Manager_Task_Entry
       WHERE 1=1
       ${Date_From && Date_To ? "AND Emp_date BETWEEN :Date_From AND :Date_To" : ""}
       ${Emp_Code ? "AND ',' + Emp_Code + ',' LIKE '%,' + :Emp_Code + ',%'" : ""}
       ${loginEmpCode ? "AND Create_by = :loginEmpCode" : ""}
       ORDER BY UPD DESC`,
      {
        replacements: { Date_From, Date_To, Emp_Code, loginEmpCode },
        type: sequelize.QueryTypes.SELECT
      }
    );
    res.status(200).send({ Status: true, Message: "Data fetched successfully", Result: result });
  } catch (error) {
    console.error("Error in getManagerTaskEntry:", error);
    res.status(500).send({ Status: false, Message: "Error occurred while fetching tasks", Result: null });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.getManagerTaskEntryonlylogiEmployee = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Date_From, Date_To, Emp_Code } = req.body;

  const loginEmpCode = req.headers.empcode || req.headers.EMPCODE || null;

  try {
    const result = await sequelize.query(
      `SELECT * FROM Manager_Task_Entry
       WHERE 1=1
       ${Date_From && Date_To
        ? `AND (
                (Emp_date BETWEEN :Date_From AND :Date_To)
                OR (Est_Date BETWEEN :Date_From AND :Date_To)
                OR (Emp_date <= :Date_To AND Est_Date >= :Date_From)
              )`
        : ""
      }
       ${Emp_Code ? "AND ',' + LTRIM(RTRIM(Emp_Code)) + ',' LIKE '%,' + LTRIM(RTRIM(:Emp_Code)) + ',%'" : ""}
       ${loginEmpCode ? "AND ',' + LTRIM(RTRIM(Emp_Code)) + ',' LIKE '%,' + LTRIM(RTRIM(:loginEmpCode)) + ',%'" : ""}
       ORDER BY UPD DESC`,
      {
        replacements: { Date_From, Date_To, Emp_Code, loginEmpCode },
        type: sequelize.QueryTypes.SELECT,
      }
    );
    res.status(200).send({ Status: true, Message: "Data fetched successfully", Result: result });
  } catch (error) {
    console.error("Error in getManagerTaskEntry:", error);
    res.status(500).send({ Status: false, Message: "Error occurred while fetching tasks", Result: null });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.getAllDesignationsPerformance = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const { Month, Year } = req.body;

  if (!Month || !Year) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "Month and Year are required"
    });
  }

  try {
    // ============================================================
    // 1. GET ACTIVE FREQUENCY FOR EACH DESIGNATION (from KPI_REVIEW_POINTS)
    // ============================================================
    const [freqRows] = await sequelize.query(`
      select
        DESIGNATION,
        upper(ltrim(rtrim(isnull(FREQUENCY,'')))) as FREQUENCY
      from KPI_REVIEW_POINTS
      where isnull(Export_Type,1) = 1
      group by DESIGNATION, upper(ltrim(rtrim(isnull(FREQUENCY,''))))
    `);

    const designationFreqMap = {};
    for (const row of freqRows || []) {
      designationFreqMap[String(row.DESIGNATION)] = String(row.FREQUENCY).trim().toUpperCase();
    }

    // ============================================================
    // 2. GET ALL ACTIVE EMPLOYEES WITH DESIGNATION
    // ============================================================
    const [allEmployees] = await sequelize.query(`
      SELECT
        E.EMPCODE,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as EmployeeName,
        M.Misc_Code as DesignationCode,
        M.Misc_Name as DesignationName
      FROM EMPLOYEEMASTER E
      INNER JOIN Misc_Mst M ON M.Misc_Name = E.EMPLOYEEDESIGNATION
      WHERE M.Misc_Type = 95
        AND ISNULL(E.Export_Type, 0) < 3
        AND E.LASTWOR_DATE IS NULL
        AND ISNULL(M.export_type, 0) < 3
    `);

    if (!allEmployees || allEmployees.length === 0) {
      await sequelize?.close();
      return res.status(200).send({ Status: true, data: [] });
    }

    // ============================================================
    // 3. GET KPI MASTER (Max Per Period) for each designation
    // ============================================================
    const designations = [...new Set(allEmployees.map(e => e.DesignationCode))];
    const [kpiMasters] = await sequelize.query(`
      SELECT DESIGNATION, SUM(CAST(POINTS AS FLOAT)) as MaxPerPeriod
      FROM KPI_MST
      WHERE DESIGNATION IN (${designations.join(',')})
        AND ISNULL(Export_Type, 1) = 1
      GROUP BY DESIGNATION
    `);

    const maxPointsMap = new Map();
    for (const row of kpiMasters || []) {
      maxPointsMap.set(row.DESIGNATION, parseFloat(row.MaxPerPeriod || 0));
    }

    // ============================================================
    // 4. ✅ BUILD PERIODS LIST (Employee View Logic)
    // ============================================================
    const buildPeriods = (month, freq, year) => {
      const monthLabel = new Date(0, month - 1).toLocaleString('en', { month: 'long' });

      if (freq === "WEEKLY") {
        return [
          { key: "W1", label: `Week 1 - ${monthLabel} ${year}` },
          { key: "W2", label: `Week 2 - ${monthLabel} ${year}` },
          { key: "W3", label: `Week 3 - ${monthLabel} ${year}` },
          { key: "W4", label: `Week 4 - ${monthLabel} ${year}` },
        ];
      }
      if (freq === "QUARTERLY") {
        return [
          { key: "Q1", label: `Quarter 1 (Jan-Mar) - ${year}` },
          { key: "Q2", label: `Quarter 2 (Apr-Jun) - ${year}` },
          { key: "Q3", label: `Quarter 3 (Jul-Sep) - ${year}` },
          { key: "Q4", label: `Quarter 4 (Oct-Dec) - ${year}` },
        ];
      }
      if (freq === "HALF_YEARLY") {
        return [
          { key: "H1", label: `Half Year 1 (Jan-Jun) - ${year}` },
          { key: "H2", label: `Half Year 2 (Jul-Dec) - ${year}` },
        ];
      }
      if (freq === "YEARLY") {
        return [{ key: "Y", label: `Yearly - ${year}` }];
      }
      return [{ key: "M", label: `${monthLabel} ${year}` }];
    };

    // ============================================================
    // 5. GET ACTIVE FREQUENCY PER EMPLOYEE (for query)
    // ============================================================
    const empFreqMap = {};
    for (const emp of allEmployees) {
      const desCode = String(emp.DesignationCode);
      const freq = designationFreqMap[desCode] || "MONTHLY";
      empFreqMap[emp.EMPCODE] = freq;
    }

    // Build unique frequency list
    const uniqueFreqs = [...new Set(Object.values(empFreqMap))];
    const freqInClause = uniqueFreqs.map(f => `'${f}'`).join(',');

    // ============================================================
    // 6. ✅ FETCH ALL APPROVED DATA FOR ALL PERIODS (Employee View Logic)
    // ============================================================
    const empCodes = allEmployees.map(e => `'${e.EMPCODE}'`).join(',');

    const [allRawPoints] = await sequelize.query(`
      SELECT
        EMPCODE,
        KPI_SEQ,
        POINTS,
        LEVEL_TYPE,
        PERIOD_KEY
      FROM KPI_REVIEW_POINTS
      WHERE EMPCODE IN (${empCodes})
        AND [YEAR] = :Year
        AND [MONTH] = :Month
        AND FREQUENCY IN (${freqInClause})
        AND APPROVAL_STATUS = 'APPROVED'
        AND ISNULL(Export_Type, 1) = 1
    `, {
      replacements: {
        Year: parseInt(Year, 10),
        Month: parseInt(Month, 10),
      }
    });

    // ============================================================
    // 7. ✅ CALCULATE SCORES - Employee View Grand Total Logic
    // ============================================================
    const allEmpScores = allEmployees.map(emp => {
      const empCode = String(emp.EMPCODE);
      const freq = empFreqMap[emp.EMPCODE] || "MONTHLY";
      const periodsList = buildPeriods(parseInt(Month), freq, parseInt(Year));

      let totalObtained = 0;
      let periodCount = 0;

      // Har period ke liye data nikalo
      for (const period of periodsList) {
        const periodData = (allRawPoints || []).filter(
          r => r.PERIOD_KEY === period.key && String(r.EMPCODE) === empCode
        );

        if (periodData.length > 0) {
          let rowTotal = 0;

          // Har KPI ka average points nikalo (L1 & L2 logic)
          const kpiMap = new Map();
          for (const row of periodData) {
            const kpiSeq = parseInt(row.KPI_SEQ, 10);
            const levelType = String(row.LEVEL_TYPE || '').toUpperCase();
            const points = parseFloat(row.POINTS || 0);

            if (!kpiMap.has(kpiSeq)) kpiMap.set(kpiSeq, { L1: 0, L2: 0 });
            if (levelType === 'L1') kpiMap.get(kpiSeq).L1 = points;
            if (levelType === 'L2') kpiMap.get(kpiSeq).L2 = points;
          }

          for (const [kpiSeq, levels] of kpiMap.entries()) {
            const l1 = levels.L1 || 0;
            const l2 = levels.L2 || 0;

            if (l1 > 0 && l2 > 0) {
              rowTotal += (l1 + l2) / 2;
            } else if (l1 > 0) {
              rowTotal += l1;
            } else if (l2 > 0) {
              rowTotal += l2;
            }
          }

          if (rowTotal > 0) {
            periodCount++;
            totalObtained += rowTotal;
          }
        }
      }

      const avgPoints = periodCount > 0 ? Math.round((totalObtained / periodCount) * 10) / 10 : 0;
      const maxPoints = maxPointsMap.get(emp.DesignationCode) || 0;
      const score = maxPoints > 0 ? Math.min((avgPoints * 100) / maxPoints, 100) : 0;

      return {
        ...emp,
        score: Math.round(score * 10) / 10,
        obtainedPoints: avgPoints,
        maxPoints: maxPoints,
        activeFrequency: freq,
        hasData: avgPoints > 0,
        periodCount: periodCount,
      };
    });

    // ============================================================
    // 8. SORT & RETURN
    // ============================================================
    const sorted = allEmpScores.sort((a, b) => b.score - a.score);

    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      message: "All designations performance fetched",
      data: sorted,
    });

  } catch (error) {
    console.error('All Designations API Error:', error);
    await sequelize?.close();
    return res.status(500).send({
      Status: false,
      Message: error.message || "Internal Server Error"
    });
  }
};
exports.acceptManagerTask = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { UPD, Accepted_By } = req.body;

  if (!UPD || !Accepted_By) {
    return res.status(400).send({ Status: false, Message: "UPD and Accepted_By are required", Result: null });
  }

  try {
    await sequelize.query(
      `UPDATE Manager_Task_Entry SET Accepted_By = :Accepted_By, Accepted_On = GETDATE() WHERE UPD = :UPD`,
      { replacements: { UPD, Accepted_By }, type: sequelize.QueryTypes.UPDATE }
    );
    res.status(200).send({ Status: true, Message: "Task accepted successfully", Result: null });
  } catch (error) {
    console.error("Error in acceptManagerTask:", error);
    res.status(500).send({ Status: false, Message: "Error occurred while accepting task", Result: null });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.getManagerViewDataTaskAll = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { dateFrom, dateTo } = req.body;

  if (!dateFrom || !dateTo) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "dateFrom and dateTo are required",
    });
  }

  try {
    // Reporting check NAHI hai, sirf date range
    const result = await sequelize.query(
      `SELECT 
         edt.*,
         LTRIM(RTRIM(r1.EMPLOYEEDESIGNATION)) AS Reporting_1_Designation,
         LTRIM(RTRIM(r2.EMPLOYEEDESIGNATION)) AS Reporting_2_Designation,
         LTRIM(RTRIM(r3.EMPLOYEEDESIGNATION)) AS Reporting_3_Designation
       FROM Employee_Daily_Task edt
       LEFT JOIN EMPLOYEEMASTER em ON LTRIM(RTRIM(em.EMPCODE)) = LTRIM(RTRIM(edt.Emp_Code))
       LEFT JOIN EMPLOYEEMASTER r1 ON LTRIM(RTRIM(r1.EMPCODE)) = LTRIM(RTRIM(em.Reporting_1))
       LEFT JOIN EMPLOYEEMASTER r2 ON LTRIM(RTRIM(r2.EMPCODE)) = LTRIM(RTRIM(em.Reporting_2))
       LEFT JOIN EMPLOYEEMASTER r3 ON LTRIM(RTRIM(r3.EMPCODE)) = LTRIM(RTRIM(em.Reporting_3))
       WHERE edt.Emp_date BETWEEN :dateFrom AND :dateTo
       ORDER BY edt.Emp_date DESC, edt.UTD DESC`,
      {
        replacements: { dateFrom, dateTo },
        type: sequelize.QueryTypes.SELECT,
      }
    );

    // Header ke liye designations (rows se hi nikal lo)
    const r1Set = new Set();
    const r2Set = new Set();
    const r3Set = new Set();
    for (const row of result || []) {
      if (row.Reporting_1_Designation) r1Set.add(row.Reporting_1_Designation);
      if (row.Reporting_2_Designation) r2Set.add(row.Reporting_2_Designation);
      if (row.Reporting_3_Designation) r3Set.add(row.Reporting_3_Designation);
    }

    const headerDesignations = {
      Reporting_1_Designation: Array.from(r1Set).join(" / "),
      Reporting_2_Designation: Array.from(r2Set).join(" / "),
      Reporting_3_Designation: Array.from(r3Set).join(" / "),
    };

    return res.status(200).send({
      Status: true,
      Message: "All data fetched successfully",
      Result: result,
      headerDesignations,
    });
  } catch (error) {
    console.error("Error in getManagerViewDataTaskAll:", error);
    return res.status(500).send({
      Status: false,
      Message: "Error occurred while fetching all data",
      Result: null,
    });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.getMonthRangePerformanceDistribution = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const { Designation, FromMonth, FromYear, ToMonth, ToYear, Loc_Code } = req.body;

  if (!FromMonth || !FromYear || !ToMonth || !ToYear) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "FromMonth, FromYear, ToMonth, ToYear are required" });
  }

  const fromMonth = parseInt(FromMonth, 10);
  const fromYear = parseInt(FromYear, 10);
  const toMonth = parseInt(ToMonth, 10);
  const toYear = parseInt(ToYear, 10);

  const SLAB_TYPE_LEVEL1 = 679;
  const SLAB_TYPE_LEVEL2 = 680;
  const KPI_TARGET = 75;

  function parseBand(bandLabelRaw) {
    const s = String(bandLabelRaw || "").trim().replace(/%/g, "").replace(/\s+/g, " ");
    if (!s) return null;

    if (s.startsWith(">=")) {
      const min = parseFloat(s.slice(2));
      return min == null ? null : { min, max: null };
    }
    if (s.startsWith(">")) {
      const min = parseFloat(s.slice(1));
      return min == null ? null : { min, max: null };
    }
    if (s.includes("-")) {
      const [a, b] = s.split("-").map((x) => parseFloat(x.trim()));
      if (a == null || b == null) return null;
      return { min: a, max: b };
    }
    return null;
  }

  function findSlab(slabsParsed, percent) {
    for (const s of slabsParsed) {
      if (!s) continue;
      if (s.max == null) {
        if (percent >= s.min) return s;
      } else {
        if (percent >= s.min && percent < s.max) return s;
      }
    }
    for (let i = slabsParsed.length - 1; i >= 0; i--) {
      const s = slabsParsed[i];
      if (s && s.max != null && percent === s.max) return s;
    }
    return null;
  }

  function parseSlabs(rows) {
    return (rows || [])
      .map((r) => {
        const band = parseBand(r.BandLabel);
        const inc = parseFloat(r.IncrementValue) || 0;
        if (!band) return null;
        return { ...band, increment: inc, label: r.BandLabel };
      })
      .filter(Boolean)
      .sort((a, b) => a.min - b.min);
  }

  function buildMonthRange(fromM, fromY, toM, toY) {
    const months = [];
    let currentM = fromM;
    let currentY = fromY;

    while (currentY < toY || (currentY === toY && currentM <= toM)) {
      months.push({ month: currentM, year: currentY });
      currentM++;
      if (currentM > 12) {
        currentM = 1;
        currentY++;
      }
    }

    return months;
  }

  function normalizePeriodKey(k) {
    const s = String(k || "").trim().toUpperCase();
    if (!s) return "M";
    if (["W1", "WK1", "WEEK1", "WEEK 1"].includes(s)) return "W1";
    if (["W2", "WK2", "WEEK2", "WEEK 2"].includes(s)) return "W2";
    if (["W3", "WK3", "WEEK3", "WEEK 3"].includes(s)) return "W3";
    if (["W4", "WK4", "WEEK4", "WEEK 4"].includes(s)) return "W4";
    return s;
  }

  try {
    let employeeWhere = `ISNULL(E.Export_Type, 0) < 3 AND E.LASTWOR_DATE IS NULL`;
    let employeeReplacements = {};

    if (Designation && Designation !== "All Designations" && Designation !== "all") {
      if (!isNaN(Number(Designation))) {
        employeeWhere += ` AND E.EMPLOYEEDESIGNATION = (
          SELECT Misc_Name FROM Misc_Mst WHERE Misc_Type = 95 AND Misc_Code = :DesignationCode
        )`;
        employeeReplacements.DesignationCode = Number(Designation);
      } else {
        employeeWhere += ` AND E.EMPLOYEEDESIGNATION = :DesignationName`;
        employeeReplacements.DesignationName = Designation;
      }
    } else {
      employeeWhere += ` AND E.EMPLOYEEDESIGNATION IN (
        SELECT Misc_Name FROM Misc_Mst
        WHERE Misc_Type = 95 AND ISNULL(export_type, 0) < 3
      )`;
    }

    if (Loc_Code) {
      employeeWhere += ` AND E.Location = :LocCode`;
      employeeReplacements.LocCode = String(Loc_Code);
    }

    const [employees] = await sequelize.query(`
      SELECT
        E.EMPCODE,
        E.EMPLOYEEDESIGNATION,
        E.Location,
        ltrim(rtrim(
          concat(
            isnull(E.TITLE,''),
            case when isnull(E.TITLE,'')='' then '' else ' ' end,
            isnull(E.EMPFIRSTNAME,''),
            case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
            isnull(E.EMPLASTNAME,'')
          )
        )) as EmployeeName,
        M.Misc_Code as DesignationCode
      FROM EMPLOYEEMASTER E WITH (NOLOCK)
      LEFT JOIN Misc_Mst M WITH (NOLOCK)
        ON M.Misc_Type = 95
       AND ltrim(rtrim(M.Misc_Name)) = ltrim(rtrim(E.EMPLOYEEDESIGNATION))
       AND ISNULL(M.export_type,0) < 3
      WHERE ${employeeWhere}
      ORDER BY EmployeeName
    `, { replacements: employeeReplacements });

    if (!employees || employees.length === 0) {
      await sequelize?.close();
      return res.status(200).send({
        Status: true,
        data: {
          monthRange: { from: { month: fromMonth, year: fromYear }, to: { month: toMonth, year: toYear } },
          performanceBands: {
            "🏆 Elite": 0, Outstanding: 0, Excellent: 0, Strong: 0, Good: 0, Developing: 0, Critical: 0
          },
          employees: [],
          bandEmployees: {}
        }
      });
    }

    const empCodesSql = employees.map(e => `'${String(e.EMPCODE).replace(/'/g, "''")}'`).join(',');
    const monthRange = buildMonthRange(fromMonth, fromYear, toMonth, toYear);

    const desCodes = [...new Set(employees.map(e => e.DesignationCode).filter(Boolean))];
    const desIn = desCodes.length ? desCodes.join(',') : "NULL";

    const [kpiMaxRows] = await sequelize.query(`
      SELECT DESIGNATION, SUM(CAST(POINTS AS FLOAT)) as MaxPerPeriod
      FROM KPI_MST WITH (NOLOCK)
      WHERE DESIGNATION IN (${desIn})
        AND ISNULL(Export_Type, 1) = 1
      GROUP BY DESIGNATION
    `);

    const maxPointsMap = new Map();
    (kpiMaxRows || []).forEach(r => maxPointsMap.set(Number(r.DESIGNATION), parseFloat(r.MaxPerPeriod || 0) || 0));

    const [kpiLevelRows] = await sequelize.query(`
      SELECT K.DESIGNATION, K.[LEVEL]
      FROM KPI_MST K WITH (NOLOCK)
      WHERE K.DESIGNATION IN (${desIn})
        AND ISNULL(K.Export_Type, 1) = 1
      GROUP BY K.DESIGNATION, K.[LEVEL]
    `);

    const levelMap = new Map();
    (kpiLevelRows || []).forEach(r => {
      levelMap.set(Number(r.DESIGNATION), parseInt(r.LEVEL, 10) || 1);
    });

    const [slabRowsL1] = await sequelize.query(`
      SELECT Misc_Name as BandLabel, Misc_Abbr as IncrementValue
      FROM Misc_Mst WITH (NOLOCK)
      WHERE Misc_Type = :MISC_TYPE
        AND ISNULL(export_type, 0) < 3
      ORDER BY Misc_Code
    `, { replacements: { MISC_TYPE: SLAB_TYPE_LEVEL1 } });

    const [slabRowsL2] = await sequelize.query(`
      SELECT Misc_Name as BandLabel, Misc_Abbr as IncrementValue
      FROM Misc_Mst WITH (NOLOCK)
      WHERE Misc_Type = :MISC_TYPE
        AND ISNULL(export_type, 0) < 3
      ORDER BY Misc_Code
    `, { replacements: { MISC_TYPE: SLAB_TYPE_LEVEL2 } });

    const slabsL1 = parseSlabs(slabRowsL1);
    const slabsL2 = parseSlabs(slabRowsL2);

    function getEmployeeIncrement(kpi, designationCode) {
      const level = levelMap.get(Number(designationCode)) || 1;
      const slabs = level === 2 ? slabsL2 : slabsL1;

      const slab = findSlab(slabs, kpi);
      if (!slab) return null;

      const increment = slab.increment || 0;
      if (increment <= 0) return null;

      return {
        increment,
        bandLabel: slab.label,
        bandRange: slab.max ? `${slab.min}%-${slab.max}%` : `>${slab.min}%`,
        level: level === 2 ? "Top Management" : "Senior & Executive",
        slabType: level === 2 ? SLAB_TYPE_LEVEL2 : SLAB_TYPE_LEVEL1
      };
    }

    const [allReviewRows] = await sequelize.query(`
      WITH R AS (
        SELECT *,
          ROW_NUMBER() OVER(
            PARTITION BY EMPCODE, [YEAR], [MONTH], PERIOD_KEY, KPI_SEQ, ISNULL(NULLIF(LEVEL_TYPE,''),'FINAL')
            ORDER BY UTD DESC
          ) as rn
        FROM KPI_REVIEW_POINTS WITH (NOLOCK)
        WHERE EMPCODE IN (${empCodesSql})
          AND (
            ([YEAR] * 100 + [MONTH]) >= :FromKey
            AND ([YEAR] * 100 + [MONTH]) <= :ToKey
          )
          AND UPPER(LTRIM(RTRIM(ISNULL(APPROVAL_STATUS,'APPROVED')))) = 'APPROVED'
          AND ISNULL(Export_Type,1) = 1
      )
      SELECT EMPCODE, KPI_SEQ, POINTS, LEVEL_TYPE, PERIOD_KEY, [YEAR], [MONTH], FREQUENCY
      FROM R
      WHERE rn = 1
    `, {
      replacements: {
        FromKey: fromYear * 100 + fromMonth,
        ToKey: toYear * 100 + toMonth
      }
    });

    const kpiDataMap = new Map();

    for (const r of allReviewRows || []) {
      const emp = String(r.EMPCODE);
      const yr = parseInt(r.YEAR, 10);
      const mn = parseInt(r.MONTH, 10);
      const period = normalizePeriodKey(r.PERIOD_KEY);
      const seq = parseInt(r.KPI_SEQ, 10);
      const lvl = String(r.LEVEL_TYPE || "").trim().toUpperCase() || "FINAL";
      const pts = parseFloat(r.POINTS || 0) || 0;

      if (!kpiDataMap.has(emp)) kpiDataMap.set(emp, new Map());
      const empMonths = kpiDataMap.get(emp);

      if (!empMonths.has(yr)) empMonths.set(yr, new Map());
      const yearMonths = empMonths.get(yr);

      if (!yearMonths.has(mn)) yearMonths.set(mn, new Map());
      const monthPeriods = yearMonths.get(mn);

      if (!monthPeriods.has(period)) monthPeriods.set(period, new Map());
      const periodKpis = monthPeriods.get(period);

      if (!periodKpis.has(seq)) periodKpis.set(seq, { L1: 0, L2: 0, FINAL: 0 });
      const obj = periodKpis.get(seq);

      if (lvl === "L1") obj.L1 = pts;
      else if (lvl === "L2") obj.L2 = pts;
      else obj.FINAL = pts;
    }

    const employeeResults = employees.map(emp => {
      const empCode = String(emp.EMPCODE);
      const desCode = Number(emp.DesignationCode || 0);
      const maxPoints = maxPointsMap.get(desCode) || 0;

      let totalScore = 0;
      let totalPeriodsWithData = 0;

      for (const { year: yr, month: mn } of monthRange) {
        const yearMonths = kpiDataMap.get(empCode)?.get(yr);
        const monthPeriods = yearMonths?.get(mn);

        if (!monthPeriods) continue;

        for (const [period, periodKpis] of monthPeriods.entries()) {
          let totalPoints = 0;

          for (const [_, lv] of periodKpis.entries()) {
            const l1 = lv.L1 || 0;
            const l2 = lv.L2 || 0;
            const fin = lv.FINAL || 0;

            if (l1 > 0 && l2 > 0) totalPoints += (l1 + l2) / 2;
            else if (fin > 0) totalPoints += fin;
            else if (l1 > 0) totalPoints += l1;
            else if (l2 > 0) totalPoints += l2;
          }

          if (totalPoints > 0 && maxPoints > 0) {
            const score = Math.min((totalPoints * 100) / maxPoints, 100);
            totalScore += score;
            totalPeriodsWithData++;
          }
        }
      }

      const avgKpi = totalPeriodsWithData > 0
        ? Math.round((totalScore / totalPeriodsWithData) * 10) / 10
        : 0;

      const incrementInfo = getEmployeeIncrement(avgKpi, desCode);

      return {
        Emp_Code: empCode,
        Emp_Name: emp.EmployeeName || "Unknown",
        Designation: emp.EMPLOYEEDESIGNATION || "Unknown",
        DesignationCode: desCode || null,
        kpi: avgKpi,
        hasData: avgKpi > 0,
        periodCount: totalPeriodsWithData,
        incrementPercent: incrementInfo?.increment || null,
        incrementBand: incrementInfo?.bandLabel || null,
        incrementBandRange: incrementInfo?.bandRange || null,
        incrementLevel: incrementInfo?.level || null,
        hasIncrement: !!incrementInfo,
        status: avgKpi > 95 ? "Elite" : avgKpi >= 90 ? "Outstanding" : avgKpi >= 85 ? "Excellent" : avgKpi >= 80 ? "Strong" : avgKpi >= 75 ? "Good" : avgKpi >= 60 ? "Developing" : "Critical",
        band: avgKpi > 95 ? "Elite" : avgKpi >= 90 ? "Outstanding" : avgKpi >= 85 ? "Excellent" : avgKpi >= 80 ? "Strong" : avgKpi >= 75 ? "Good" : avgKpi >= 60 ? "Developing" : "Critical",
      };
    });

    employeeResults.sort((a, b) => b.kpi - a.kpi);

    const employeesWithData = employeeResults.filter(e => e.hasData);

    const performanceBands = {
      "🏆 Elite": employeesWithData.filter(e => e.band === "Elite").length,
      "Outstanding": employeesWithData.filter(e => e.band === "Outstanding").length,
      "Excellent": employeesWithData.filter(e => e.band === "Excellent").length,
      "Strong": employeesWithData.filter(e => e.band === "Strong").length,
      "Good": employeesWithData.filter(e => e.band === "Good").length,
      "Developing": employeesWithData.filter(e => e.band === "Developing").length,
      "Critical": employeesWithData.filter(e => e.band === "Critical").length,
    };

    const bandEmployees = {
      "🏆 Elite": employeesWithData.filter(e => e.band === "Elite"),
      "Outstanding": employeesWithData.filter(e => e.band === "Outstanding"),
      "Excellent": employeesWithData.filter(e => e.band === "Excellent"),
      "Strong": employeesWithData.filter(e => e.band === "Strong"),
      "Good": employeesWithData.filter(e => e.band === "Good"),
      "Developing": employeesWithData.filter(e => e.band === "Developing"),
      "Critical": employeesWithData.filter(e => e.band === "Critical"),
    };

    const response = {
      monthRange: {
        from: { month: fromMonth, year: fromYear },
        to: { month: toMonth, year: toYear },
        months: monthRange,
        totalMonths: monthRange.length
      },
      performanceBands,
      employees: employeeResults,
      bandEmployees,
      totalEmployees: employeeResults.length,
      employeesWithData: employeesWithData.length,
    };

    await sequelize?.close();
    return res.status(200).send({
      Status: true,
      Message: "Month range performance distribution fetched successfully",
      data: response
    });

  } catch (error) {
    console.error("Month Range Performance Distribution API Error:", error);
    await sequelize?.close();
    return res.status(500).send({
      Status: false,
      Message: error.message || "Internal Server Error"
    });
  }
};

exports.getTaskKpiPoints = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  const {
    Designation,
    Year,
    Month,
    Frequency,
    PeriodKey,
    EmpCode,
    KRA_SEQ,
  } = req.body;

  console.log('📌 Task KPI Request:', { Designation, Year, Month, Frequency, PeriodKey, EmpCode, KRA_SEQ });

  if (!Designation || !Year || !Month || !Frequency || !PeriodKey) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "Designation, Year, Month, Frequency, PeriodKey are required",
    });
  }

  try {
    // ============================================================
    // 1. Get employees
    // ============================================================
    let empQuery = `
      SELECT EMPCODE,
             ltrim(rtrim(concat(
               isnull(TITLE,''),
               case when isnull(TITLE,'')='' then '' else ' ' end,
               isnull(EMPFIRSTNAME,''),
               case when isnull(EMPLASTNAME,'')='' then '' else ' ' end,
               isnull(EMPLASTNAME,'')
             ))) as EmployeeName
      FROM EMPLOYEEMASTER
      WHERE EMPLOYEEDESIGNATION = (
        SELECT Misc_Name FROM Misc_Mst WHERE Misc_Type = 95 AND Misc_Code = :Designation
      )
      AND ISNULL(Export_Type, 0) < 3
      AND LASTWOR_DATE IS NULL
    `;

    const replacements = { Designation: parseInt(Designation, 10) };

    if (EmpCode) {
      empQuery += ` AND EMPCODE = :EmpCode`;
      replacements.EmpCode = String(EmpCode).trim();
    }

    const [employees] = await sequelize.query(empQuery, { replacements });

    if (!employees || employees.length === 0) {
      return res.status(200).send({
        Status: true,
        data: [],
        message: "No employees found for this designation",
      });
    }

    const empCodes = employees.map(e => e.EMPCODE);

    // ============================================================
    // 2. Date range (Week/Month/Quarter/Year)
    // ============================================================
    const year = parseInt(Year, 10);
    const month = parseInt(Month, 10);

    const formatDate = (d) => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    const firstDay = new Date(year, month - 1, 1);
    const lastDay = new Date(year, month, 0);

    let rangeStart = formatDate(firstDay);
    let rangeEnd = formatDate(lastDay);

    const weekRanges = {
      'W1': { start: 1, end: 7 },
      'W2': { start: 8, end: 14 },
      'W3': { start: 15, end: 21 },
      'W4': { start: 22, end: 31 }
    };

    if (Frequency === 'WEEKLY' && weekRanges[PeriodKey]) {
      const range = weekRanges[PeriodKey];
      const startDate = new Date(year, month - 1, range.start);
      const endDate = new Date(year, month - 1, range.end);
      rangeStart = formatDate(startDate);
      rangeEnd = formatDate(endDate);
    }

    console.log('📌 Date Range:', rangeStart, 'to', rangeEnd);
    // ============================================================
    // 3. Get Task KPI — SAARE deduction-applicable KRAs
    // ============================================================
    let kpiQuery;
    let kpiReplacements = { Designation: parseInt(Designation, 10) };

    if (KRA_SEQ) {
      // Specific KRA chahiye
      kpiQuery = `
        SELECT UTD, SEQ, POINTS as maxPoints, KRI_NAME
        FROM KPI_MST
        WHERE DESIGNATION = :Designation
          AND ISNULL(Export_Type, 1) = 1
          AND SEQ = :KRA_SEQ
      `;
      kpiReplacements.KRA_SEQ = parseInt(KRA_SEQ, 10);
    } else {
      // ✅ SAARE deduction-applicable KRAs lo
      kpiQuery = `
        SELECT UTD, SEQ, POINTS as maxPoints, KRI_NAME
        FROM KPI_MST
        WHERE DESIGNATION = :Designation
          AND ISNULL(Export_Type, 1) = 1
          AND KRA_DEDUCTION_APPLICABLE = 1
      `;
    }

    const [kpiRows] = await sequelize.query(kpiQuery, { replacements: kpiReplacements });
    console.log(kpiRows, "kpiRows");

    if (!kpiRows || kpiRows.length === 0) {
      return res.status(200).send({
        Status: true,
        data: [],
        message: "No Task KPI found",
      });
    }

    // ============================================================
    // 4. Get Manager_Task_Entry data (ek baar lo — sab KRA ke liye)
    // ============================================================
    const taskQuery = `
      SELECT 
        UPD,
        Emp_Code,
        Emp_Name,
        Task_Title,
        Created_At,
        Accepted_On,
        Accepted_By,
        DATEDIFF(MINUTE, Created_At, GETDATE()) as MinutesSinceCreation
      FROM Manager_Task_Entry
      WHERE CAST(Created_At AS DATE) >= :rangeStart
        AND CAST(Created_At AS DATE) <= :rangeEnd
      ORDER BY Created_At DESC
    `;

    const [allTasks] = await sequelize.query(taskQuery, {
      replacements: { rangeStart, rangeEnd },
    });

    console.log('📌 Total Tasks Found:', allTasks.length);

    // ============================================================
    // 5. Process — HAR deduction-applicable KRA ke liye
    // ============================================================
    const result = [];

    for (const taskKpi of kpiRows) {
      const maxPoints = parseFloat(taskKpi.maxPoints) || 0;

      for (const emp of employees) {
        const empCode = String(emp.EMPCODE).trim();

        const empTasks = allTasks.filter((t) => {
          const taskEmpCodes = String(t.Emp_Code || "")
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean);
          return taskEmpCodes.includes(empCode);
        });

        let totalDeduction = 0;
        const deductionDetails = [];

        for (const task of empTasks) {
          let isOverdue = false;
          let reason = "";
          let diffMinutes = 0;

          if (!task.Accepted_On) {
            diffMinutes = parseInt(task.MinutesSinceCreation, 10) || 0;
            if (diffMinutes > 60) {   // ✅ 5 minute
              isOverdue = true;
              reason = `Task not accepted within 5 minutes (${diffMinutes} min elapsed)`;
            }
          } else {
            const createdTime = new Date(task.Created_At).getTime();
            const acceptedTime = new Date(task.Accepted_On).getTime();
            diffMinutes = Math.round((acceptedTime - createdTime) / (1000 * 60));
            if (diffMinutes > 60) {   // ✅ 5 minute
              isOverdue = true;
              reason = `Task accepted late (${diffMinutes} min after creation)`;
            }
          }

          if (isOverdue) {
            totalDeduction += 1;
            deductionDetails.push({
              UPD: task.UPD,
              taskTitle: task.Task_Title,
              created: task.Created_At,
              accepted: task.Accepted_On,
              acceptedBy: task.Accepted_By,
              minutesElapsed: diffMinutes,
              deduction: 1,
              reason,
            });
          }
        }

        const finalPoints = Math.max(0, maxPoints - totalDeduction);

        // ✅ Har KRA ke liye alag row push karo
        result.push({
          EMPCODE: empCode,
          EmployeeName: emp.EmployeeName,
          KPI_SEQ: taskKpi.SEQ,
          KPI_NAME: taskKpi.KRI_NAME,
          MAX_POINTS: maxPoints,
          TOTAL_DEDUCTION: totalDeduction,
          FINAL_POINTS: parseFloat(finalPoints.toFixed(2)),
          TOTAL_TASKS: empTasks.length,
          OVERDUE_TASKS: totalDeduction,
          DEDUCTION_DETAILS: deductionDetails,
        });
      }
    }

    return res.status(200).send({
      Status: true,
      data: result,
      message: "Task KPI points calculated successfully for all applicable KRAs",
    });
  } catch (e) {
    console.error('❌ ERROR in getTaskKpiPoints:', e);
    return res.status(500).send({
      Status: false,
      Message: "Internal Server Error",
      Error: e.message,
    });
  } finally {
    await sequelize?.close();
  }
};


exports.KRAPointDeductionMaster = async function (req, res) {
  let sequelize;

  try {
    const compCode = req.headers.compcode;

    if (!compCode) {
      return res.status(400).json({
        error: "Compcode is required",
      });
    }

    // ✅ FIX: req aur compCode dono pass karo
    sequelize = await dbname(req, compCode);

    const [result] = await sequelize.query(`
      SELECT 
        CAST(MISC_NAME AS varchar) AS label,
        Misc_code AS value
      FROM misc_mst
      WHERE Misc_Type = 684
        AND export_type < 3
    `);

    console.log(result, "result");

    res.status(200).json({
      message: "Data fetched successfully",
      data: result,
    });

  } catch (error) {
    console.error("Error fetching data:", error.message);
    res.status(500).json({
      error: "Failed to fetch data",
    });
  } finally {
    if (sequelize) {
      await sequelize.close();
    }
  }
};


function safeParse(json, fallback) {
  try { return json ? JSON.parse(json) : fallback; } catch { return fallback; }
}

// ---------- LIST for main table (Payroll, Sales CRM, etc.) ----------
exports.getModuleRegistryList = async function (req, res) {
  // const CompCode = "DBCON";
  const CompCode = req.headers.compcode || req.headers.Comp_Code;
  const sequelize = await dbname(req, CompCode);
  try {
    const rows = await sequelize.query(
      `SELECT Module_Key, Module_Title, Sub_Module_Title, Parent_Key, Level,
              Developed_By, Current_Owner, Is_Live, Progress_Percent
       FROM Module_registry`,
      { type: sequelize.QueryTypes.SELECT }
    );
    res.status(200).send({ Status: true, Result: rows });
  } catch (error) {
    console.error("Error in getModuleRegistryList:", error);
    res.status(500).send({ Status: false, Message: "Error fetching list" });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

// ---------- GET single node detail (jab sidebar me kisi sub-module pe click ho) ----------
exports.getModuleRegistry = async function (req, res) {
  // const CompCode = "DBCON";
  const CompCode = req.headers.compcode || req.headers.Comp_Code;
  const sequelize = await dbname(req, CompCode);
  try {
    const { Module_Key } = req.body;
    const result = await sequelize.query(
      `SELECT * FROM Module_registry WHERE Module_Key = :Module_Key`,
      { replacements: { Module_Key }, type: sequelize.QueryTypes.SELECT }
    );
    const row = result?.[0] || null;
    if (row) {
      row.Documents = safeParse(row.Documents, []);
      row.Active_Clients = safeParse(row.Active_Clients, []);
      row.Support_Team = safeParse(row.Support_Team, []);
      row.Certificates = safeParse(row.Certificates, []);
      row.Issues_QA = safeParse(row.Issues_QA, []);
      row.Support_Issue = safeParse(row.Support_Issue, []);
      row.Support_Team_Training = safeParse(row.Support_Team_Training, []);
      row.Certification_Test = safeParse(row.Certification_Test, []);
    }
    res.status(200).send({ Status: true, Result: row });
  } catch (error) {
    console.error("Error in getModuleRegistry:", error);
    res.status(500).send({ Status: false, Message: "Error fetching data" });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

// ---------- SAVE / UPDATE (upsert) ----------
exports.saveModuleRegistry = async function (req, res) {
  // const CompCode = "DBCON";
  const CompCode = req.headers.compcode || req.headers.Comp_Code;
  const sequelize = await dbname(req, CompCode);
  const t = await sequelize.transaction();
  const data = req.body.formData;

  try {
    const existing = await sequelize.query(
      `SELECT TOP 1 MRID FROM Module_registry WHERE Module_Key = :Module_Key`,
      { replacements: { Module_Key: data.Module_Key }, type: sequelize.QueryTypes.SELECT, transaction: t }
    );

    const replacements = {
      Module_Key: data.Module_Key,
      Module_Title: data.Module_Title || null,
      Sub_Module_Title: data.Sub_Module_Title || null,
      Parent_Key: data.Parent_Key || null,
      Level: data.Level || null,
      Developed_By: data.Developed_By || null,
      Current_Owner: data.Current_Owner || null,
      Dev_Start_Date: data.Dev_Start_Date || null,
      Dev_End_Date: data.Dev_End_Date || null,
      Duration_Days: data.Duration_Days || null,
      Documents: JSON.stringify(data.Documents || []),
      Active_Clients: JSON.stringify(data.Active_Clients || []),
      Support_Team: JSON.stringify(data.Support_Team || []),
      Certificates: JSON.stringify(data.Certificates || []),
      Amend_Type: data.Amend_Type || null,
      Amend_DiscussedBy: data.Amend_DiscussedBy || null,
      Amend_ApprovedBy: data.Amend_ApprovedBy || null,
      Amend_CompletedBy: data.Amend_CompletedBy || null,
      Issues_QA: JSON.stringify(data.Issues_QA || []),
      Support_Issue: JSON.stringify(data.Support_Issue || []),
      Support_Team_Training: JSON.stringify(data.Support_Team_Training || []),
      Certification_Test: JSON.stringify(data.Certification_Test || []),
      Is_Live: data.Is_Live ? 1 : 0,
      Progress_Percent: data.Progress_Percent || 0,
      Create_by: data.Create_by || null,
    };

    if (existing?.[0]?.MRID) {
      // ---------- UPDATE ----------
      await sequelize.query(
        `UPDATE Module_registry SET
            Module_Title=:Module_Title, Sub_Module_Title=:Sub_Module_Title,
            Parent_Key=:Parent_Key, Level=:Level,
            Developed_By=:Developed_By, Current_Owner=:Current_Owner,
            Dev_Start_Date=:Dev_Start_Date, Dev_End_Date=:Dev_End_Date, Duration_Days=:Duration_Days,
            Documents=:Documents, Active_Clients=:Active_Clients,
            Support_Team=:Support_Team, Certificates=:Certificates,
            Amend_Type=:Amend_Type, Amend_DiscussedBy=:Amend_DiscussedBy,
            Amend_ApprovedBy=:Amend_ApprovedBy, Amend_CompletedBy=:Amend_CompletedBy,
            Issues_QA=:Issues_QA,Support_Issue=:Support_Issue, 
            Support_Team_Training=:Support_Team_Training,Certification_Test = :Certification_Test,
            Is_Live=:Is_Live, Progress_Percent=:Progress_Percent
          WHERE Module_Key=:Module_Key`,
        { replacements, transaction: t }
      );
    } else {
      // ---------- INSERT ----------
      await sequelize.query(
        `INSERT INTO Module_registry (
            Module_Key, Module_Title, Sub_Module_Title, Parent_Key, Level,
            Developed_By, Current_Owner, Dev_Start_Date, Dev_End_Date, Duration_Days,
            Documents, Active_Clients, Support_Team, Certificates,
            Amend_Type, Amend_DiscussedBy, Amend_ApprovedBy, Amend_CompletedBy,
            Issues_QA, Support_Issue, Support_Team_Training,Certification_Test, Is_Live, Progress_Percent, Create_by, Created_At
          ) VALUES (
            :Module_Key, :Module_Title, :Sub_Module_Title, :Parent_Key, :Level,
            :Developed_By, :Current_Owner, :Dev_Start_Date, :Dev_End_Date, :Duration_Days,
            :Documents, :Active_Clients, :Support_Team, :Certificates,
            :Amend_Type, :Amend_DiscussedBy, :Amend_ApprovedBy, :Amend_CompletedBy,
            :Issues_QA, :Support_Issue, :Support_Team_Training, :Certification_Test, :Is_Live, :Progress_Percent, :Create_by, GETDATE()
          )`,
        { replacements, transaction: t, type: sequelize.QueryTypes.INSERT }
      );
    }

    await t.commit();
    res.status(200).send({ Status: true, Message: "Saved successfully" });
  } catch (error) {
    console.error("Error in saveModuleRegistry:", error);
    if (t) await t.rollback();
    res.status(500).send({ Status: false, Message: "Error occurred while saving" });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.importActiveClientsExcel = async function (req, res) {
  try {
    const XLSX = require("xlsx");

    const file = req.files?.[0];

    if (!file) {
      return res.status(400).send({
        Status: false,
        Message: "No file uploaded",
      });
    }

    const wb = XLSX.read(file.buffer, {
      type: "buffer",
      cellDates: false,
    });

    const sheet = wb.Sheets[wb.SheetNames[0]];

    const rows = XLSX.utils.sheet_to_json(sheet, {
      defval: "",
    });

    if (!rows.length) {
      return res.status(400).send({
        Status: false,
        Message: "Excel file is empty.",
      });
    }

    // Excel serial number -> dd-mm-yyyy
    const toDDMMYYYY = (val) => {
      if (val === null || val === undefined || val === "") return "";

      // Excel serial number
      if (typeof val === "number" && Number.isFinite(val)) {
        const ms = Math.round((val - 25569) * 86400 * 1000);
        const d = new Date(ms);

        if (isNaN(d.getTime())) return "";

        const dd = String(d.getUTCDate()).padStart(2, "0");
        const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
        const yyyy = d.getUTCFullYear();

        return `${dd}-${mm}-${yyyy}`;
      }

      let s = String(val).trim().replace(/\//g, "-");

      const parts = s.split("-").map((p) => p.trim());

      if (parts.length === 3) {
        let [a, b, c] = parts;

        // yyyy-mm-dd
        if (a.length === 4) {
          return `${c.padStart(2, "0")}-${b.padStart(2, "0")}-${a}`;
        }

        // 2 digit year
        if (c.length === 2) {
          c = "20" + c;
        }

        const n1 = parseInt(a, 10);
        const n2 = parseInt(b, 10);

        if (!Number.isFinite(n1) || !Number.isFinite(n2)) {
          return "";
        }

        if (n1 > 12) {
          // dd-mm-yyyy
          return `${String(n1).padStart(2, "0")}-${String(n2).padStart(2, "0")}-${c}`;
        } else if (n2 > 12) {
          // mm-dd-yyyy
          return `${String(n2).padStart(2, "0")}-${String(n1).padStart(2, "0")}-${c}`;
        } else {
          // India format: dd-mm-yyyy
          return `${String(n1).padStart(2, "0")}-${String(n2).padStart(2, "0")}-${c}`;
        }
      }

      return "";
    };

    const clients = [];
    const validationErrors = [];

    rows.forEach((r, index) => {
      const excelRow = index + 2; // Header row = 1

      const rawName =
        r.Name ??
        r.name ??
        r.NAME ??
        r.Client ??
        r.client ??
        "";

      const rawDate =
        r.Date ??
        r.date ??
        r.DATE ??
        r.since ??
        r.Since ??
        "";

      const name = String(rawName).trim();
      const since = toDDMMYYYY(rawDate);

      // NAME mandatory
      if (!name) {
        validationErrors.push(
          `Row ${excelRow}: Name is mandatory.`
        );
      }

      // DATE mandatory
      if (!rawDate || !since) {
        validationErrors.push(
          `Row ${excelRow}: Date is mandatory and must be valid.`
        );
      }

      if (name && since) {
        clients.push({
          name,
          since,
        });
      }
    });

    // Agar koi validation error hai to import mat karo
    if (validationErrors.length > 0) {
      return res.status(400).send({
        Status: false,
        Message: "Excel validation failed.",
        Errors: validationErrors,
      });
    }

    if (!clients.length) {
      return res.status(400).send({
        Status: false,
        Message: "No valid client records found in Excel.",
      });
    }

    return res.status(200).send({
      Status: true,
      Message: "Excel imported successfully.",
      Result: clients,
    });

  } catch (error) {
    console.error("Error in importActiveClientsExcel:", error);

    return res.status(500).send({
      Status: false,
      Message: "Error importing excel",
    });
  }
};

// Add this in your controller file
exports.geteEmployees = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const [rows] = await sequelize.query(`
      SELECT 
        E.EMPCODE as value,
        ltrim(rtrim(concat(
          isnull(E.TITLE,''), 
          case when isnull(E.TITLE,'')='' then '' else ' ' end,
          isnull(E.EMPFIRSTNAME,''), 
          case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
          isnull(E.EMPLASTNAME,'')
        ))) as label,
        E.EMPLOYEEDESIGNATION as designation
      FROM EMPLOYEEMASTER E WITH (NOLOCK)
      WHERE isnull(E.Export_Type,0) < 3 
        AND E.LASTWOR_DATE IS NULL
      ORDER BY label
    `);

    return res.status(200).send({ Status: true, data: rows });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

exports.getActiveEmployeesOnly = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const [rows] = await sequelize.query(`
      SELECT 
        E.EMPCODE as value,
        ltrim(rtrim(concat(
          isnull(E.TITLE,''), 
          case when isnull(E.TITLE,'')='' then '' else ' ' end,
          isnull(E.EMPFIRSTNAME,''), 
          case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
          isnull(E.EMPLASTNAME,'')
        ))) as label,
        E.EMPLOYEEDESIGNATION as designation
      FROM EMPLOYEEMASTER E WITH (NOLOCK)
      WHERE isnull(E.Export_Type,0) < 3 
        AND E.LASTWOR_DATE IS NULL
      ORDER BY label
    `);

    return res.status(200).send({ Status: true, data: rows });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};


exports.getSupportTeamEmployees = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);

  try {
    const [rows] = await sequelize.query(`
      SELECT 
        E.EMPCODE as value,
        ltrim(rtrim(concat(
          isnull(E.TITLE,''), 
          case when isnull(E.TITLE,'')='' then '' else ' ' end,
          isnull(E.EMPFIRSTNAME,''), 
          case when isnull(E.EMPLASTNAME,'')='' then '' else ' ' end,
          isnull(E.EMPLASTNAME,'')
        ))) as label,
        E.EMPLOYEEDESIGNATION as designation
      FROM EMPLOYEEMASTER E WITH (NOLOCK)
      WHERE isnull(E.Export_Type,0) < 3 
        AND E.LASTWOR_DATE IS NULL
        AND (
          E.EMPLOYEEDESIGNATION LIKE '%GM-IT%'
          OR E.EMPLOYEEDESIGNATION LIKE '%Technical Support Excutive%'
          OR E.EMPLOYEEDESIGNATION LIKE '%COO%'
        )
      ORDER BY label
    `);

    return res.status(200).send({ Status: true, data: rows });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

exports.SupportIssueTitle = async function (req, res) {
  let sequelize;

  try {
    const compCode = req.headers.compcode;
    if (!compCode) {
      return res.status(400).json({
        error: "Compcode is required",
      });
    }

    sequelize = await dbname(req, compCode);
    const [result] = await sequelize.query(`
      SELECT 
        CAST(MISC_NAME AS varchar) AS label,
        Misc_code AS value
      FROM misc_mst
      WHERE Misc_Type = 686
        AND export_type < 3
    `);
    res.status(200).json({
      message: "Data fetched successfully",
      data: result,
    });

  } catch (error) {
    console.error("Error fetching data:", error.message);
    res.status(500).json({
      error: "Failed to fetch data",
    });
  } finally {
    if (sequelize) {
      await sequelize.close();
    }
  }
};

exports.sendCertificationTest = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const t = await sequelize.transaction();

  const { Module_Key, Module_Name, Submodule_Name, Sent_By, Date_Time, Questions, EmpCodes } = req.body;
  console.log(req.body, "req.body")
  if (!Module_Key || !Array.isArray(Questions) || !Questions.length || !Array.isArray(EmpCodes) || !EmpCodes.length) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Module_Key, Questions and EmpCodes are required" });
  }

  try {
    // ✅ Company name fetch karo
    const [companyResult] = await sequelize.query(
      `SELECT TOP 1 comp_name FROM comp_mst WITH (NOLOCK)`,
      { transaction: t }
    );
    const Company_Name = companyResult?.[0]?.comp_name || "Company";

    const placeholders = EmpCodes.map((_, i) => `:emp${i}`).join(',');
    const replacements = {};
    EmpCodes.forEach((c, i) => { replacements[`emp${i}`] = String(c).trim(); });

    const [employees] = await sequelize.query(
      `SELECT EMPCODE, MOBILE_NO,
        ltrim(rtrim(concat(isnull(TITLE,''), case when isnull(TITLE,'')='' then '' else ' ' end,
          isnull(EMPFIRSTNAME,''), case when isnull(EMPLASTNAME,'')='' then '' else ' ' end, isnull(EMPLASTNAME,'')))) as EmpName
       FROM EMPLOYEEMASTER
       WHERE EMPCODE IN (${placeholders})
         AND ISNULL(Export_Type,0) < 3 AND LASTWOR_DATE IS NULL`,
      { replacements, transaction: t }
    );

    const totalMarks = Questions.reduce((s, q) => s + (Number(q.marks) || 0), 0);
    const sentTokens = [];

    for (const emp of employees || []) {
      const token = uuidv4();
      sentTokens.push({ empcode: emp.EMPCODE, token });

      await sequelize.query(
        `INSERT INTO Certification_Test_Submission
          (Module_Key, Module_Name, Assignment_Token, EmpCode, EmpName, Questions, Total_Marks, Is_Submitted, Sent_By, Sent_At, Export_Type)
         VALUES
          (:Module_Key, :Module_Name, :Token, :EmpCode, :EmpName, :Questions, :Total_Marks, 0, :Sent_By, GETDATE(), 1)`,
        {
          replacements: {
            Module_Key,
            Module_Name: Module_Name || null,
            Token: token,
            EmpCode: emp.EMPCODE,
            EmpName: emp.EmpName,
            Questions: JSON.stringify(Questions),
            Total_Marks: totalMarks,
            Sent_By: Sent_By || null,
          },
          transaction: t,
        }
      );
    }

    await t.commit();
    console.log(SendWhatsAppMessgae, "SendWhatsAppMessgae")
    // WhatsApp — commit ke baad, best-effort 
    const BACKEND_URL = process.env.BASE_URL
    console.log(BACKEND_URL, "BACKEND_URL")
    const { Comp_Code } = req.body;
    for (const emp of employees || []) {
      const found = sentTokens.find(x => x.empcode === emp.EMPCODE);
      if (!found || !emp.MOBILE_NO) continue;
      const link = `${BACKEND_URL}/Pms/renderCertificationTestPage?token=${found.token}&compcode=${encodeURIComponent(req.headers.compcode || Comp_Code || "")}`;
      try {
        await SendWhatsAppMessgae(
          req.headers.compcode,
          emp.MOBILE_NO,
          "module_register_exam",
          [
            { type: "text", text: emp.EmpName || "Employee" },       // {{1}}
            { type: "text", text: Company_Name },                    // {{2}}
            { type: "text", text: Module_Name || "Module" },          // {{3}}
            { type: "text", text: Submodule_Name || "Submodule" },    // {{4}}
            { type: "text", text: Module_Name || "Module" },          // {{3}}
            { type: "text", text: Submodule_Name || "Submodule" },    // {{4}}
            { type: "text", text: link },                             // {{5}}
            { type: "text", text: Date_Time || "Date & Time" },       // {{6}}
            { type: "text", text: Module_Name || "Module" },
          ]
        );
        console.log(SendWhatsAppMessgae, "SendWhatsAppMessgae")
      } catch (waErr) {
        console.log("WhatsApp send error:", waErr.message);
      }
    }
    console.log(SendWhatsAppMessgae, "SendWhatsAppMessgae")
    return res.status(200).send({ Status: true, Message: `Test sent to ${employees?.length || 0} employee(s)` });
  } catch (e) {
    if (t) await t.rollback();
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

// ---------- Employee link opens -> fetch test (NO correct_answer sent) ----------
exports.getCertificationTestByToken = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Token } = req.body;

  if (!Token) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Token is required" });
  }

  try {
    const [rows] = await sequelize.query(
      `SELECT CTSID, Module_Name, EmpName, Questions, Total_Marks, Total_Obtained, Status, Is_Submitted
       FROM Certification_Test_Submission
       WHERE Assignment_Token = :Token AND ISNULL(Export_Type,1) = 1`,
      { replacements: { Token } }
    );

    const row = rows?.[0];
    if (!row) {
      return res.status(404).send({ Status: false, Message: "Invalid or expired link" });
    }

    let questions = [];
    try { questions = JSON.parse(row.Questions || "[]"); } catch { questions = []; }

    // ✅ correct_answer aur option.correct kabhi frontend ko mat bhejo
    const safeQuestions = questions.map((q) => ({
      id: q.id,
      type: q.type,
      question: q.question,
      options: (q.options || []).map((o) => ({ label: o.label, text: o.text })),
      marks: q.marks,
    }));

    return res.status(200).send({
      Status: true,
      data: {
        ModuleName: row.Module_Name,
        EmpName: row.EmpName,
        Questions: safeQuestions,
        TotalMarks: row.Total_Marks,
        IsSubmitted: !!row.Is_Submitted,
        TotalObtained: row.Is_Submitted ? row.Total_Obtained : null,
        Status: row.Is_Submitted ? row.Status : null,
      },
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};


// ============================================================
// ✅ HELPER FUNCTIONS for Subjective Grading
// ============================================================

// Normalize: lowercase, trim, remove extra spaces, remove punctuation
function normalizeSubjectiveText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")      // punctuation hatao
    .replace(/\s+/g, " ")           // multiple spaces → single
    .trim();
}

// Levenshtein distance — typo tolerance
function levenshteinDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,       // delete
        dp[i][j - 1] + 1,       // insert
        dp[i - 1][j - 1] + cost // substitute
      );
    }
  }
  return dp[m][n];
}

// Similarity score 0-1
function subjectiveSimilarity(a, b) {
  const A = normalizeSubjectiveText(a);
  const B = normalizeSubjectiveText(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  const dist = levenshteinDistance(A, B);
  const maxLen = Math.max(A.length, B.length);
  return 1 - dist / maxLen;
}

// Keyword match — important words ka overlap
function keywordMatchScore(given, correct) {
  const stopwords = new Set([
    "the", "a", "an", "is", "are", "was", "were", "of", "to", "in", "on", "at",
    "for", "and", "or", "but", "with", "by", "from", "this", "that", "it", "as"
  ]);

  const extractWords = (s) =>
    normalizeSubjectiveText(s)
      .split(" ")
      .filter((w) => w.length > 2 && !stopwords.has(w));

  const correctWords = new Set(extractWords(correct));
  if (correctWords.size === 0) return 0;

  const givenWords = new Set(extractWords(given));
  let matched = 0;
  for (const w of correctWords) {
    if (givenWords.has(w)) matched++;
  }
  return matched / correctWords.size;
}

// ✅ Main grader for subjective answers
function gradeSubjective(givenAnswer, correctAnswerRaw) {
  const SUBJECTIVE_SIMILARITY_THRESHOLD = 0.80;  // 80% similarity
  const SUBJECTIVE_KEYWORD_THRESHOLD = 0.75;     // 75% keyword match

  // Multiple correct answers "|" se separate
  const variants = String(correctAnswerRaw || "")
    .split("|")
    .map((v) => v.trim())
    .filter(Boolean);

  if (variants.length === 0) return { isCorrect: false, similarity: 0, keyword: 0 };

  let bestSimilarity = 0;
  let bestKeyword = 0;

  for (const variant of variants) {
    const sim = subjectiveSimilarity(givenAnswer, variant);
    const kw = keywordMatchScore(givenAnswer, variant);
    if (sim > bestSimilarity) bestSimilarity = sim;
    if (kw > bestKeyword) bestKeyword = kw;
  }

  const isCorrect =
    bestSimilarity >= SUBJECTIVE_SIMILARITY_THRESHOLD ||
    bestKeyword >= SUBJECTIVE_KEYWORD_THRESHOLD;

  return {
    isCorrect,
    similarity: Math.round(bestSimilarity * 100) / 100,
    keyword: Math.round(bestKeyword * 100) / 100,
  };
}


// ---------- Results table (list) ----------
exports.getCertificationResults = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Module_Key } = req.body;

  if (!Module_Key) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "Module_Key is required" });
  }

  try {
    const [rows] = await sequelize.query(
      `SELECT CTSID, EmpCode, EmpName, Total_Marks, Total_Obtained, Status, Is_Submitted, Sent_At, Submitted_At
       FROM Certification_Test_Submission
       WHERE Module_Key = :Module_Key AND ISNULL(Export_Type,1) = 1
       ORDER BY Sent_At DESC`,
      { replacements: { Module_Key } }
    );

    return res.status(200).send({ Status: true, data: rows || [] });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

// ---------- Row click -> question-wise detail popup ----------
exports.getCertificationResultDetail = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { CTSID } = req.body;

  if (!CTSID) {
    await sequelize?.close();
    return res.status(400).send({ Status: false, Message: "CTSID is required" });
  }

  try {
    const [rows] = await sequelize.query(
      `SELECT CTSID, EmpName, Module_Name, Total_Marks, Total_Obtained, Status, Answers
       FROM Certification_Test_Submission
       WHERE CTSID = :CTSID`,
      { replacements: { CTSID } }
    );

    const row = rows?.[0];
    if (!row) return res.status(404).send({ Status: false, Message: "Not found" });

    let answers = [];
    try { answers = JSON.parse(row.Answers || "[]"); } catch { answers = []; }

    return res.status(200).send({
      Status: true,
      data: {
        EmpName: row.EmpName,
        Module_Name: row.Module_Name,
        Total_Marks: row.Total_Marks,
        Total_Obtained: row.Total_Obtained,
        Status: row.Status,
        Questions: answers,
      },
    });
  } catch (e) {
    console.log(e);
    return res.status(500).send({ Status: false, Message: "Internal Server Error" });
  } finally {
    await sequelize?.close();
  }
};

// ---------- Employee link opens -> render HTML page with test ----------
exports.renderCertificationTestPage = async function (req, res) {
  const compcode = req.query.compcode || req.headers.compcode || req.headers.Comp_Code;
  if (!compcode) {
    return res.status(400).send(buildSimplePage("Invalid Link", "Company code is missing. Please use the original link."));
  }

  const { token } = req.query;
  if (!token) {
    await sequelize?.close();
    return res.status(400).send(buildSimplePage("Invalid Link", "Token is required."));
  }
  const sequelize = await dbname(req, compcode);

  try {
    const [rows] = await sequelize.query(
      `SELECT CTSID, Module_Name, EmpName, Questions, Total_Marks, Total_Obtained, Status, Is_Submitted
       FROM Certification_Test_Submission
       WHERE Assignment_Token = :Token AND ISNULL(Export_Type,1) = 1`,
      { replacements: { Token: token } }
    );

    const row = rows?.[0];
    if (!row) {
      await sequelize?.close();
      return res.status(404).send(buildSimplePage("Invalid Link", "This link is invalid or has expired."));
    }

    // Agar already submit kar chuka hai to result page dikhao
    // if (row.Is_Submitted) {
    //   await sequelize?.close();
    //   return res.redirect(
    //     `/Pms/renderCertificationResultPage?token=${token}&compcode=${encodeURIComponent(compcode)}`
    //   );
    // }
    if (row.Is_Submitted) {
      await sequelize?.close();
      const BACKEND_URL = process.env.BASE_URL;
      return res.redirect(
        `${BACKEND_URL}/Pms/renderCertificationResultPage?token=${token}&compcode=${encodeURIComponent(compcode)}`
      );
    }

    let questions = [];
    try { questions = JSON.parse(row.Questions || "[]"); } catch { questions = []; }

    // ✅ correct_answer aur option.correct kabhi bhi HTML me mat bhejo
    const safeQuestions = questions.map((q) => ({
      id: q.id,
      type: q.type,
      question: q.question,
      options: (q.options || []).map((o) => ({ label: o.label, text: o.text })),
      marks: q.marks,
    }));

    const html = buildTestHtml({
      moduleName: row.Module_Name,
      empName: row.EmpName,
      totalMarks: row.Total_Marks,
      questions: safeQuestions,
      token,
      compcode,
    });

    await sequelize?.close();
    return res.status(200).send(html);
  } catch (e) {
    console.log(e);
    await sequelize?.close();
    return res.status(500).send(buildSimplePage("Error", "Something went wrong while loading the test."));
  }
};

// ---------- Employee form submit -> grade + save + redirect result ----------
exports.submitCertificationTestFromPage = async function (req, res) {
  // ✅ form body se lo (hidden input me bheja tha)
  const compcode = req.body.compcode || req.headers.compcode || req.headers.Comp_Code;
  if (!compcode) {
    return res.status(400).send(buildSimplePage("Invalid Request", "Company code is missing."));
  }

  const { Token } = req.body;
  // Form me answers `answers[<questionId>]` name se aayenge, jo express.urlencoded parse karega
  const rawAnswers = req.body.answers || {};

  if (!Token) {
    // await sequelize?.close();
    return res.status(400).send(buildSimplePage("Invalid Request", "Token is required."));
  }
  const sequelize = await dbname(req, compcode);

  try {
    const [rows] = await sequelize.query(
      `SELECT CTSID, Module_Name, EmpCode, EmpName, Questions, Is_Submitted
       FROM Certification_Test_Submission
       WHERE Assignment_Token = :Token AND ISNULL(Export_Type,1) = 1`,
      { replacements: { Token } }
    );

    const row = rows?.[0];
    if (!row) {
      await sequelize?.close();
      return res.status(404).send(buildSimplePage("Invalid Link", "This link is invalid or has expired."));
    }
    // if (row.Is_Submitted) {
    //   await sequelize?.close();
    //   return res.redirect(`/Pms/renderCertificationResultPage?token=${Token}&compcode=${encodeURIComponent(compcode)}`);
    // }
    if (row.Is_Submitted) {
      await sequelize?.close();
      const BACKEND_URL = process.env.BASE_URL;
      return res.redirect(
        `${BACKEND_URL}/Pms/renderCertificationResultPage?token=${Token}&compcode=${encodeURIComponent(compcode)}`
      );
    }

    let questions = [];
    try { questions = JSON.parse(row.Questions || "[]"); } catch { questions = []; }

    let totalMarks = 0;
    let totalObtained = 0;
    const gradedQuestions = [];

    for (const q of questions) {
      const marks = Number(q.marks) || 0;
      totalMarks += marks;
      const givenAnswer = rawAnswers[String(q.id)];

      let isCorrect = false;
      if (q.type === "MCQ") {
        const norm = (s) => String(s || "").split(",").map(x => x.trim().toUpperCase()).filter(Boolean).sort().join(",");
        const correctNorm = norm(q.correct_answer);
        isCorrect = !!correctNorm && correctNorm === norm(givenAnswer);
      } else {
        // const norm = (s) => String(s || "").trim().toLowerCase();
        // const correctNorm = norm(q.correct_answer);
        // isCorrect = !!correctNorm && correctNorm === norm(givenAnswer);
        // ✅ NEW: Hybrid subjective grading
        const gradeResult = gradeSubjective(givenAnswer, q.correct_answer);
        isCorrect = gradeResult.isCorrect;

        // Optional debug (dev only)
        if (process.env.NODE_ENV !== "production") {
          console.log("📝 Subjective grade:", {
            given: givenAnswer,
            correct: q.correct_answer,
            similarity: gradeResult.similarity,
            keyword: gradeResult.keyword,
            isCorrect,
          });
        }
      }

      const obtained = isCorrect ? marks : 0;
      totalObtained += obtained;

      gradedQuestions.push({
        id: q.id,
        type: q.type,
        question: q.question,
        options: q.options || [],
        correct_answer: q.correct_answer,
        given_answer: givenAnswer || "",
        marks,
        obtained,
        is_correct: isCorrect,
      });
    }

    const status = totalMarks > 0 && totalObtained >= totalMarks * 0.5 ? "PASS" : "FAIL";

    await sequelize.query(
      `UPDATE Certification_Test_Submission SET
        Answers = :Answers, Total_Marks = :Total_Marks, Total_Obtained = :Total_Obtained,
        Status = :Status, Is_Submitted = 1, Submitted_At = GETDATE()
       WHERE CTSID = :CTSID`,
      {
        replacements: {
          Answers: JSON.stringify(gradedQuestions),
          Total_Marks: totalMarks,
          Total_Obtained: totalObtained,
          Status: status,
          CTSID: row.CTSID,
        },
      }
    );

    // WhatsApp result message
    try {
      const [empInfo] = await sequelize.query(
        `SELECT MOBILE_NO FROM EMPLOYEEMASTER WHERE EMPCODE = :EmpCode AND ISNULL(Export_Type,0) < 3 AND LASTWOR_DATE IS NULL`,
        { replacements: { EmpCode: row.EmpCode } }
      );
      const mobile = empInfo?.[0]?.MOBILE_NO;
      if (mobile) {
        const BACKEND = process.env.BASE_URL
        console.log("BACKEND", BACKEND)
        const resultLink = `${BACKEND}/Pms/renderCertificationResultPage?token=${Token}&compcode=${encodeURIComponent(compcode)}`;
        await SendWhatsAppMessgae(
          req.headers.compcode || compcode,
          mobile,
          "module_register_exam_result",
          [
            { type: "text", text: row.EmpName || "Employee" },
            { type: "text", text: row.Module_Name || "Module" },
            { type: "text", text: String(totalMarks) },
            { type: "text", text: String(totalObtained) },
            { type: "text", text: status },
            { type: "text", text: resultLink },
            { type: "text", text: resultLink },
          ]
        );
      }
    } catch (waErr) {
      console.log("WhatsApp result error:", waErr.message);
    }

    await sequelize?.close();
    // Submit hone ke baad seedha result page pe redirect
    // return res.redirect(`/Pms/renderCertificationResultPage?token=${Token}&compcode=${encodeURIComponent(compcode)}`);
    const BACKEND_URL = process.env.BASE_URL;
    return res.redirect(
      `${BACKEND_URL}/Pms/renderCertificationResultPage?token=${Token}&compcode=${encodeURIComponent(compcode)}`
    );
  } catch (e) {
    console.log(e);
    await sequelize?.close();
    return res.status(500).send(buildSimplePage("Error", "Something went wrong while submitting the test."));
  }
};

// ---------- Read-only result page ----------
exports.renderCertificationResultPage = async function (req, res) {
  const compcode = req.query.compcode || req.headers.compcode || req.headers.Comp_Code;
  if (!compcode) {
    return res.status(400).send(buildSimplePage("Invalid Link", "Company code is missing."));
  }

  const { token } = req.query;
  if (!token) {
    await sequelize?.close();
    return res.status(400).send(buildSimplePage("Invalid Link", "Token is required."));
  }
  const sequelize = await dbname(req, compcode);
  try {
    const [rows] = await sequelize.query(
      `SELECT CTSID, Module_Name, EmpName, Total_Marks, Total_Obtained, Status, Answers, Is_Submitted
       FROM Certification_Test_Submission
       WHERE Assignment_Token = :Token AND ISNULL(Export_Type,1) = 1`,
      { replacements: { Token: token } }
    );

    const row = rows?.[0];
    if (!row) {
      await sequelize?.close();
      return res.status(404).send(buildSimplePage("Invalid Link", "This link is invalid or expired."));
    }

    // if (!row.Is_Submitted) {
    //   await sequelize?.close();
    //   return res.redirect(`/Pms/renderCertificationResultPage?token=${token}&compcode=${encodeURIComponent(compcode)}`);
    // }
    if (!row.Is_Submitted) {
      await sequelize?.close();
      const BACKEND_URL = process.env.BASE_URL;
      // ✅ Test page pe bhejo (result page pe nahi)
      return res.redirect(
        `${BACKEND_URL}/Pms/renderCertificationTestPage?token=${token}&compcode=${encodeURIComponent(compcode)}`
      );
    }

    let answers = [];
    try { answers = JSON.parse(row.Answers || "[]"); } catch { answers = []; }

    const html = buildResultHtml({
      empName: row.EmpName,
      moduleName: row.Module_Name,
      totalMarks: row.Total_Marks,
      totalObtained: row.Total_Obtained,
      status: row.Status,
      questions: answers,
    });

    await sequelize?.close();
    return res.status(200).send(html);
  } catch (e) {
    console.log(e);
    await sequelize?.close();
    return res.status(500).send(buildSimplePage("Error", "Something went wrong while loading the result."));
  }
};

// ==============================================================
// HTML Template Builders — server-side rendered pages
// ==============================================================

function buildSimplePage(title, message) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#F1F5F9; margin:0; padding:40px 16px; display:flex; justify-content:center; align-items:center; min-height:100vh; }
  .card { background:#fff; border-radius:16px; padding:32px; max-width:500px; width:100%; box-shadow:0 4px 20px rgba(0,0,0,0.08); text-align:center; }
  h1 { font-size:22px; color:#1E293B; margin:0 0 12px; }
  p { color:#64748B; font-size:15px; line-height:1.5; margin:0; }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function buildTestHtml({ moduleName, empName, totalMarks, questions, token, compcode }) {
  const BACKEND_URL = process.env.BASE_URL;  // ✅ ADD
  const submitUrl = `${BACKEND_URL}/Pms/submitCertificationTestFromPage`;
  const questionsHtml = questions.map((q, idx) => {
    const marksBadge = `<span class="badge">Marks: ${q.marks}</span>`;
    let inputHtml = "";

    if (q.type === "MCQ") {
      inputHtml = `<div class="options">` +
        q.options.map((o) => `
          <label class="option">
            <input type="radio" name="answers[${q.id}]" value="${escapeHtml(o.label)}" required />
            <span>${escapeHtml(o.label)}. ${escapeHtml(o.text)}</span>
          </label>
        `).join("") +
        `</div>`;
    } else {
      inputHtml = `<textarea name="answers[${q.id}]" rows="4" placeholder="Your answer" required></textarea>`;
    }

    return `
      <div class="question">
        <div class="q-head">
          <p class="q-text">${idx + 1}. ${escapeHtml(q.question)}</p>
          ${marksBadge}
        </div>
        ${inputHtml}
      </div>
    `;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Certification Test — ${escapeHtml(moduleName)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#F1F5F9; margin:0; padding:20px 12px 40px; }
  .container { max-width:720px; margin:0 auto; }
  .header { background:#fff; border-radius:16px; padding:20px; margin-bottom:16px; box-shadow:0 2px 10px rgba(0,0,0,0.05); }
  .header h1 { font-size:20px; color:#1E293B; margin:0 0 6px; }
  .header p { color:#64748B; font-size:14px; margin:0; }
  .meta { margin-top:10px; font-size:13px; color:#475569; }
  .meta b { color:#1E293B; }
  .question { background:#fff; border-radius:16px; padding:18px; margin-bottom:14px; box-shadow:0 2px 10px rgba(0,0,0,0.05); }
  .q-head { display:flex; justify-content:space-between; align-items:flex-start; gap:10px; margin-bottom:12px; }
  .q-text { font-size:15px; font-weight:600; color:#1E293B; margin:0; line-height:1.4; }
  .badge { background:#F1F5F9; color:#475569; font-size:12px; padding:3px 10px; border-radius:999px; white-space:nowrap; font-weight:500; }
  .options { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
  .option { display:flex; align-items:center; gap:8px; padding:10px 12px; border:1px solid #E2E8F0; border-radius:10px; cursor:pointer; font-size:14px; color:#334155; }
  .option:hover { border-color:#3B82F6; background:#EFF6FF; }
  .option input { accent-color:#3B82F6; }
  textarea { width:100%; border:1px solid #E2E8F0; border-radius:10px; padding:10px 12px; font-size:14px; font-family:inherit; resize:vertical; color:#334155; }
  textarea:focus { outline:none; border-color:#3B82F6; }
  .submit-btn { display:block; width:100%; padding:14px; background:#3B82F6; color:#fff; border:none; border-radius:12px; font-size:16px; font-weight:600; cursor:pointer; margin-top:20px; }
  .submit-btn:hover { background:#2563EB; }
  .submit-btn:disabled { background:#94A3B8; cursor:not-allowed; }
  @media (max-width:600px) { .options { grid-template-columns:1fr; } }
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <h1>${escapeHtml(moduleName)} — Certification Test</h1>
    <p>Hi ${escapeHtml(empName)}, please attempt the test below.</p>
    <div class="meta">Total Marks: <b>${totalMarks}</b> · Questions: <b>${questions.length}</b></div>
  </div>

  <form method="POST" action="${submitUrl}" id="testForm">
    <input type="hidden" name="Token" value="${escapeHtml(token)}" />
    <input type="hidden" name="compcode" value="${escapeHtml(compcode)}" />
    ${questionsHtml}
    <button type="submit" class="submit-btn" id="submitBtn">Submit Test</button>
  </form>
</div>

<script>
  document.getElementById('testForm').addEventListener('submit', function () {
    var btn = document.getElementById('submitBtn');
    btn.disabled = true;
    btn.innerText = 'Submitting...';
  });
</script>
</body>
</html>`;
}

function buildResultHtml({ empName, moduleName, totalMarks, totalObtained, status, questions }) {
  const isPass = status === "PASS";
  const questionsHtml = questions.map((q, idx) => {
    const cls = q.is_correct ? "correct" : "wrong";
    const mark = q.is_correct ? "✅ Correct" : "❌ Wrong";
    return `
      <div class="q-result ${cls}">
        <p class="q-text">${idx + 1}. ${escapeHtml(q.question)}</p>
        <p class="small">Given answer: <b>${escapeHtml(q.given_answer || "-")}</b></p>
        <p class="small">Correct answer: <b>${escapeHtml(q.correct_answer || "-")}</b></p>
        <p class="small">${mark} · ${q.obtained}/${q.marks} marks</p>
      </div>
    `;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Certification Result</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#F1F5F9; margin:0; padding:20px 12px 40px; }
  .container { max-width:720px; margin:0 auto; }
  .header { background:#fff; border-radius:16px; padding:24px; margin-bottom:16px; box-shadow:0 2px 10px rgba(0,0,0,0.05); text-align:center; }
  .header h1 { font-size:20px; color:#1E293B; margin:0 0 6px; }
  .header p { color:#64748B; font-size:14px; margin:0 0 12px; }
  .score { display:flex; justify-content:center; gap:24px; margin:16px 0; }
  .score div { font-size:14px; color:#64748B; }
  .score b { display:block; font-size:22px; color:#1E293B; margin-top:4px; }
  .status-badge { display:inline-block; padding:6px 18px; border-radius:999px; font-size:14px; font-weight:600; margin-top:8px; }
  .pass { background:#DCFCE7; color:#15803D; }
  .fail { background:#FEE2E2; color:#DC2626; }
  .q-result { background:#fff; border-radius:14px; padding:16px; margin-bottom:12px; box-shadow:0 2px 10px rgba(0,0,0,0.05); border-left:4px solid #E2E8F0; }
  .q-result.correct { border-left-color:#86EFAC; background:#F0FDF4; }
  .q-result.wrong { border-left-color:#FECACA; background:#FEF2F2; }
  .q-text { font-size:14px; font-weight:600; color:#1E293B; margin:0 0 8px; line-height:1.4; }
  .small { font-size:13px; color:#64748B; margin:3px 0; }
  .small b { color:#334155; }
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <h1>Test Result</h1>
    <p>${escapeHtml(empName)} — ${escapeHtml(moduleName)}</p>
    <div class="score">
      <div>Total Marks <b>${totalMarks}</b></div>
      <div>Obtained <b>${totalObtained}</b></div>
    </div>
    <span class="status-badge ${isPass ? "pass" : "fail"}">${isPass ? "● PASS" : "○ FAIL"}</span>
  </div>

  <div>${questionsHtml}</div>
</div>
</body>
</html>`;
}


exports.importSupportTeamTrainingExcel = async function (req, res) {
  try {
    const XLSX = require("xlsx");
    const file = req.files?.[0];

    if (!file) {
      return res.status(400).send({ Status: false, Message: "No file uploaded" });
    }

    const wb = XLSX.read(file.buffer, { type: "buffer", cellDates: false });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });

    if (!rows.length) {
      return res.status(400).send({ Status: false, Message: "Excel file is empty." });
    }

    const toDDMMYYYY = (val) => {
      if (val === null || val === undefined || val === "") return "";
      if (typeof val === "number" && Number.isFinite(val)) {
        const ms = Math.round((val - 25569) * 86400 * 1000);
        const d = new Date(ms);
        if (isNaN(d.getTime())) return "";
        const dd = String(d.getUTCDate()).padStart(2, "0");
        const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
        const yyyy = d.getUTCFullYear();
        return `${dd}-${mm}-${yyyy}`;
      }
      let s = String(val).trim().replace(/\//g, "-");
      const parts = s.split("-").map((p) => p.trim());
      if (parts.length === 3) {
        let [a, b, c] = parts;
        if (a.length === 4) return `${c.padStart(2, "0")}-${b.padStart(2, "0")}-${a}`;
        if (c.length === 2) c = "20" + c;
        const n1 = parseInt(a, 10);
        const n2 = parseInt(b, 10);
        if (!Number.isFinite(n1) || !Number.isFinite(n2)) return "";
        if (n1 > 12) return `${String(n1).padStart(2, "0")}-${String(n2).padStart(2, "0")}-${c}`;
        if (n2 > 12) return `${String(n2).padStart(2, "0")}-${String(n1).padStart(2, "0")}-${c}`;
        return `${String(n1).padStart(2, "0")}-${String(n2).padStart(2, "0")}-${c}`;
      }
      return "";
    };

    const records = [];
    const validationErrors = [];

    rows.forEach((r, index) => {
      const excelRow = index + 2;

      const rawEmp = r["Employee Name"] ?? r.employee_name ?? r.Employee ?? r.employee ?? "";
      const rawModule = r["Module Name"] ?? r.module_name ?? r.Module ?? r.module ?? "";
      const rawCount = r["Training Count"] ?? r.training_count ?? r.Count ?? r.count ?? "";
      const rawDate = r.Date ?? r.date ?? r.DATE ?? "";

      const employee_name = String(rawEmp).trim();
      const module_name = String(rawModule).trim();
      const training_count = Number(rawCount);
      const date = toDDMMYYYY(rawDate);

      if (!employee_name) validationErrors.push(`Row ${excelRow}: Employee Name is mandatory.`);
      if (!rawCount || !Number.isFinite(training_count) || training_count <= 0) {
        validationErrors.push(`Row ${excelRow}: Training Count is mandatory and must be valid.`);
      }
      if (!rawDate || !date) validationErrors.push(`Row ${excelRow}: Date is mandatory and must be valid.`);

      if (employee_name && Number.isFinite(training_count) && training_count > 0 && date) {
        records.push({ employee_name, module_name, training_count, date });
      }
    });

    if (validationErrors.length > 0) {
      return res.status(400).send({ Status: false, Message: "Excel validation failed.", Errors: validationErrors });
    }
    if (!records.length) {
      return res.status(400).send({ Status: false, Message: "No valid records found in Excel." });
    }

    return res.status(200).send({ Status: true, Message: "Excel imported successfully.", Result: records });
  } catch (error) {
    console.error("Error in importSupportTeamTrainingExcel:", error);
    return res.status(500).send({ Status: false, Message: "Error importing excel" });
  }
};
exports.saveWorkDoc = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Doc_Name, Doc_Type, Doc_Date, Content, Emp_Name, Emp_Code } = req.body;

  // ✅ Manager kisi employee ke naam se save kare to Emp_Code body se, warna login user se
  const targetEmp = Emp_Code || req.headers.empcode || null;
  console.log(targetEmp,"targetEmp")

  try {
    if (!Doc_Name || !Doc_Type || !Doc_Date) {
      return res.status(200).send({ Status: false, Message: "Name, type and date are required", Result: null });
    }
    if (!targetEmp) {
      return res.status(200).send({ Status: false, Message: "Emp_Code is required", Result: null });
    }

    const replacements = {
      Emp_Code: targetEmp,
      Emp_Name: Emp_Name || null,
      Doc_Type,
      Doc_Name,
      Doc_Date,
      Content: Content || null,
    };

    const [exists] = await sequelize.query(
      `SELECT UPD FROM Work_Doc_Entry
       WHERE Emp_Code = :Emp_Code AND Doc_Type = :Doc_Type AND Doc_Name = :Doc_Name AND Doc_Date = :Doc_Date`,
      { replacements, type: sequelize.QueryTypes.SELECT }
    );

    if (exists) {
      await sequelize.query(
        `UPDATE Work_Doc_Entry
            SET Content = :Content, Emp_Name = :Emp_Name, Updated_At = GETDATE()
          WHERE UPD = :UPD`,
        { replacements: { ...replacements, UPD: exists.UPD } }
      );
    } else {
      await sequelize.query(
        `INSERT INTO Work_Doc_Entry (Emp_Code, Emp_Name, Doc_Type, Doc_Name, Doc_Date, Content)
         VALUES (:Emp_Code, :Emp_Name, :Doc_Type, :Doc_Name, :Doc_Date, :Content)`,
        { replacements }
      );
    }

    res.status(200).send({ Status: true, Message: "Saved", Result: null });
  } catch (error) {
    console.error("Error in saveWorkDoc:", error);
    res.status(500).send({ Status: false, Message: "Error occurred while saving", Result: null });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.getWorkDocs = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Doc_Name, Doc_Type, Date_From, Date_To } = req.body;
  try {
    const rows = await sequelize.query(
      `SELECT UPD, Doc_Type, Doc_Name, Doc_Date, Updated_At
       FROM Work_Doc_Entry
       WHERE Emp_Code = :Emp_Code
         AND (:Doc_Name IS NULL OR Doc_Name LIKE '%' + :Doc_Name + '%')
         AND (:Doc_Type IS NULL OR Doc_Type = :Doc_Type)
         AND (:Date_From IS NULL OR Doc_Date >= :Date_From)
         AND (:Date_To IS NULL OR Doc_Date <= :Date_To)
       ORDER BY Updated_At DESC`,
      {
        replacements: {
          Emp_Code: req.headers.empcode || null,
          Doc_Name: Doc_Name || null,
          Doc_Type: Doc_Type || null,
          Date_From: Date_From || null,
          Date_To: Date_To || null,
        },
        type: sequelize.QueryTypes.SELECT,
      }
    );
    res.status(200).send({ Status: true, Result: rows });
  } catch (error) {
    console.error("Error in getWorkDocs:", error);
    res.status(500).send({ Status: false, Message: "Error occurred", Result: [] });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.getWorkDoc = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { Doc_Name, Doc_Type, Doc_Date, Emp_Code } = req.body;
  const targetEmp = Emp_Code || req.headers.empcode || null;

  try {
    const [row] = await sequelize.query(
      `SELECT UPD, Doc_Type, Doc_Name, Doc_Date, Content
       FROM Work_Doc_Entry
       WHERE Emp_Code = :Emp_Code AND Doc_Type = :Doc_Type AND Doc_Name = :Doc_Name AND Doc_Date = :Doc_Date`,
      {
        replacements: { Emp_Code: targetEmp, Doc_Type, Doc_Name, Doc_Date },
        type: sequelize.QueryTypes.SELECT,
      }
    );
    res.status(200).send({ Status: true, Result: row || null });
  } catch (error) {
    console.error("Error in getWorkDoc:", error);
    res.status(500).send({ Status: false, Message: "Error occurred", Result: null });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
// Manager Task Entry View ke Action popup ke liye
// Selected task ke employee ke Excel/Word documents (Work_Doc_Entry) laata hai
exports.getEmployeeWorkDocsForTask = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const loginEmpCode =
    req.headers.empcode || req.headers.EMPCODE || req.headers.name || null;

  console.log("getEmployeeWorkDocsForTask loginEmpCode:", loginEmpCode);

  if (!loginEmpCode) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "Login user Emp_Code is required",
      Result: [],
    });
  }

  try {
    const replacements = { Emp_Code: String(loginEmpCode).trim() };

    const rows = await sequelize.query(
      `SELECT UPD, Emp_Code, Emp_Name, Doc_Type, Doc_Name,
              CONVERT(varchar(10), Doc_Date, 23) AS Doc_Date,
              CONVERT(varchar(19), Updated_At, 126) AS Updated_At
         FROM Work_Doc_Entry
        WHERE LTRIM(RTRIM(Emp_Code)) = :Emp_Code
        ORDER BY Updated_At DESC`,
      { replacements, type: sequelize.QueryTypes.SELECT }
    );

    return res.status(200).send({ Status: true, Result: rows || [] });
  } catch (error) {
    console.error("Error in getEmployeeWorkDocsForTask:", error);
    return res.status(500).send({ Status: false, Message: "Error occurred", Result: [] });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

exports.updateManagerTaskEmployeeStatus = async function (req, res) {
  const sequelize = await dbname(req, req.headers.compcode);
  const { UPD, Employee_Task_Status } = req.body;

  if (!UPD || !Employee_Task_Status) {
    await sequelize?.close();
    return res.status(400).send({
      Status: false,
      Message: "UPD and Employee_Task_Status are required",
      Result: null,
    });
  }

  try {
    await sequelize.query(
      `UPDATE Manager_Task_Entry
          SET Employee_Task_Status = :status
        WHERE UPD = :UPD`,
      {
        replacements: { UPD, status: String(Employee_Task_Status) },
        type: sequelize.QueryTypes.UPDATE,
      }
    );
    res.status(200).send({ Status: true, Message: "Status updated", Result: null });
  } catch (error) {
    console.error("Error in updateManagerTaskEmployeeStatus:", error);
    res.status(500).send({ Status: false, Message: "Error occurred while updating status", Result: null });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

const BILLING_OTP_NUMBERS = [6266899053,9166252481];
const nodeCrypto = require("crypto");
exports.sendClientBillingOtp = async function (req, res) {
  const CompCode = req.headers.compcode || req.headers.Comp_Code;
  const sequelize = await dbname(req, CompCode);

  try {
    const otp = 1000 + (nodeCrypto.randomBytes(4).readUInt32BE(0) % 9000); // 4 digit (1000-9999)

    // array ke saare numbers ke liye same OTP save (5 min valid)
    const valuesSql = BILLING_OTP_NUMBERS
      .map((_, i) => `(CAST(:m${i} AS BIGINT))`)
      .join(", ");

    const replacements = { otp };
    BILLING_OTP_NUMBERS.forEach((n, i) => {
      replacements[`m${i}`] = n;
    });

    await sequelize.query(
      `MERGE [MOBILE_OTP] AS target
       USING (VALUES ${valuesSql}) AS source (Mobile_No)
       ON target.Mobile_No = source.Mobile_No
       WHEN MATCHED THEN
         UPDATE SET
           otp = :otp,
           Expory_Type = 1,
           CREATED_BY = 'admin',
           DateFrom = SYSDATETIME(),
           DateUpto = DATEADD(MINUTE, 5, SYSDATETIME())
       WHEN NOT MATCHED THEN
         INSERT (Mobile_No, otp, Expory_Type, CREATED_BY, DateFrom, DateUpto)
         VALUES (source.Mobile_No, :otp, 1, 'admin', SYSDATETIME(), DATEADD(MINUTE, 5, SYSDATETIME()));`,
      { replacements }
    );

    // saare numbers par WhatsApp
    const array = [{ type: "text", text: String(otp) }];
    const sent = await Promise.allSettled(
      BILLING_OTP_NUMBERS.map((m) =>
        SendWhatsAppMessgaeOtp(CompCode, String(m), "msg_code_11", array)
      )
    );

    sent.forEach((s, i) => {
      if (s.status === "rejected") {
        console.error(`Client Billing OTP send failed for ${BILLING_OTP_NUMBERS[i]}:`, s.reason);
      }
    });

    if (sent.every((s) => s.status === "rejected")) {
      return res.status(500).send({ Status: false, Message: "Failed to send OTP" });
    }

    return res.status(200).send({
      Status: true,
      Message: "OTP sent successfully",
      Numbers: BILLING_OTP_NUMBERS,
    });
  } catch (e) {
    console.error("Client Billing OTP Error:", e);
    return res.status(500).send({ Status: false, Message: "Failed to send OTP" });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
exports.verifyClientBillingOtp = async function (req, res) {
  const CompCode = req.headers.compcode || req.headers.Comp_Code;
  const rawOtp = String(req.body?.otp || "").trim();

  if (!/^\d{4}$/.test(rawOtp)) {
    return res.status(400).send({ Status: false, Message: "Please enter a valid 4 digit OTP" });
  }

  const sequelize = await dbname(req, CompCode);

  try {
    const rows = await sequelize.query(
      `SELECT TOP 1 Mobile_No FROM [MOBILE_OTP]
        WHERE Mobile_No IN (:numbers)
          AND otp = :otp
          AND Expory_Type = 1
          AND DateUpto > SYSDATETIME()`,
      {
        replacements: { numbers: BILLING_OTP_NUMBERS, otp: parseInt(rawOtp, 10) },
        type: sequelize.QueryTypes.SELECT,
      }
    );

    if (!rows.length) {
      return res.status(400).send({ Status: false, Message: "Invalid or expired OTP" });
    }

    // use hone ke baad OTP expire kar do (dubara use na ho)
    await sequelize.query(
      `UPDATE [MOBILE_OTP] SET DateUpto = SYSDATETIME()
        WHERE Mobile_No IN (:numbers) AND Expory_Type = 1`,
      { replacements: { numbers: BILLING_OTP_NUMBERS } }
    );

    return res.status(200).send({ Status: true, Message: "OTP verified successfully" });
  } catch (error) {
    console.error("Client Billing OTP Verify Error:", error);
    return res.status(500).send({ Status: false, Message: "Error verifying OTP" });
  } finally {
    if (sequelize) await sequelize.close();
  }
};

const BILLING_ALERT_EMAILS = [
  "Yuvraj@autovyn.com",
  "gopal@autovyn.com",
];
// WhatsApp numbers (10 digit, bina 91 ke)
const BILLING_ALERT_NUMBERS = ["9799318629", "9079782505"];
const BILLING_ALERT_WA_TEMPLATE = "billing_reminder";

const waParam = (value, maxLength) =>
  String(value ?? "")
    .replace(/\r/g, "")
    .replace(/[^\S\r\n]+/g, " ")
    .replace(/\n+/g, " ")  // newline ko space mein badlo
    .trim()
    .slice(0, maxLength);

const MOS = { monthly: 1, quarterly: 3, half: 6, yearly: 12 };

/* ================= helpers ================= */
const withDb = (handler) => async (req, res) => {
  const CompCode = req.headers.compcode || req.headers.Comp_Code;
  const sequelize = await dbname(req, CompCode);
  try {
    await handler(req, res, sequelize, CompCode);
  } catch (e) {
    console.error("Billing Monitor error:", e);
    if (!res.headersSent) res.status(500).send({ Status: false, Message: "Error occurred" });
  } finally {
    if (sequelize) await sequelize.close();
  }
};
const SEL = (sequelize) => ({ type: sequelize.QueryTypes.SELECT });
const who = (req) => req.headers.name || null;
const nz = (v) => (v === "" || v === undefined ? null : v);
const num = (v) => (v === "" || v === undefined || v === null || isNaN(Number(v)) ? null : Number(v));
const slug = (s) =>
  String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "model";

// DATE / DATETIME ko string me laane ke liye (timezone issue na ho)
const ENTRY_COLS = `
  BE_ID, Client_Code, Client_Name, Contact_Person, Mobile_No, Email, CC_Email, Billing_Address, GSTIN,
  Company_Type, Invoice_Type, BMM_ID, Module_Name, Kind, Pricing_Model, Unit_Label, Qty, Rate, Frequency,
  GST_Percent, SAC_HSN,
  CONVERT(varchar(10), Start_Date, 23) AS Start_Date,
  CONVERT(varchar(10), Last_Billing_Date, 23) AS Last_Billing_Date,
  CONVERT(varchar(10), Next_Billing_Date, 23) AS Next_Billing_Date,
  Status, Amount_Paid, Amount_Due,
  CONVERT(varchar(16), Payment_Date, 126) AS Payment_Date,
  Reference_No, Receipt_Image, Remarks, Create_by, Updated_By,
  CONVERT(varchar(19), Created_At, 126) AS Created_At`;

const addMonthsJs = (ymd, n) => {
  const [y, m, d] = String(ymd).slice(0, 10).split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d));
  x.setUTCMonth(x.getUTCMonth() + n);
  if (x.getUTCDate() !== d) x.setUTCDate(0);
  return x.toISOString().slice(0, 10);
};
const money = (n) => "Rs. " + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const dmy = (s) => (s ? String(s).slice(0, 10).split("-").reverse().join("-") : "-");

/* ---------- mail ---------- */

const sendBillingMail = async ({ to, cc, subject, html, text, attachments }) => {
  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: "AUTOVYN.MAILER@gmail.com",
      pass: "lamdgvthpjetawtr",
    },
  });
  return transporter.sendMail({
    from: "AUTOVYN.MAILER@gmail.com",
    to,
    cc: cc || undefined,
    subject,
    html,
    text,
    attachments: attachments || [],
  });
};

const puppeteer = require("puppeteer");

// Bill HTML -> PDF (frontend preview jaisa hi)
const htmlToPdfBuffer = async (billHtml) => {
  // fixed min-width hata do taki A4 ki width me fit ho
  const bill = String(billHtml).replace("min-width:760px;max-width:900px", "width:100%;box-sizing:border-box");
  const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.setContent(
      `<!doctype html><html><head><meta charset="utf-8">
       <style>body{margin:0;-webkit-print-color-adjust:exact;print-color-adjust:exact}</style>
       </head><body>${bill}</body></html>`,
      { waitUntil: "networkidle0" }
    );
    return await page.pdf({
      format: "A4",
      printBackground: true,
      margin: { top: "8mm", bottom: "8mm", left: "8mm", right: "8mm" },
    });
  } finally {
    await browser.close();
  }
};

const writeLog = (sequelize, o) =>
  sequelize.query(
    `INSERT INTO Billing_Send_Log (Client_Code, Client_Name, Channel, Mode, Next_Billing_Date, Doc_No, Sent_To, Result, Error_Text, Sent_By)
     VALUES (:Client_Code, :Client_Name, :Channel, :Mode, :Next_Billing_Date, :Doc_No, :Sent_To, :Result, :Error_Text, :Sent_By)`,
    {
      replacements: {
        Client_Code: o.Client_Code || null,
        Client_Name: o.Client_Name || null,
        Channel: o.Channel,
        Mode: o.Mode,
        Next_Billing_Date: o.Next_Billing_Date || null,
        Doc_No: o.Doc_No || null,
        Sent_To: o.Sent_To ? String(o.Sent_To).slice(0, 600) : null,
        Result: o.Result || "sent",
        Error_Text: o.Error_Text ? String(o.Error_Text).slice(0, 500) : null,
        Sent_By: o.Sent_By || null,
      },
    }
  );

/* ================= PRICING MODELS ================= */
exports.getBillingPricingModels = withDb(async (req, res, sequelize) => {
  const rows = await sequelize.query(
    `SELECT Model_Key, Model_Name, Unit_Label FROM Billing_Pricing_Model WHERE export_type = 0 ORDER BY PM_ID`,
    SEL(sequelize)
  );
  res.status(200).send({ Status: true, Result: rows });
});

exports.saveBillingPricingModel = withDb(async (req, res, sequelize) => {
  const name = String(req.body?.Model_Name || "").trim();
  const unit = String(req.body?.Unit_Label || "").trim() || "Unit";
  if (!name) return res.status(200).send({ Status: false, Message: "Pricing model name is required" });
  const key = slug(name);
  const [ex] = await sequelize.query(
    `SELECT TOP 1 Model_Key FROM Billing_Pricing_Model WHERE Model_Key = :key AND export_type = 0`,
    { replacements: { key }, ...SEL(sequelize) }
  );
  if (!ex) {
    await sequelize.query(
      `INSERT INTO Billing_Pricing_Model (Model_Key, Model_Name, Unit_Label, Create_by) VALUES (:key, :name, :unit, :by)`,
      { replacements: { key, name, unit, by: who(req) } }
    );
  }
  res.status(200).send({ Status: true, Model_Key: key });
});

/* ================= MODULE / API MASTER ================= */
exports.getBillingMasters = withDb(async (req, res, sequelize) => {
  const rows = await sequelize.query(
    `SELECT BMM_ID, Kind, Name, Pricing_Model, Unit_Label, Min_Qty, Rate, Frequency, GST_Percent, SAC_HSN,
            Description, Is_Live, Create_by
       FROM Billing_Module_Master WHERE export_type = 0 ORDER BY Kind, Name`,
    SEL(sequelize)
  );
  res.status(200).send({ Status: true, Result: rows });
});

exports.saveBillingMaster = withDb(async (req, res, sequelize) => {
  const f = req.body?.formData || {};
  const kind = f.Kind === "api" ? "api" : "module";
  const name = String(f.Name || "").trim();
  if (!name) return res.status(200).send({ Status: false, Message: `${kind === "api" ? "API" : "Module"} name is required` });
  if (num(f.Rate) === null) return res.status(200).send({ Status: false, Message: "Rate is required" });
  if (!f.Pricing_Model) return res.status(200).send({ Status: false, Message: "Pricing model is required" });

  const [dup] = await sequelize.query(
    `SELECT TOP 1 BMM_ID FROM Billing_Module_Master
      WHERE export_type = 0 AND Kind = :kind AND LOWER(Name) = LOWER(:name) AND BMM_ID <> :id`,
    { replacements: { kind, name, id: Number(f.BMM_ID) || 0 }, ...SEL(sequelize) }
  );
  if (dup) return res.status(200).send({ Status: false, Message: "A master with this name already exists." });

  const r = {
    kind, name,
    pm: f.Pricing_Model,
    unit: String(f.Unit_Label || "Unit").trim(),
    minQty: Number(f.Min_Qty) || 1,
    rate: Number(f.Rate),
    freq: MOS[f.Frequency] ? f.Frequency : "monthly",
    gst: Number(f.GST_Percent) || 0,
    sac: nz(String(f.SAC_HSN || "").trim()),
    desc: nz(String(f.Description || "").trim()),
    live: f.Is_Live === false || f.Is_Live === 0 || f.Is_Live === "0" ? 0 : 1,
    by: who(req),
  };

  if (f.BMM_ID) {
    await sequelize.query(
      `UPDATE Billing_Module_Master SET Name=:name, Pricing_Model=:pm, Unit_Label=:unit, Min_Qty=:minQty, Rate=:rate,
              Frequency=:freq, GST_Percent=:gst, SAC_HSN=:sac, Description=:desc, Is_Live=:live
        WHERE BMM_ID=:id`,
      { replacements: { ...r, id: Number(f.BMM_ID) } }
    );
  } else {
    await sequelize.query(
      `INSERT INTO Billing_Module_Master (Kind, Name, Pricing_Model, Unit_Label, Min_Qty, Rate, Frequency, GST_Percent, SAC_HSN, Description, Is_Live, Create_by)
       VALUES (:kind, :name, :pm, :unit, :minQty, :rate, :freq, :gst, :sac, :desc, :live, :by)`,
      { replacements: r }
    );
  }
  res.status(200).send({ Status: true, Message: "Master saved successfully." });
});

/* ================= ENTRIES ================= */
exports.getBillingEntries = withDb(async (req, res, sequelize) => {
  const rows = await sequelize.query(
    `SELECT ${ENTRY_COLS} FROM Billing_Entry WHERE export_type = 0 
     ORDER BY TRY_CAST(SUBSTRING(Client_Code, 4, 10) AS INT), BE_ID`,
    SEL(sequelize)
  );
  res.status(200).send({ Status: true, Result: rows });
});

const companyReplacements = (c) => ({
  Client_Name: String(c.Client_Name || "").trim(),
  Contact_Person: String(c.Contact_Person || "").trim(),
  Mobile_No: String(c.Mobile_No || "").trim(),
  Email: nz(String(c.Email || "").trim()),
  CC_Email: nz(String(c.CC_Email || "").trim()),
  Billing_Address: nz(String(c.Billing_Address || "").trim()),
  GSTIN: nz(String(c.GSTIN || "").trim().toUpperCase()),
  Company_Type: c.Company_Type === "amc" ? "amc" : "user",
  Invoice_Type: c.Invoice_Type === "tax" ? "tax" : "pre",
});

const validCompany = (c) => {
  if (!c.Client_Name || !c.Contact_Person || !c.Mobile_No) return "Company name, contact person and mobile number are required.";
  if (!/^\d{10}$/.test(c.Mobile_No)) return "Mobile number must be 10 digits.";
  return "";
};

// Naya company (Mode=new) ya existing company me nayi service(s) (Mode=old)
exports.saveBillingEntries = withDb(async (req, res, sequelize) => {
  const { Mode, Client_Code, Company = {}, Services = [], Remarks } = req.body || {};
  const co = companyReplacements(Company);
  const bad = validCompany(co);
  if (bad) return res.status(200).send({ Status: false, Message: bad });
  if (!Services.length) return res.status(200).send({ Status: false, Message: "Add at least one service." });
  for (let i = 0; i < Services.length; i++) {
    const s = Services[i];
    if (!s.Module_Name || !s.Start_Date || !s.Next_Billing_Date)
      return res.status(200).send({ Status: false, Message: `Service ${i + 1}: service, start date and next billing date are required.` });
  }
  if (Mode === "old" && !Client_Code)
    return res.status(200).send({ Status: false, Message: "Please select an existing company." });

  const t = await sequelize.transaction();
  try {
    let code = Client_Code;
    if (Mode !== "old") {
      const [mx] = await sequelize.query(
        `SELECT ISNULL(MAX(TRY_CAST(SUBSTRING(Client_Code, 4, 10) AS INT)), 0) AS mx
           FROM Billing_Entry WITH (UPDLOCK, HOLDLOCK) WHERE Client_Code LIKE 'CL-%'`,
        { ...SEL(sequelize), transaction: t }
      );
      code = `CL-${String((mx?.mx || 0) + 1).padStart(3, "0")}`;
    }
    for (const s of Services) {
      await sequelize.query(
        `INSERT INTO Billing_Entry
          (Client_Code, Client_Name, Contact_Person, Mobile_No, Email, CC_Email, Billing_Address, GSTIN, Company_Type, Invoice_Type,
           BMM_ID, Module_Name, Kind, Pricing_Model, Unit_Label, Qty, Rate, Frequency, GST_Percent, SAC_HSN,
           Start_Date, Last_Billing_Date, Next_Billing_Date, Status, Amount_Due, Remarks, Loc_Code, Create_by, Updated_By)
         VALUES
          (:code, :Client_Name, :Contact_Person, :Mobile_No, :Email, :CC_Email, :Billing_Address, :GSTIN, :Company_Type, :Invoice_Type,
           :BMM_ID, :Module_Name, :Kind, :Pricing_Model, :Unit_Label, :Qty, :Rate, :Frequency, :GST_Percent, :SAC_HSN,
           :Start_Date, :Last_Billing_Date, :Next_Billing_Date, 'Due', :Amount_Due, :Remarks, :Loc_Code, :by, :by)`,
        {
          transaction: t,
          replacements: {
            code, ...co,
            BMM_ID: num(s.BMM_ID),
            Module_Name: String(s.Module_Name).trim(),
            Kind: s.Kind === "api" ? "api" : "module",
            Pricing_Model: nz(s.Pricing_Model),
            Unit_Label: nz(s.Unit_Label),
            Qty: num(s.Qty),
            Rate: num(s.Rate),
            Frequency: MOS[s.Frequency] ? s.Frequency : "monthly",
            GST_Percent: num(s.GST_Percent),
            SAC_HSN: nz(s.SAC_HSN),
            Start_Date: s.Start_Date,
            Last_Billing_Date: nz(s.Last_Billing_Date) || s.Start_Date,
            Next_Billing_Date: s.Next_Billing_Date,
            Amount_Due: num(s.Amount_Due),
            Remarks: nz(Remarks),
            Loc_Code: req.headers.loccode || null,
            by: who(req),
          },
        }
      );
    }
    await t.commit();
    res.status(200).send({ Status: true, Message: `Saved successfully (${code}).`, Client_Code: code });
  } catch (e) {
    await t.rollback();
    throw e;
  }
});

// Ek entry edit (company details us company ki saari entries me update hoti hain)
exports.updateBillingEntry = withDb(async (req, res, sequelize) => {
  const { formData: f = {}, Roll } = req.body || {};
  if (!f.BE_ID) return res.status(200).send({ Status: false, Message: "Entry not found" });
  const co = companyReplacements(f);
  const bad = validCompany(co);
  if (bad) return res.status(200).send({ Status: false, Message: bad });

  const [old] = await sequelize.query(
    `SELECT BE_ID, Client_Code, Frequency, Status, CONVERT(varchar(10), Next_Billing_Date, 23) AS Next_Billing_Date
       FROM Billing_Entry WHERE BE_ID = :id AND export_type = 0`,
    { replacements: { id: f.BE_ID }, ...SEL(sequelize) }
  );
  if (!old) return res.status(200).send({ Status: false, Message: "Entry not found" });

  const paid = f.Status === "Paid";
  if (paid && (!(num(f.Amount_Paid) > 0) || !f.Payment_Date))
    return res.status(200).send({ Status: false, Message: "Amount and Payment Date & Time are required for a paid entry." });

  let last = nz(f.Last_Billing_Date) || f.Start_Date;
  let next = f.Next_Billing_Date;
  if (paid && Roll && old.Frequency && old.Status !== "Paid") {
    last = old.Next_Billing_Date;
    next = addMonthsJs(old.Next_Billing_Date, MOS[old.Frequency] || 1);
  }

  const t = await sequelize.transaction();
  try {
    await sequelize.query(
      `UPDATE Billing_Entry SET
          BMM_ID=:BMM_ID, Module_Name=:Module_Name, Kind=:Kind, Pricing_Model=:Pricing_Model, Unit_Label=:Unit_Label,
          Qty=:Qty, Rate=:Rate, Frequency=:Frequency, GST_Percent=:GST_Percent, SAC_HSN=:SAC_HSN,
          Start_Date=:Start_Date, Last_Billing_Date=:Last, Next_Billing_Date=:Next, Status=:Status,
          Amount_Paid=:Amount_Paid, Amount_Due=:Amount_Due, Payment_Date=:Payment_Date,
          Reference_No=:Reference_No, Receipt_Image=:Receipt_Image, Remarks=:Remarks, Updated_By=:by
        WHERE BE_ID=:id`,
      {
        transaction: t,
        replacements: {
          id: f.BE_ID,
          BMM_ID: num(f.BMM_ID),
          Module_Name: String(f.Module_Name || "").trim(),
          Kind: f.Kind === "api" ? "api" : "module",
          Pricing_Model: nz(f.Pricing_Model), Unit_Label: nz(f.Unit_Label),
          Qty: num(f.Qty), Rate: num(f.Rate),
          Frequency: MOS[f.Frequency] ? f.Frequency : "monthly",
          GST_Percent: num(f.GST_Percent), SAC_HSN: nz(f.SAC_HSN),
          Start_Date: f.Start_Date, Last: last, Next: next,
          Status: paid ? "Paid" : "Due",
          Amount_Paid: paid ? num(f.Amount_Paid) : null,
          Amount_Due: paid ? null : num(f.Amount_Due),
          Payment_Date: paid ? String(f.Payment_Date).replace("T", " ") : null,
          Reference_No: paid ? nz(f.Reference_No) : null,
          Receipt_Image: paid ? nz(f.Receipt_Image) : null,
          Remarks: nz(f.Remarks),
          by: who(req),
        },
      }
    );
    await sequelize.query(
      `UPDATE Billing_Entry SET Client_Name=:Client_Name, Contact_Person=:Contact_Person, Mobile_No=:Mobile_No, Email=:Email,
              CC_Email=:CC_Email, Billing_Address=:Billing_Address, GSTIN=:GSTIN, Company_Type=:Company_Type,
              Invoice_Type=:Invoice_Type, Updated_By=:by
        WHERE Client_Code=:code AND export_type=0`,
      { transaction: t, replacements: { ...co, code: old.Client_Code, by: who(req) } }
    );
    await t.commit();
    res.status(200).send({ Status: true, Message: "Entry updated successfully." });
  } catch (e) {
    await t.rollback();
    throw e;
  }
});

exports.billingBulkPaid = withDb(async (req, res, sequelize) => {
  const { rows = [], Remarks, Roll } = req.body || {};
  if (!rows.length) return res.status(200).send({ Status: false, Message: "Nothing selected" });
  for (const r of rows)
    if (!(num(r.Amount_Paid) > 0) || !r.Payment_Date)
      return res.status(200).send({ Status: false, Message: "Amount and payment date & time are required for every entry." });

  const t = await sequelize.transaction();
  try {
    for (const r of rows) {
      const [old] = await sequelize.query(
        `SELECT Frequency, Status, CONVERT(varchar(10), Next_Billing_Date, 23) AS Next_Billing_Date
           FROM Billing_Entry WHERE BE_ID=:id AND export_type=0`,
        { transaction: t, replacements: { id: r.BE_ID }, ...SEL(sequelize) }
      );
      if (!old) continue;
      const roll = Roll && old.Frequency && old.Status !== "Paid" && old.Next_Billing_Date;
      await sequelize.query(
        `UPDATE Billing_Entry SET Status='Paid', Amount_Paid=:amt, Amount_Due=NULL, Payment_Date=:pd,
                Reference_No=:ref, Receipt_Image=ISNULL(:rc, Receipt_Image),
                Remarks=ISNULL(:rem, Remarks),
                Last_Billing_Date = CASE WHEN :roll = 1 THEN Next_Billing_Date ELSE Last_Billing_Date END,
                Next_Billing_Date = CASE WHEN :roll = 1 THEN :nxt ELSE Next_Billing_Date END,
                Updated_By=:by
          WHERE BE_ID=:id`,
        {
          transaction: t,
          replacements: {
            id: r.BE_ID, amt: Number(r.Amount_Paid), pd: String(r.Payment_Date).replace("T", " "),
            ref: nz(r.Reference_No), rc: nz(r.Receipt_Image), rem: nz(Remarks),
            roll: roll ? 1 : 0, nxt: roll ? addMonthsJs(old.Next_Billing_Date, MOS[old.Frequency] || 1) : null,
            by: who(req),
          },
        }
      );
    }
    await t.commit();
    res.status(200).send({ Status: true, Message: `${rows.length} entries marked as Paid.` });
  } catch (e) {
    await t.rollback();
    throw e;
  }
});

exports.billingBulkDue = withDb(async (req, res, sequelize) => {
  const { rows = [], Remarks } = req.body || {};
  if (!rows.length) return res.status(200).send({ Status: false, Message: "Nothing selected" });
  for (const r of rows)
    if (!(num(r.Amount_Due) > 0)) return res.status(200).send({ Status: false, Message: "Enter the amount due for every entry." });
  const t = await sequelize.transaction();
  try {
    for (const r of rows) {
      await sequelize.query(
        `UPDATE Billing_Entry SET Status='Due', Amount_Due=:due, Remarks=ISNULL(:rem, Remarks), Updated_By=:by
          WHERE BE_ID=:id AND export_type=0`,
        { transaction: t, replacements: { id: r.BE_ID, due: Number(r.Amount_Due), rem: nz(Remarks), by: who(req) } }
      );
    }
    await t.commit();
    res.status(200).send({ Status: true, Message: `${rows.length} entries marked as Due.` });
  } catch (e) {
    await t.rollback();
    throw e;
  }
});

exports.removeBillingEntry = withDb(async (req, res, sequelize) => {
  await sequelize.query(
    `UPDATE Billing_Entry SET export_type = 33, Updated_By = :by WHERE BE_ID = :id`,
    { replacements: { id: req.body?.BE_ID, by: who(req) } }
  );
  res.status(200).send({ Status: true, Message: "Removed successfully" });
});

/* ================= SETTINGS ================= */
exports.getBillingSettings = withDb(async (req, res, sequelize) => {
  const [row] = await sequelize.query(
    `SELECT Setting_Json FROM Billing_Setting WHERE Setting_Key = 'main'`,
    SEL(sequelize)
  );
  let data = null;
  try { data = row?.Setting_Json ? JSON.parse(row.Setting_Json) : null; } catch (e) { data = null; }
  res.status(200).send({ Status: true, Result: data });
});

const writeSettings = (sequelize, obj, by) =>
  sequelize.query(
    `MERGE Billing_Setting AS t USING (SELECT 'main' AS k) AS s ON t.Setting_Key = s.k
     WHEN MATCHED THEN UPDATE SET Setting_Json=:json, Updated_By=:by, Updated_At=GETDATE()
     WHEN NOT MATCHED THEN INSERT (Setting_Key, Setting_Json, Updated_By) VALUES ('main', :json, :by);`,
    { replacements: { json: JSON.stringify(obj), by } }
  );

exports.saveBillingSettings = withDb(async (req, res, sequelize) => {
  const s = req.body?.Settings;
  if (!s || typeof s !== "object") return res.status(200).send({ Status: false, Message: "Invalid settings" });
  await writeSettings(sequelize, s, who(req));
  res.status(200).send({ Status: true, Message: "Settings saved." });
});

// Invoice download/send hone par Doc. No. +1
const bumpDocNo = async (sequelize, docNo, by) => {
  if (!docNo) return;
  const [row] = await sequelize.query(`SELECT Setting_Json FROM Billing_Setting WHERE Setting_Key='main'`, SEL(sequelize));
  if (!row?.Setting_Json) return;
  const s = JSON.parse(row.Setting_Json);
  if (s?.co && String(docNo).endsWith("/" + s.co.next)) {
    s.co.next = String((Number(s.co.next) || 0) + 1);
    await writeSettings(sequelize, s, by);
  }
};
exports.bumpBillingDocNo = withDb(async (req, res, sequelize) => {
  await bumpDocNo(sequelize, req.body?.Doc_No, who(req));
  res.status(200).send({ Status: true });
});

/* ================= SEND INVOICE EMAIL (user ki dali hui email par) ================= */
exports.sendBillingInvoiceEmail = withDb(async (req, res, sequelize) => {
  const b = req.body || {};
  const re = /^\S+@\S+\.\S+$/;
  const to = String(b.To || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!to.length || !to.every((x) => re.test(x)))
    return res.status(200).send({ Status: false, Message: "Please enter a valid Email (To) address." });
  const cc = String(b.Cc || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!cc.every((x) => re.test(x)))
    return res.status(200).send({ Status: false, Message: "The Email (CC) address is not valid." });

  const log = {
    Client_Code: b.Client_Code, Client_Name: b.Client_Name, Channel: "email", Mode: "invoice",
    Next_Billing_Date: b.Next_Billing_Date, Doc_No: b.Doc_No, Sent_To: to.join(", "), Sent_By: who(req),
  };
  let attachments = [];
  if (b.Bill_Html) {
    try {
      const pdf = await htmlToPdfBuffer(b.Bill_Html);
      attachments = [{ filename: b.Pdf_Name || "Invoice.pdf", content: pdf, contentType: "application/pdf" }];
    } catch (e) {
      console.error("Bill PDF failed:", e);
      return res.status(200).send({ Status: false, Message: "Bill PDF could not be created." });
    }
  }
  try {
    await sendBillingMail({
      to: to.join(","), cc: cc.join(","), subject: b.Subject || "Invoice", html: b.Html, text: b.Text,
      attachments,
    });
    console.log(`Billing invoice email sent to ${to.join(", ")}`);
  } catch (e) {
    console.error("Billing mail failed:", e);
    await writeLog(sequelize, { ...log, Result: "failed", Error_Text: e.message });
    return res.status(200).send({ Status: false, Message: "Email could not be sent. Please try again." });
  }
  await writeLog(sequelize, log);

  // paid + frequency wali entries ko Due mark karo (naya bill aa gaya)
  for (const d of b.Mark_Due || []) {
    if (!(num(d.Amount_Due) > 0)) continue;
    await sequelize.query(
      `UPDATE Billing_Entry SET Status='Due', Amount_Due=:due, Updated_By=:by
        WHERE BE_ID=:id AND export_type=0 AND Status='Paid'`,
      { replacements: { id: d.BE_ID, due: Number(d.Amount_Due), by: who(req) } }
    );
  }
  await bumpDocNo(sequelize, b.Doc_No, who(req));
  res.status(200).send({ Status: true, Message: "Email sent successfully." });
});



/* ===== alert core (API aur scheduler dono yahi use karte hain) ===== */
const buildAlertData = async (sequelize, days, clientCode) => {
  const rows = await sequelize.query(
    `SELECT Client_Code, Client_Name, Module_Name, Kind, Status, Amount_Due, Qty, Rate, Frequency, GST_Percent,
            CONVERT(varchar(10), Next_Billing_Date, 23) AS Next_Billing_Date
       FROM Billing_Entry
      WHERE export_type = 0 AND Next_Billing_Date IS NOT NULL
        AND Next_Billing_Date >= DATEADD(DAY, -30, CAST(GETDATE() AS DATE))
        AND Next_Billing_Date <= DATEADD(DAY, :days, CAST(GETDATE() AS DATE))
        AND (:code IS NULL OR Client_Code = :code)
      ORDER BY Next_Billing_Date, Client_Name`,
    { replacements: { days, code: clientCode || null }, ...SEL(sequelize) }
  );
  if (!rows.length) return null;

  const by = {};
  rows.forEach((r) => {
    const g = (by[r.Client_Code] = by[r.Client_Code] || { name: r.Client_Name, date: r.Next_Billing_Date, items: [] });
    if (r.Next_Billing_Date < g.date) g.date = r.Next_Billing_Date;
    const est = Number(r.Amount_Due) || (Number(r.Qty) || 0) * (Number(r.Rate) || 0) *
      (r.Kind === "api" ? 1 : MOS[r.Frequency] || 1) * (1 + (Number(r.GST_Percent) || 0) / 100);
    g.items.push({ m: r.Module_Name, est, date: r.Next_Billing_Date });
  });
  const list = Object.values(by);
  const lines = list.map((g, i) => {
    const tot = g.items.reduce((a, x) => a + x.est, 0);
    return `${i + 1}. ${g.name} - ${g.items.map((x) => x.m).join(", ")} - ${dmy(g.date)}${tot ? " - " + money(tot) : ""}`;
  });
  const title = clientCode ? `Billing Alert: ${list[0].name}` : `Billing Alert: ${list.length} companies in the next ${days} days`;
  return { list, lines, title, body: `${title}\n\n${lines.join("\n")}` };
};

const deliverAlert = async (sequelize, CompCode, Channel, data, { Client_Code, by }) => {
  const { list, lines, title, body } = data;
  const logBase = {
    Client_Code: Client_Code || null, Client_Name: Client_Code ? list[0].name : "ALL",
    Channel, Mode: "alert", Next_Billing_Date: Client_Code ? list[0].date : null, Sent_By: by,
  };

  if (Channel === "email") {
    try {
      await sendBillingMail({
        to: BILLING_ALERT_EMAILS.join(","), subject: title, text: body,
        html: `<p><b>${title}</b></p><ol>${lines.map((l) => `<li>${l.replace(/^\d+\.\s/, "")}</li>`).join("")}</ol>`,
      });
      await writeLog(sequelize, { ...logBase, Sent_To: BILLING_ALERT_EMAILS.join(", ") });
      return { Status: true, Message: "Alert emailed." };
    } catch (e) {
      console.error("Billing alert mail failed:", e);
      await writeLog(sequelize, { ...logBase, Sent_To: BILLING_ALERT_EMAILS.join(", "), Result: "failed", Error_Text: e.message });
      return { Status: false, Message: "Alert email could not be sent." };
    }
  }

  // Send one template message per company/module billing entry.
  const reminders = list.flatMap((company) =>
    company.items.map((item) => ({
      company: company.name,
      module: item.m,
      date: item.date,
      amount: item.est ? money(item.est) : "As per usage",
    }))
  );

  let sentCount = 0;
  const failed = [];
  for (const reminder of reminders) {
    const params = [
      reminder.company,
      reminder.module,
      dmy(reminder.date),
      reminder.amount,
    ].map((text) => ({ type: "text", text: waParam(text, 1000) }));

    for (const mobile of BILLING_ALERT_NUMBERS) {
       console.log("========== WHATSAPP MESSAGE PREVIEW ==========");
    console.log("To Mobile:", String(mobile));
    console.log("Template Name:", BILLING_ALERT_WA_TEMPLATE);
    console.log("Company:", reminder.company);
    console.log("Module:", reminder.module);
    console.log("Billing Date:", dmy(reminder.date));
    console.log("Amount:", reminder.amount);
    console.log("Template Parameters:", JSON.stringify(params, null, 2));

    console.log("Message Preview:");
    console.log(
      `Company: ${params[0].text}
Module: ${params[1].text}
Billing Date: ${params[2].text}
Amount: ${params[3].text}`
    );
      try {
        const result = await SendWhatsAppMessgae(
          CompCode,
          String(mobile),
          BILLING_ALERT_WA_TEMPLATE,
          params
        );
        const delivery = Array.isArray(result) ? result : [];
        if (delivery.some((item) => item.status === "SENT")) sentCount++;
        else failed.push(`${mobile} (${reminder.company} - ${reminder.module}) - ${result?.Message || "Failed"}`);
        await new Promise((r) => setTimeout(r, 500));
      } catch (err) {
        failed.push(`${mobile} (${reminder.company} - ${reminder.module}) - ${err.message}`);
      }
    }
  }

  const ok = sentCount > 0;
  await writeLog(sequelize, {
    ...logBase, Sent_To: BILLING_ALERT_NUMBERS.join(", "), Result: ok ? "sent" : "failed",
    Error_Text: ok ? (failed.length ? failed.join("; ") : null) : failed.join("; ") || "WhatsApp failed",
  });

  return ok
    ? { Status: true, Message: `WhatsApp reminders sent: ${sentCount}/${reminders.length * BILLING_ALERT_NUMBERS.length} messages.` }
    : { Status: false, Message: "WhatsApp alert could not be sent." };
};

/* ===== frontend ke buttons wali API ===== */
exports.sendBillingAlert = withDb(async (req, res, sequelize, CompCode) => {
  const { Channel, Client_Code } = req.body || {};
  const days = Math.max(0, Math.min(90, Number(req.body?.Days) || 15));
  if (!["email", "whatsapp"].includes(Channel)) return res.status(200).send({ Status: false, Message: "Invalid channel" });
  const data = await buildAlertData(sequelize, days, Client_Code);
  if (!data) return res.status(200).send({ Status: false, Message: "No billing dates are approaching at the moment." });
  res.status(200).send(await deliverAlert(sequelize, CompCode, Channel, data, { Client_Code, by: who(req) }));
});

/* ===== SCHEDULER yahi function chalata hai (ek dealer/compcode ke liye) ===== */
exports.runBillingAutoAlert = async function (compcode) {
  const sequelize = await dbname({ query: "", headers: { compcode, name: "scheduler" } }, compcode);
  const out = { compcode, checked: 0, email: 0, whatsapp: 0, failed: 0, note: "" };
  try {
    const [row] = await sequelize.query(`SELECT Setting_Json FROM Billing_Setting WHERE Setting_Key='main'`, SEL(sequelize));
    let auto = null;
    try { auto = row?.Setting_Json ? JSON.parse(row.Setting_Json).auto : null; } catch (e) { auto = null; }

    if (!auto || auto.mode !== "auto") { out.note = "manual mode"; return out; }
    const days = Math.max(0, Math.min(90, Number(auto.days) || 15));
    // const repeat = Math.max(0, Number(auto.repeat) || 0); 
    const repeat = 0;
    const channels = [auto.e && "email", auto.w && "whatsapp"].filter(Boolean);
    if (!channels.length) { out.note = "no channel selected"; return out; }

    const groups = await sequelize.query(
      `SELECT Client_Code, MIN(CONVERT(varchar(10), Next_Billing_Date, 23)) AS Next_Billing_Date
         FROM Billing_Entry
        WHERE export_type = 0 AND Next_Billing_Date IS NOT NULL
          AND Next_Billing_Date >= DATEADD(DAY, -30, CAST(GETDATE() AS DATE))
          AND Next_Billing_Date <= DATEADD(DAY, :days, CAST(GETDATE() AS DATE))
        GROUP BY Client_Code
        ORDER BY MIN(Next_Billing_Date)`,
      { replacements: { days }, ...SEL(sequelize) }
    );
    out.checked = groups.length;

    for (const g of groups) {
      for (const ch of channels) {
        const [last] = await sequelize.query(
          `SELECT TOP 1 Result, DATEDIFF(MINUTE, Sent_At, GETDATE()) AS Mins
             FROM Billing_Send_Log
            WHERE Mode = 'alert' AND Client_Code = :c AND Channel = :ch AND Next_Billing_Date = :nd
            ORDER BY Log_ID DESC`,
          { replacements: { c: g.Client_Code, ch, nd: g.Next_Billing_Date }, ...SEL(sequelize) }
        );
        // if (last) {
        //   if (last.Result === "failed") { if (last.Mins < 30) continue; }          // fail hua to 30 min baad dobara try
        //   else if (repeat === 0 || last.Mins < repeat) continue;                   // ek baar / abhi time nahi hua
        // }.
        if (last) {
          if (last.Result !== "failed") continue;
          if (last.Mins < 30) continue;
        }
        const data = await buildAlertData(sequelize, days, g.Client_Code);
        if (!data) continue;
        const r = await deliverAlert(sequelize, compcode, ch, data, { Client_Code: g.Client_Code, by: "scheduler" });
        r.Status ? out[ch]++ : out.failed++;
      }
    }
    return out;
  } finally {
    await sequelize.close();
  }
};

exports.getBillingLogs = withDb(async (req, res, sequelize) => {
  const rows = await sequelize.query(
    `SELECT TOP 200 Log_ID, Client_Code, Client_Name, Channel, Mode, Doc_No, Result, Sent_By,
            CONVERT(varchar(10), Next_Billing_Date, 23) AS Next_Billing_Date,
            CONVERT(varchar(19), Sent_At, 126) AS Sent_At
       FROM Billing_Send_Log ORDER BY Log_ID DESC`,
    SEL(sequelize)
  );
  res.status(200).send({ Status: true, Result: rows });
});

/* ================= EXCEL IMPORT ================= */
exports.importBillingExcel = withDb(async (req, res, sequelize) => {
  const { rows = [] } = req.body || {};
  if (!rows.length) return res.status(200).send({ Status: false, Message: "No rows to import." });

  const t = await sequelize.transaction();
  const results = [];
  const newClients = {};   // name+mobile -> { code, details }

  try {
    // existing company codes (name + mobile)
    const existing = await sequelize.query(
      `SELECT DISTINCT Client_Code, Client_Name, Mobile_No, Contact_Person, Email, CC_Email,
          Billing_Address, GSTIN, Company_Type, Invoice_Type
     FROM Billing_Entry WHERE export_type = 0`,
      { transaction: t, ...SEL(sequelize) }
    );
    const byKey = new Map();
    existing.forEach((e) => byKey.set(`${e.Client_Name.toLowerCase()}|${e.Mobile_No}`, e));

    const maxRows = await sequelize.query(
      `SELECT ISNULL(MAX(TRY_CAST(SUBSTRING(Client_Code, 4, 10) AS INT)), 0) AS mx
     FROM Billing_Entry WITH (UPDLOCK, HOLDLOCK) WHERE Client_Code LIKE 'CL-%'`,
      { transaction: t, ...SEL(sequelize) }
    );
    let seq = maxRows?.[0]?.mx || 0;

    for (const r of rows) {
      try {
        const key = `${String(r.Client_Name).toLowerCase()}|${r.Mobile_No}`;
        const co = byKey.get(key) || newClients[key];
        let code = r.Client_Code || co?.code || "";

        if (!code) {
          // naya company code sirf DB me commit hone ke baad gap na aaye isliye
          // pehle hi seq badha kar code bana lete hain
          seq += 1;
          code = `CL-${String(seq).padStart(3, "0")}`;
        }

        // duplicate service check
        const [dup] = await sequelize.query(
          `SELECT TOP 1 BE_ID FROM Billing_Entry
            WHERE export_type = 0 AND Client_Code = :code AND LOWER(Module_Name) = LOWER(:mn)`,
          { transaction: t, replacements: { code, mn: r.Module_Name }, ...SEL(sequelize) }
        );
        if (dup) {
          results.push({ ...r, Imported: false, Reason: `Service "${r.Module_Name}" already exists for this company.` });
          continue;
        }

        await sequelize.query(
          `INSERT INTO Billing_Entry
            (Client_Code, Client_Name, Contact_Person, Mobile_No, Email, CC_Email, Billing_Address, GSTIN, Company_Type, Invoice_Type,
             BMM_ID, Module_Name, Kind, Pricing_Model, Unit_Label, Qty, Rate, Frequency, GST_Percent, SAC_HSN,
             Start_Date, Last_Billing_Date, Next_Billing_Date, Status, Amount_Paid, Amount_Due, Payment_Date,
             Reference_No, Remarks, Loc_Code, Create_by, Updated_By)
           VALUES
            (:code, :cn, :cp, :mn, :em, :cc, :addr, :gstin, :ctype, :itype,
             :bmm, :mod, :kind, :pm, :unit, :qty, :rate, :freq, :gst, :sac,
             :start, :last, :next, :status, :paid, :due, :paydate,
             :ref, :rem, :loc, :by, :by)`,
          {
            transaction: t,
            replacements: {
              code, cn: r.Client_Name, cp: r.Contact_Person, mn: r.Mobile_No,
              em: nz(r.Email), cc: nz(r.CC_Email), addr: nz(r.Billing_Address), gstin: nz(r.GSTIN),
              ctype: r.Company_Type || "user", itype: r.Invoice_Type || "pre",
              bmm: num(r.BMM_ID), mod: r.Module_Name, kind: r.Kind || "module",
              pm: nz(r.Pricing_Model), unit: nz(r.Unit_Label),
              qty: num(r.Qty), rate: num(r.Rate), freq: r.Frequency || "monthly",
              gst: num(r.GST_Percent), sac: nz(r.SAC_HSN),
              start: r.Start_Date, last: r.Last_Billing_Date, next: r.Next_Billing_Date,
              status: r.Status === "Paid" ? "Paid" : "Due",
              paid: r.Status === "Paid" ? num(r.Amount_Paid) : null,
              due: r.Status === "Paid" ? null : num(r.Amount_Due),
              paydate: r.Status === "Paid" ? String(r.Payment_Date).replace("T", " ") : null,
              ref: r.Status === "Paid" ? nz(r.Reference_No) : null,
              rem: nz(r.Remarks),
              loc: req.headers.loccode || null,
              by: who(req),
            },
          }
        );

        // company ko map me daal dein taaki agle rows same code use kar sakein
        if (!co) {
          byKey.set(key, { ...r, Client_Code: code });
          newClients[key] = { code, ...r };
        }

        results.push({ ...r, Client_Code: code, Imported: true, Reason: "" });
      } catch (rowErr) {
        results.push({ ...r, Imported: false, Reason: rowErr.message || "Row failed." });
      }
    }

    await t.commit();
    res.status(200).send({
      Status: true,
      Message: `${results.filter((x) => x.Imported).length} of ${rows.length} rows imported.`,
      Results: results,
    });
  } catch (e) {
    await t.rollback();
    throw e;
  }
});


/* ================= RECORD PAYMENT (company level) ================= */
exports.recordBillingPayment = withDb(async (req, res, sequelize) => {
  const { Client_Code, Rows = [], Period_From, Period_To, Period_Label, Amount, Payment_Date, Reference_No, Receipt_Image, Remarks } = req.body || {};
  
  if (!Client_Code || !Rows.length) return res.status(200).send({ Status: false, Message: "Nothing to pay." });
  if (!(num(Amount) > 0)) return res.status(200).send({ Status: false, Message: "Amount received is required." });
  if (!Payment_Date) return res.status(200).send({ Status: false, Message: "Payment Date & Time is required." });

  const t = await sequelize.transaction();
  try {
    for (const r of Rows) {
      // 1. Purani entry ka data nikalo
      const [old] = await sequelize.query(
        `SELECT BE_ID, Client_Code, Client_Name, Module_Name, Frequency, Status,
                CONVERT(varchar(10), Next_Billing_Date, 23) AS Next_Billing_Date
           FROM Billing_Entry WHERE BE_ID = :id AND export_type = 0`,
        { transaction: t, replacements: { id: r.BE_ID }, ...SEL(sequelize) }
      );
      if (!old) continue;

      // 2. History table (Billing_Payment) me entry karo
      await sequelize.query(
        `INSERT INTO Billing_Payment
          (BE_ID, Client_Code, Client_Name, Module_Name, Period_From, Period_To, Period_Label,
           Amount, Payment_Date, Reference_No, Receipt_Image, Remarks, Create_by)
         VALUES
          (:BE_ID, :Client_Code, :Client_Name, :Module_Name, :Period_From, :Period_To, :Period_Label,
           :Amount, :Payment_Date, :Reference_No, :Receipt_Image, :Remarks, :by)`,
        {
          transaction: t,
          replacements: {
            BE_ID: old.BE_ID,
            Client_Code: old.Client_Code,
            Client_Name: old.Client_Name,
            Module_Name: old.Module_Name,
            Period_From: nz(Period_From),
            Period_To: nz(Period_To),
            Period_Label: nz(Period_Label),
            // Agar per-row amount nahi aaya to total amount save karo
            Amount: num(r.Amount) != null ? num(r.Amount) : num(Amount),
            Payment_Date: String(Payment_Date).replace("T", " "),
            Reference_No: nz(Reference_No),
            Receipt_Image: nz(Receipt_Image),
            Remarks: nz(Remarks),
            by: who(req),
          },
        }
      );

      // 3. Main entry ko Paid mark karo (jo Next Billing date user ne bheji hai, wahi save hogi)
      await sequelize.query(
        `UPDATE Billing_Entry SET Status='Paid', Amount_Paid=:amt, Amount_Due=NULL,
                Payment_Date=:pd, Reference_No=:ref, Receipt_Image=ISNULL(:rc, Receipt_Image),
                Next_Billing_Date=:next, Remarks=ISNULL(:rem, Remarks), Updated_By=:by
          WHERE BE_ID=:id`,
        {
          transaction: t,
          replacements: {
            id: old.BE_ID,
            amt: num(r.Amount) != null ? num(r.Amount) : num(Amount),
            pd: String(Payment_Date).replace("T", " "),
            ref: nz(Reference_No),
            rc: nz(Receipt_Image),
            next: nz(r.Next_Billing_Date) || old.Next_Billing_Date,
            rem: nz(Remarks),
            by: who(req),
          },
        }
      );
    }
    await t.commit();
    res.status(200).send({ Status: true, Message: "Payment recorded successfully." });
  } catch (e) {
    await t.rollback();
    throw e;
  }
});

/* ================= PAYMENT HISTORY (sirf selected company ki) ================= */
exports.getBillingPaymentHistory = withDb(async (req, res, sequelize) => {
  const { Client_Code } = req.body || {};
  if (!Client_Code) return res.status(200).send({ Status: false, Message: "Client_Code required", Result: [] });
  
  const rows = await sequelize.query(
    `SELECT BP_ID, BE_ID, Module_Name, Period_From, Period_To, Period_Label, Amount,
            CONVERT(varchar(19), Payment_Date, 126) AS Payment_Date,
            Reference_No, Receipt_Image, Remarks, Create_by
       FROM Billing_Payment
      WHERE Client_Code = :code
      ORDER BY Payment_Date DESC, BP_ID DESC`,
    { replacements: { code: Client_Code }, ...SEL(sequelize) }
  );
  res.status(200).send({ Status: true, Result: rows });
});

exports.saveBillingInvoiceData = withDb(async (req, res, sequelize) => {
  const { Client_Code, Doc_No, Company, Items, Invoice_Data } = req.body;
  
  if (!Client_Code || !Doc_No) {
    return res.status(200).send({ Status: false, Message: "Client Code and Doc No required" });
  }

  const t = await sequelize.transaction();
  try {
    // 1. Company Details update karein (Billing_Entry table mein)
    if (Company) {
      await sequelize.query(
        `UPDATE Billing_Entry SET 
          Client_Name = :name, Contact_Person = :person, Mobile_No = :mobile, 
          Email = :email, CC_Email = :cc, Billing_Address = :addr, GSTIN = :gstin, Updated_By = :by
         WHERE Client_Code = :code AND export_type = 0`,
        {
          transaction: t,
          replacements: {
            code: Client_Code,
            name: Company.Client_Name, person: Company.Contact_Person, mobile: Company.Mobile_No,
            email: Company.Email || null, cc: Company.CC_Email || null,
            addr: Company.Billing_Address || null, gstin: Company.GSTIN || null,
            by: who(req)
          }
        }
      );
    }

    // 2. Items update / insert karein
    if (Items && Items.length > 0) {
      for (const item of Items) {
        
        // Agar BE_ID hai matlab purani row hai -> UPDATE
        if (item.BE_ID) {
          await sequelize.query(
            `UPDATE Billing_Entry SET 
              Module_Name = :mod, Qty = :qty, Rate = :rate, 
              Start_Date = :start, Next_Billing_Date = :next, 
              GST_Percent = :gst, SAC_HSN = :sac, Updated_By = :by
             WHERE BE_ID = :id AND export_type = 0`,
            {
              transaction: t,
              replacements: {
                id: item.BE_ID, mod: item.Module_Name, qty: num(item.Qty), rate: num(item.Rate),
                start: item.Start_Date, next: item.Next_Billing_Date,
                gst: num(item.GST_Percent), sac: nz(item.SAC_HSN), by: who(req)
              }
            }
          );
        } 
        // Agar BE_ID nahi hai matlab user ne nayi row add ki hai -> INSERT
        else {
          // Nayi row ke liye baaki company details purani entry se utha lete hain
          const [existing] = await sequelize.query(
            `SELECT TOP 1 Client_Name, Contact_Person, Mobile_No, Email, CC_Email, Billing_Address, GSTIN, Company_Type, Invoice_Type
             FROM Billing_Entry WHERE Client_Code = :code AND export_type = 0`,
            { transaction: t, replacements: { code: Client_Code }, ...SEL(sequelize) }
          );

          if (existing) {
            await sequelize.query(
              `INSERT INTO Billing_Entry
                (Client_Code, Client_Name, Contact_Person, Mobile_No, Email, CC_Email, Billing_Address, GSTIN, Company_Type, Invoice_Type,
                 Module_Name, Kind, Pricing_Model, Unit_Label, Qty, Rate, Frequency, GST_Percent, SAC_HSN,
                 Start_Date, Last_Billing_Date, Next_Billing_Date, Status, Amount_Due, Create_by, Updated_By)
               VALUES
                (:code, :name, :person, :mobile, :email, :cc, :addr, :gstin, :ctype, :itype,
                 :mod, 'module', NULL, NULL, :qty, :rate, 'monthly', :gst, :sac,
                 :start, :start, :next, 'Due', :due, :by, :by)`,
              {
                transaction: t,
                replacements: {
                  code: Client_Code,
                  name: existing.Client_Name, person: existing.Contact_Person, mobile: existing.Mobile_No,
                  email: existing.Email, cc: existing.CC_Email, addr: existing.Billing_Address, 
                  gstin: existing.GSTIN, ctype: existing.Company_Type, itype: existing.Invoice_Type,
                  mod: item.Module_Name, qty: num(item.Qty), rate: num(item.Rate),
                  start: item.Start_Date, next: item.Next_Billing_Date,
                  gst: num(item.GST_Percent), sac: nz(item.SAC_HSN),
                  due: (num(item.Qty) || 0) * (num(item.Rate) || 0) * (1 + (num(item.GST_Percent) || 0)/100), // Simple due calculation
                  by: who(req)
                }
              }
            );
          }
        }
      }
    }

    // 3. History Log save karein
    await writeLog(sequelize, {
      Client_Code,
      Client_Name: Company?.Client_Name || Invoice_Data.name,
      Channel: "system",
      Mode: "invoice",
      Doc_No,
      Result: "sent",
      Sent_By: who(req),
    });

    await t.commit();
    res.status(200).send({ Status: true, Message: "Invoice updated successfully." });
    
  } catch (e) {
    await t.rollback();
    console.error("Save Invoice Error:", e);
    res.status(500).send({ Status: false, Message: "Failed to update invoice" });
  }
});