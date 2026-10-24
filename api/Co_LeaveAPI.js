const express = require('express');
const router = express.Router();
const coLeave = require('../routes/CO_Leave');
const { runAutoCompOffScheduler } = require('../schedular/coLeaveSchedular');

router.get('/GetApprList', coLeave.GetApprList);
router.post('/insertCompOffReqData', coLeave.insertCompOffReqData);
router.post('/RejectCompOffReqByEmpcode', coLeave.RejectCompOffReqByEmpcode);
router.get('/RejectCompOffReqByEmpcode', coLeave.RejectCompOffReqByEmpcode);
router.get('/findAllEmployee', coLeave.findAllEmployee);
router.get('/getCompOffReqData', coLeave.getCompOffReqData);
router.post('/ApproveCompOffReqByAppr', coLeave.ApproveCompOffReqByAppr);
router.get('/ApproveCompOffReqByAppr', coLeave.ApproveCompOffReqByAppr);
router.post('/RejectCompOffReqByAppr', coLeave.RejectCompOffReqByAppr);
router.get('/getCompOffApprData', coLeave.getCompOffApprData);
router.post('/getCompOffApprData', coLeave.getCompOffApprData);

// Auto Comp-Off Schedular Route (Can be triggered via GET or POST)
router.get('/runAutoCompOffScheduler', runAutoCompOffScheduler);
router.post('/runAutoCompOffScheduler', runAutoCompOffScheduler);

module.exports = router;