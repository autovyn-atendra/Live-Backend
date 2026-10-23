const express = require("express");
const router = express.Router();
const {
    loginGalaGPS,
    getLastPosition,
    getDeviceList,
    getTrackPlayback,
    getTripsReport,
    getMileageDetails,
    getIgnitionReport,
    getAlarmRecords,
    getStopoverReport,
    getShareTrackUrl,
    sendRemoteCommand
} = require("../routes/galaGPS_Route");

// 1. Authentication / Test Connection
router.post("/login", loginGalaGPS);
router.get("/login", loginGalaGPS);

// 2. Real-time Live Position (All or specific devices)
router.post("/lastPosition", getLastPosition);
router.get("/lastPosition", getLastPosition);

// 3. Monitor / Device List
router.post("/devices", getDeviceList);
router.get("/devices", getDeviceList);

// 4. Historical Track Playback (Max 5 times/device/day)
router.post("/trackPlayback", getTrackPlayback);

// 5. Trip / Journey Report (ACC start to stop)
router.post("/trips", getTripsReport);

// 6. Mileage & Fuel Consumption Details
router.post("/mileage", getMileageDetails);

// 7. Ignition / ACC Status Report
router.post("/ignitionReport", getIgnitionReport);

// 8. Alarm Records (Over-speeding, Power cut, Geo-fence)
router.post("/alarms", getAlarmRecords);

// 9. Stopover / Parking Dwell Points
router.post("/stopover", getStopoverReport);

// 10. Generate Share Tracking Link
router.post("/shareUrl", getShareTrackUrl);

// 11. Send Remote Vehicle Control Commands
router.post("/sendCommand", sendRemoteCommand);

module.exports = router;
