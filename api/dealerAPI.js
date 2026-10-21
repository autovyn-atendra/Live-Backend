const express = require("express");
const router = express.Router();
const { 
    getScheduleTypes, 
    getDealersByScheduleType, 
    getDlrSchDetails,
    saveScheduleConfig,
    getScheduleConfigs,
    toggleScheduleStatus,
    deleteScheduleConfig,
    saveDlrSch,
    getDlrSchList,
    toggleDlrSchStatus
} = require("../routes/dealer");

// 1. API 1: Sabhi Schedule Types lane ke liye
router.get("/getScheduleTypes", getScheduleTypes);
router.post("/getScheduleTypes", getScheduleTypes);

// 2. API 2: Sch_Type filter karke Dlr_Id lane ke liye
router.get("/getDealersByScheduleType", getDealersByScheduleType);
router.post("/getDealersByScheduleType", getDealersByScheduleType);

// Optional: All DLR_SCH data
router.get("/getDlrSchDetails", getDlrSchDetails);
router.post("/getDlrSchDetails", getDlrSchDetails);

// 3. API 3: DLR_SCH_CONFIG me schedule config save / edit karne ke liye
router.post("/saveScheduleConfig", saveScheduleConfig);

// 4. API 4: DLR_SCH_CONFIG se schedule configs fetch karne ke liye
router.get("/getScheduleConfigs", getScheduleConfigs);
router.post("/getScheduleConfigs", getScheduleConfigs);

// 5. API 5: Active / Inactive Status Toggle (Export_Type 33 = Inactive, 1 = Active)
router.post("/toggleScheduleStatus", toggleScheduleStatus);

// API 5.1: Schedule Config Delete (Export_Type = 33)
router.post("/deleteScheduleConfig", deleteScheduleConfig);

// 6. API 6: DLR_SCH me Dealer Schedule Mapping Save / Edit karne ke liye
router.post("/saveDlrSch", saveDlrSch);

// 7. API 7: DLR_SCH se dealer schedules fetch karne ke liye
router.get("/getDlrSchList", getDlrSchList);
router.post("/getDlrSchList", getDlrSchList);

// 8. API 8: DLR_SCH status toggle karne ke liye
router.post("/toggleDlrSchStatus", toggleDlrSchStatus);

module.exports = router;
