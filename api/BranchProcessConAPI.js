const express = require("express");
const router = express.Router();

const BranchProcessControl = require("../routes/BranchProcessControl");

router.post("/updateProcessCompletion", BranchProcessControl.updateProcessCompletion);
router.post('/getLocationsWithProcessStatus',BranchProcessControl.getLocationsWithProcessStatus)
router.post('/Emp_AtnrunByLocationLeave',BranchProcessControl.Emp_AtnrunByLocationLeave)
router.post('/UpdateAttendanseByLocation',BranchProcessControl.UpdateAttendanseByLocation)
router.post('/emp_slryrun_byLoction',BranchProcessControl.emp_slryrun_byLoction)
router.post('/updateLocationDate',BranchProcessControl.updateLocationDate)
router.post('/Emp_AtnrunByLocation',BranchProcessControl.Emp_AtnrunByLocation)



router.all('/checkAtnRun', BranchProcessControl.checkAtnRun);
router.all('/checkSlryRun', BranchProcessControl.checkSlryRun);
router.all('/checkRerunStatus', BranchProcessControl.checkRerunStatus);

router.use('/attendanceReport',BranchProcessControl.attendanceReport)
router.use('/SalaryReport',BranchProcessControl.SalaryReport)



module.exports = router;
