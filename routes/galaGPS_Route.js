const axios = require("axios");
const crypto = require("crypto");

// ==========================================
// GalaGPS Default Configuration & Credentials
// ==========================================
const GALAGPS_CONFIG = {
    BASE_URL: process.env.GALAGPS_BASE_URL || "https://api.gps51.com/webapi",
    USERNAME: process.env.GALAGPS_USERNAME || "TARTEST",
    PASSWORD_RAW: process.env.GALAGPS_PASSWORD || "Gw2026",
    COMMAND_PWD: process.env.GALAGPS_CMD_PWD || "zhuyi", // Default fixed command password
    TIMEZONE_OFFSET: 8 // GalaGPS standard timezone offset (8 = Asia/Shanghai, India +5:30 can be handled locally)
};

// In-memory token cache (Token valid for 24 hours, refreshed every 23 hours)
let cachedToken = null;
let tokenExpiresAt = 0;

/**
 * 32-bit Lowercase MD5 Password Hashing as required by GalaGPS API
 */
const getMd5Hash = (text) => {
    return crypto.createHash("md5").update(String(text)).digest("hex").toLowerCase();
};

/**
 * Helper to get a valid token.
 * Caches token for 23 hours to avoid hitting login rate limits (max 1440 calls/day, 10 req/min per IP).
 */
const getValidToken = async (forceRefresh = false) => {
    const now = Date.now();
    if (!forceRefresh && cachedToken && now < tokenExpiresAt) {
        return cachedToken;
    }

    try {
        const md5Password = getMd5Hash(GALAGPS_CONFIG.PASSWORD_RAW);
        const loginPayload = {
            type: "USER",
            from: "web",
            username: GALAGPS_CONFIG.USERNAME,
            password: md5Password
        };

        const response = await axios.post(
            `${GALAGPS_CONFIG.BASE_URL}?action=login`,
            loginPayload,
            { headers: { "Content-Type": "application/json" }, timeout: 15000 }
        );

        if (response.data && response.data.status === 0 && response.data.token) {
            cachedToken = response.data.token;
            // Set expiry to 23 hours from now (23 * 60 * 60 * 1000 ms)
            tokenExpiresAt = now + (23 * 60 * 60 * 1000);
            console.log("✅ GalaGPS Token Acquired Successfully:", cachedToken);
            return cachedToken;
        } else {
            console.error("❌ GalaGPS Login Failed:", response.data);
            throw new Error(response.data?.cause || "Failed to login to GalaGPS");
        }
    } catch (err) {
        console.error("❌ GalaGPS getValidToken Error:", err.message);
        throw err;
    }
};

/**
 * Core wrapper to make requests to GalaGPS with auto-token-retry if token expires (error 9903 or 9906)
 */
const callGalaGPS = async (action, bodyPayload = {}) => {
    let token = await getValidToken();

    try {
        let response = await axios.post(
            `${GALAGPS_CONFIG.BASE_URL}?action=${action}&token=${token}`,
            bodyPayload,
            { headers: { "Content-Type": "application/json" }, timeout: 25000 }
        );

        // Check if token expired (9903) or token not found (9906)
        if (response.data && (response.data.status === 9903 || response.data.status === 9906)) {
            console.warn(`⚠️ GalaGPS Token expired/invalid (status ${response.data.status}), refreshing...`);
            token = await getValidToken(true);
            response = await axios.post(
                `${GALAGPS_CONFIG.BASE_URL}?action=${action}&token=${token}`,
                bodyPayload,
                { headers: { "Content-Type": "application/json" }, timeout: 25000 }
            );
        }

        return response.data;
    } catch (error) {
        console.error(`❌ GalaGPS API [${action}] call failed:`, error.message);
        throw error;
    }
};

// ==========================================
// Controller Endpoints
// ==========================================

/**
 * 1. Login / Check Connection Status
 */
const loginGalaGPS = async (req, res) => {
    try {
        const force = req.body?.force === true || req.query?.force === "true";
        const token = await getValidToken(force);

        return res.status(200).json({
            success: true,
            message: "GalaGPS authentication successful",
            token: token,
            username: GALAGPS_CONFIG.USERNAME,
            expiresAt: new Date(tokenExpiresAt).toISOString()
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Failed to authenticate with GalaGPS",
            error: error.message
        });
    }
};

/**
 * 2. Get Last Position (Real-time vehicle location, speed, fuel, ignition)
 * action = lastposition
 */
const getLastPosition = async (req, res) => {
    try {
        const deviceids = req.body?.deviceids || (req.query?.deviceid ? [req.query.deviceid] : []);
        const lastquerypositiontime = Number(req.body?.lastquerypositiontime || req.query?.lastquerypositiontime || 0);

        const payload = {
            deviceids: Array.isArray(deviceids) ? deviceids : [],
            lastquerypositiontime: lastquerypositiontime
        };

        const result = await callGalaGPS("lastposition", payload);

        if (result && result.status === 0) {
            return res.status(200).json({
                success: true,
                message: "Last position retrieved successfully",
                lastquerypositiontime: result.lastquerypositiontime,
                count: result.records ? result.records.length : 0,
                records: result.records || []
            });
        } else {
            return res.status(400).json({
                success: false,
                message: result?.cause || "GalaGPS returned error",
                galaStatus: result?.status,
                raw: result
            });
        }
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Failed to fetch last position",
            error: error.message
        });
    }
};

/**
 * 3. Query Device List (All groups and vehicle units under the account)
 * action = querymonitorlist
 */
const getDeviceList = async (req, res) => {
    try {
        const username = req.body?.username || req.query?.username || GALAGPS_CONFIG.USERNAME;
        const payload = { username };

        const result = await callGalaGPS("querymonitorlist", payload);

        if (result && result.status === 0) {
            // Flatten devices for easy UI consumption
            let allDevices = [];
            if (Array.isArray(result.groups)) {
                result.groups.forEach(group => {
                    if (Array.isArray(group.devices)) {
                        group.devices.forEach(dev => {
                            allDevices.push({
                                ...dev,
                                groupid: group.groupid,
                                groupname: group.groupname
                            });
                        });
                    }
                });
            }

            return res.status(200).json({
                success: true,
                message: "Device list retrieved successfully",
                totalGroups: result.groups ? result.groups.length : 0,
                totalDevices: allDevices.length,
                devices: allDevices,
                groups: result.groups || []
            });
        } else {
            return res.status(400).json({
                success: false,
                message: result?.cause || "Failed to fetch device list",
                raw: result
            });
        }
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching device list",
            error: error.message
        });
    }
};

/**
 * 4. Query Track Playback (Historical path points by time)
 * action = querytracks
 * NOTE: GalaGPS restricts this to max 5 calls per device per day!
 */
const getTrackPlayback = async (req, res) => {
    try {
        const { deviceid, begintime, endtime, timezone } = req.body;

        if (!deviceid || !begintime || !endtime) {
            return res.status(400).json({
                success: false,
                message: "deviceid, begintime (yyyy-MM-dd HH:mm:ss) and endtime (yyyy-MM-dd HH:mm:ss) are required"
            });
        }

        const payload = {
            deviceid: String(deviceid),
            begintime: begintime,
            endtime: endtime,
            timezone: Number(timezone || GALAGPS_CONFIG.TIMEZONE_OFFSET)
        };

        const result = await callGalaGPS("querytracks", payload);

        return res.status(200).json({
            success: result?.status === 0,
            message: result?.cause || (result?.status === 0 ? "Tracks retrieved successfully" : "Failed to retrieve tracks"),
            deviceid: result?.deviceid || deviceid,
            count: result?.records ? result.records.length : 0,
            records: result?.records || [],
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching track playback",
            error: error.message
        });
    }
};

/**
 * 5. Query Trips (Journey breakdown based on ignition ON/OFF)
 * action = querytrips
 */
const getTripsReport = async (req, res) => {
    try {
        const { deviceid, begintime, endtime, timezone } = req.body;

        if (!deviceid || !begintime || !endtime) {
            return res.status(400).json({
                success: false,
                message: "deviceid, begintime and endtime are required"
            });
        }

        const payload = {
            deviceid: String(deviceid),
            begintime: begintime,
            endtime: endtime,
            timezone: Number(timezone || GALAGPS_CONFIG.TIMEZONE_OFFSET)
        };

        const result = await callGalaGPS("querytrips", payload);

        return res.status(200).json({
            success: result?.status === 0,
            message: result?.status === 0 ? "Trips retrieved successfully" : result?.cause,
            totaldistance: result?.totaldistance,
            totalmaxspeed: result?.totalmaxspeed,
            totalaveragespeed: result?.totalaveragespeed,
            totaltriptime: result?.totaltriptime,
            trips: result?.totaltrips || [],
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching trips report",
            error: error.message
        });
    }
};

/**
 * 6. Mileage & Fuel Statistics Report
 * action = reportmileagedetail
 */
const getMileageDetails = async (req, res) => {
    try {
        const { deviceid, startday, endday, offset } = req.body;

        if (!deviceid || !startday || !endday) {
            return res.status(400).json({
                success: false,
                message: "deviceid, startday (yyyy-MM-dd) and endday (yyyy-MM-dd) are required"
            });
        }

        const payload = {
            deviceid: String(deviceid),
            startday: startday,
            endday: endday,
            offset: Number(offset || GALAGPS_CONFIG.TIMEZONE_OFFSET)
        };

        const result = await callGalaGPS("reportmileagedetail", payload);

        return res.status(200).json({
            success: true,
            data: result?.records || [],
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching mileage details",
            error: error.message
        });
    }
};

/**
 * 7. ACC / Ignition Report
 * action = reportaccsbytime
 */
const getIgnitionReport = async (req, res) => {
    try {
        const { deviceids, starttime, endtime, offset } = req.body;

        if (!deviceids || !starttime || !endtime) {
            return res.status(400).json({
                success: false,
                message: "deviceids (array), starttime and endtime are required"
            });
        }

        const payload = {
            deviceids: Array.isArray(deviceids) ? deviceids : [deviceids],
            starttime: starttime,
            endtime: endtime,
            offset: Number(offset || GALAGPS_CONFIG.TIMEZONE_OFFSET)
        };

        const result = await callGalaGPS("reportaccsbytime", payload);

        return res.status(200).json({
            success: result?.status === 0,
            records: result?.records || [],
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching ignition report",
            error: error.message
        });
    }
};

/**
 * 8. Alarm Records (Over-speeding, Power cut, Geofence breach)
 * action = reportalarm
 */
const getAlarmRecords = async (req, res) => {
    try {
        const { devices, startday, endday, needalarm, offset } = req.body;

        if (!devices || !startday || !endday) {
            return res.status(400).json({
                success: false,
                message: "devices (array), startday and endday are required"
            });
        }

        const payload = {
            devices: Array.isArray(devices) ? devices : [devices],
            startday: startday,
            endday: endday,
            needalarm: needalarm || "",
            offset: Number(offset || GALAGPS_CONFIG.TIMEZONE_OFFSET)
        };

        const result = await callGalaGPS("reportalarm", payload);

        return res.status(200).json({
            success: result?.status === 0,
            alarmrecords: result?.alarmrecords || [],
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching alarm records",
            error: error.message
        });
    }
};

/**
 * 9. Stopover / Parking Dwell Details
 * action = reportparkdetailbytime
 */
const getStopoverReport = async (req, res) => {
    try {
        const { deviceid, begintime, endtime, interval, timezone } = req.body;

        if (!deviceid || !begintime || !endtime) {
            return res.status(400).json({
                success: false,
                message: "deviceid, begintime and endtime are required"
            });
        }

        const payload = {
            deviceid: String(deviceid),
            begintime: begintime,
            endtime: endtime,
            interval: Number(interval || 5), // default dwell minimum 5 minutes
            timezone: Number(timezone || GALAGPS_CONFIG.TIMEZONE_OFFSET)
        };

        const result = await callGalaGPS("reportparkdetailbytime", payload);

        return res.status(200).json({
            success: true,
            records: result?.records || [],
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error fetching stopover report",
            error: error.message
        });
    }
};

/**
 * 10. Generate Share Tracking Link (Public customer tracking URL)
 * action = gensharetrackurl
 */
const getShareTrackUrl = async (req, res) => {
    try {
        const { deviceid, interval } = req.body;

        if (!deviceid) {
            return res.status(400).json({
                success: false,
                message: "deviceid is required"
            });
        }

        const payload = {
            deviceid: String(deviceid),
            interval: Number(interval || 60) // Sharing duration in minutes
        };

        const result = await callGalaGPS("gensharetrackurl", payload);

        return res.status(200).json({
            success: result?.status === 0,
            deviceid: result?.deviceid,
            shareurl: result?.shareurl,
            weburl: result?.weburl,
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error generating share track URL",
            error: error.message
        });
    }
};

/**
 * 11. Send Remote Command (Fuel cutoff, relay unlock, speed limit)
 * action = sendcmd
 */
const sendRemoteCommand = async (req, res) => {
    try {
        const { deviceid, devicetype, cmdcode, params, cmdpwd } = req.body;

        if (!deviceid || !cmdcode) {
            return res.status(400).json({
                success: false,
                message: "deviceid and cmdcode are required"
            });
        }

        const payload = {
            deviceid: String(deviceid),
            devicetype: devicetype ? Number(devicetype) : 1,
            cmdcode: cmdcode,
            params: Array.isArray(params) ? params : [],
            cmdpwd: cmdpwd || GALAGPS_CONFIG.COMMAND_PWD,
            state: -1
        };

        const result = await callGalaGPS("sendcmd", payload);

        return res.status(200).json({
            success: result?.status === 0 || result?.status === 6,
            feedbackState: result?.status,
            cause: result?.cause,
            raw: result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error sending remote command",
            error: error.message
        });
    }
};

module.exports = {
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
    sendRemoteCommand,
    getValidToken
};
