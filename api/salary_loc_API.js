const express = require('express');
const router = express.Router();
const salaryLoc = require('../routes/salary_loc');

router.post('/getLocationsByRegion', salaryLoc.getLocationsByRegion);
router.post('/updateLocationDate', salaryLoc.updateLocationDate);
router.post('/sendSalaryUnlockOtp', salaryLoc.sendSalaryUnlockOtp)
router.post('/verifySalaryUnlockOtp', salaryLoc.verifySalaryUnlockOtp)
router.post('/emp_slryrun_byLoction', salaryLoc.emp_slryrun_byLoction)
router.post('/Emp_AtnrunGetLocation_1', salaryLoc.Emp_AtnrunGetLocation_1)
router.post('/AlredyProcess_Slry_cal', salaryLoc.AlredyProcess_Slry_cal)
module.exports = router;