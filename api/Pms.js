const express = require("express");
const router = express.Router();
const Pms = require("../routes/Pms");
const multer = require("multer");




const excelUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fieldSize: 100 * 1024 * 1024, // 100 MB in bytes
  },
}).fields([{ name: "excel", maxCount: 1 }]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fieldSize: 100 * 1024 * 1024, // 100 MB in bytes
  },
}).any();


router.post("/getDesignation", Pms.getDesignation);
router.post("/saveKpiMaster", Pms.saveKpiMaster);
router.post("/getKpiMasterFrequencyByDesignation", Pms.getKpiMasterFrequencyByDesignation);
router.post("/saveKpiReviewPointsUnified", Pms.saveKpiReviewPointsUnified);
router.post("/getEmployeesByDesignation", Pms.getEmployeesByDesignation);
router.post("/saveKpiReviewPoints", Pms.saveKpiReviewPoints);
router.post("/checkKpiReviewPointsConflict", Pms.checkKpiReviewPointsConflict);
router.post("/getPmsDataView", Pms.getPmsDataView);
router.post("/getPmsYearlyTotal", Pms.getPmsYearlyTotal);

router.post("/getMyPerformanceDashboard", Pms.getMyPerformanceDashboard)
router.post("/getPerformanceTrendGraph", Pms.getPerformanceTrendGraph);
router.post("/getActiveReviewFrequency", Pms.getActiveReviewFrequency)
router.post("/softdeleteKpiRow", Pms.softdeleteKpiRow);

router.post('/saveEmployeeDailyTask', Pms.saveEmployeeDailyTask);
router.post('/getEmployeeDailyTask', Pms.getEmployeeDailyTask);
router.post('/getEmployeePendingTasks', Pms.getEmployeePendingTasks);
router.post('/getManagerViewDataTask', Pms.getManagerViewDataTask);
router.post('/TotalReportData', Pms.TotalReportData);
router.post('/EmployeeCode', Pms.EmployeeCode);
router.post("/getManagerViewTask", Pms.getManagerViewTask);
router.post("/getReportingLevel", Pms.getReportingLevel);
router.post("/getReportingChain", Pms.getReportingChain);
router.post("/saveEmployeeProject", Pms.saveEmployeeProject);
router.post("/getEmployeeProject", Pms.getEmployeeProject);
router.post("/saveManagerTaskEntry", Pms.saveManagerTaskEntry);
router.post("/getManagerTaskEntry", Pms.getManagerTaskEntry);
router.post("/getManagerTaskEntryonlylogiEmployee", Pms.getManagerTaskEntryonlylogiEmployee);
router.post("/acceptManagerTask", Pms.acceptManagerTask);
router.post("/getManagerViewDataTaskAll", Pms.getManagerViewDataTaskAll);

router.post("/getEmployeeViewTask", Pms.getEmployeeViewTask);
router.get("/GetEmployeeListForPMS", Pms.GetEmployeeListForPMS);
router.post("/getAttendanceKpiPoints", Pms.getAttendanceKpiPoints);
router.post("/getAllEmployeesByDesignationsForManager", Pms.getAllEmployeesByDesignationsForManager);
router.post("/getKpiDashboard", Pms.getKpiDashboard);
router.post("/getEmployeesByDesignationManager", Pms.getEmployeesByDesignationManager);
router.post("/getKpiTrendData", Pms.getKpiTrendData);
router.post("/getDesignationList", Pms.getDesignationList);
router.post("/getAllDesignationsPerformance", Pms.getAllDesignationsPerformance);
router.post("/getMonthRangePerformanceDistribution", Pms.getMonthRangePerformanceDistribution);
router.post("/getTaskKpiPoints", Pms.getTaskKpiPoints);
router.post("/KRAPointDeductionMaster", Pms.KRAPointDeductionMaster);
router.post("/getModuleRegistryList", Pms.getModuleRegistryList);
router.post("/getModuleRegistry", Pms.getModuleRegistry);
router.post("/saveModuleRegistry", Pms.saveModuleRegistry);
router.post("/geteEmployees", Pms.geteEmployees);
router.post("/getActiveEmployeesOnly", Pms.getActiveEmployeesOnly);
router.post("/getSupportTeamEmployees", Pms.getSupportTeamEmployees);
router.post("/SupportIssueTitle", Pms.SupportIssueTitle);
router.post("/importActiveClientsExcel", upload, Pms.importActiveClientsExcel);

router.post('/sendCertificationTest', Pms.sendCertificationTest);
router.post('/getCertificationTestByToken', Pms.getCertificationTestByToken);
// router.post('/submitCertificationTest', Pms.submitCertificationTest);
router.post('/getCertificationResults', Pms.getCertificationResults);
router.post('/getCertificationResultDetail', Pms.getCertificationResultDetail);
// ---------- Certification Test — Employee-facing HTML pages (server-rendered) ----------
// GET: page render (employee link click kare)
router.get("/renderCertificationTestPage", Pms.renderCertificationTestPage);
router.post("/submitCertificationTestFromPage", Pms.submitCertificationTestFromPage);
router.get("/renderCertificationResultPage", Pms.renderCertificationResultPage);
router.post("/importSupportTeamTrainingExcel", upload, Pms.importSupportTeamTrainingExcel);

router.post("/saveWorkDoc", Pms.saveWorkDoc);
router.post("/getWorkDocs", Pms.getWorkDocs);
router.post("/getWorkDoc", Pms.getWorkDoc);
router.post("/getEmployeeWorkDocsForTask", Pms.getEmployeeWorkDocsForTask);
router.post("/updateManagerTaskEmployeeStatus", Pms.updateManagerTaskEmployeeStatus);
/* ================= Billing Monitor (new) ================= */
router.post("/getBillingPricingModels", Pms.getBillingPricingModels);
router.post("/saveBillingPricingModel", Pms.saveBillingPricingModel);
router.post("/getBillingMasters", Pms.getBillingMasters);
router.post("/saveBillingMaster", Pms.saveBillingMaster);
router.post("/getBillingEntries", Pms.getBillingEntries);
router.post("/saveBillingEntries", Pms.saveBillingEntries);
router.post("/updateBillingEntry", Pms.updateBillingEntry);
router.post("/billingBulkPaid", Pms.billingBulkPaid);
router.post("/billingBulkDue", Pms.billingBulkDue);
router.post("/removeBillingEntry", Pms.removeBillingEntry);
router.post("/getBillingSettings", Pms.getBillingSettings);
router.post("/saveBillingSettings", Pms.saveBillingSettings);
router.post("/bumpBillingDocNo", Pms.bumpBillingDocNo);
router.post("/sendBillingInvoiceEmail", Pms.sendBillingInvoiceEmail);
router.post("/sendBillingAlert", Pms.sendBillingAlert);
router.post("/getBillingLogs", Pms.getBillingLogs);
router.post("/recordBillingPayment", Pms.recordBillingPayment);
router.post("/getBillingPaymentHistory", Pms.getBillingPaymentHistory);

router.post("/sendClientBillingOtp", Pms.sendClientBillingOtp);
router.post("/verifyClientBillingOtp", Pms.verifyClientBillingOtp);
router.post("/importBillingExcel", Pms.importBillingExcel)
router.post("/saveBillingInvoiceData", Pms.saveBillingInvoiceData)






module.exports = router;
