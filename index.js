require("dotenv").config();
const logRequests = require("./logRequests");
const swaggerUi = require("swagger-ui-express");
const { urlencoded } = require("body-parser");
const express = require("express");
const bodyParser = require("body-parser");
const path = require("path");
const filesystem = require("fs");

const { authenticateUser } = require("./middleware/auth");
const cors = require("cors");

const user = require("./api/users");
const indexApi = require("./api/indexApi");
const branch = require("./api/branch");
const demoCarAppointment = require("./api/demoCarAppointment");
const demoCarSchedular = require("./api/DemoCarAppointmentsSchedularApi")
const serviceReminder= require("./api/serviceReminder")
const excelrouter = require("./api/excel")
const faceData = require("./api/face_data")
const metaWebhookapi = require("./api/metaWebhookapi");

const { startServiceReminderCron } = require("./cronJobs/cronJobs");
const aiRoutes = require("./routes/aiservice/api/aiRoutes");
const aiImageApi = require("./routes/aiservice/api/AI_Image_API");
const leadRoute = require("./api/lead_route");
const eicherRoute = require("./api/eicher_API")
const defaultMst = require("./api/miscApi");
const employeeImport = require("./api/employeeImport"); 
const employeeReRunAPI = require("./api/employeeReRunAPI")
const AttendancePolicyAPI = require("./api/AttendancePolicyAPI");
const CEO_HRMS_DashboardAPI = require("./api/CEO_HRMS_DashboardAPI");
const dealerAPI = require("./api/dealerAPI");
const galaGPS_API = require("./api/GalaGPS_API");
const coAPI = require("./api/Co_LeaveAPI")
const SalaryLock = require('./api/BranchProcessConAPI')
const rpaRouter = require("./api/rpa");
const PMS = require("./api/PMS")

const errorLogger = require("./errorLogger");


const { apiModules } = require("./utils/apiModules");
const { PORT } = require("./config/envConfig");
const basicAuth = require("express-basic-auth");

const { sanitizeClientErrorMessage, sanitizeText } = require("./utils/securityRedactor");
const { closeAllPools, dbname } = require("./utils/dbconfig");

const port = PORT;
const app = express();
const cookieParser = require("cookie-parser");

app.use(cors({ origin: true }));
app.use(cookieParser());

// Enforce strict tight payload size limit on AI endpoints BEFORE global ERP 100MB parser
const AI_BODY_LIMIT = process.env.AI_REQUEST_BODY_LIMIT || "256kb";
app.use(["/ai", "/api/ai"], (req, res, next) => {
  if (/^\/image(?:\/|$)/i.test(req.path)) return next();
  return express.json({ limit: AI_BODY_LIMIT })(req, res, next);
});

app.use(bodyParser.json({ limit: "100mb" })); // Adjust the limit as needed
app.use(bodyParser.urlencoded({ limit: "100mb", extended: true })); // Adjust the limit as needed
app.use(express.urlencoded({ extended: false }));
app.use(logRequests);
// startServiceReminderCron();
// startMetaLeadCron();


app.use((req, res, next) => {
  const originalJson = res.json;

  res.json = function (data) {
    try {
      if (!res.locals.errorLogged) {

        if (data && (data.success == false || data.error || data.Status == false || data.status == false)) {
          res.locals.errorLogged = true;
          // const err = new Error(data.error || data.message || data.Message || "Unknown error");
          let err;

          if (data.err || data.error) {
            // 🔥 USE ORIGINAL ERROR OBJECT
            err = data.err || data.error;
          } else {
            err = new Error(data.error || data.message || data.Message || "Unknown error");
          }
          // ✅ ONLY LOG — NO RESPONSE
          errorLogger(err, req);
        }
      }
    } catch (e) {
      console.error("Logging wrapper failed:", e);
    }

    return originalJson.call(this, data);
  };

  next();
});

app.use("/meta", metaWebhookapi);
app.use("/bonvoice", metaWebhookapi);
app.use("/bonvoiceWebhook", metaWebhookapi);
const swaggerUser = String(process.env.SWAGGER_USER || "admin").trim();
const swaggerPassword = String(process.env.SWAGGER_PASSWORD || "").trim();

if (swaggerPassword) {
  apiModules.forEach((module) => {
    const filePath = path.join(__dirname, `swagger/${module}.json`);
    try {
      if (filesystem.existsSync(filePath)) {
        app.use(
          `/backend/api-docs/${module}`,
          basicAuth({
            users: { [swaggerUser]: swaggerPassword },
            challenge: true,
            unauthorizedResponse: "Unauthorized Access",
          }),
          swaggerUi.serve,
          (req, res, next) => {
            const swaggerDocument = require(filePath);
            swaggerUi.setup(swaggerDocument, {
              swaggerOptions: {
                url: `/backend/api-docs/${module}`,
                validatorUrl: null,
              },
            })(req, res, next);
          }
        );
      }
    } catch (error) {
      console.error("[swagger] Init error:", sanitizeText(error?.message || ""));
    }
  });
}

// Your other API routes
app.use((req, res, next) => {
  authenticateUser(req, res, next);
});

//APies
app.use("/", indexApi);
app.use("/branch", branch);
app.use("/users", user);
app.use("/demo-car-appointment", demoCarAppointment);
app.use("/check-schedular",demoCarSchedular)
app.use("/Crm", serviceReminder);
app.use("/service-appointment", serviceReminder);
app.use("/backend/service-appointment", serviceReminder);
app.use("/backend/Crm", serviceReminder);
app.use("/excel",excelrouter);
// app.use("/employee",faceData);
app.use("/employeeImport",employeeImport);
// app.use("/call",GetCallRecordings)
app.use("/ai/image", aiImageApi);
app.use("/api/ai/image", aiImageApi);
app.use("/ai", aiRoutes);
app.use("/api/ai", aiRoutes);
app.use("/lead", leadRoute);
app.use("/backend/lead", leadRoute);
app.use("/quotation", leadRoute);
app.use("/backend/quotation", leadRoute);
app.use("/eicher", eicherRoute);
app.use("/misc", defaultMst);
app.use("/attendance",employeeReRunAPI)
app.use("/admin",AttendancePolicyAPI)
app.use("/dashboards", CEO_HRMS_DashboardAPI);
app.use("/dealer", dealerAPI);
app.use("/galagps", galaGPS_API);
app.use("/backend/galagps", galaGPS_API);
app.use('/mobile',coAPI)
app.use('/SalaryLock', SalaryLock )
app.use('/ars', SalaryLock)
app.use('/admin',SalaryLock)
app.use('/hrmsreport',SalaryLock)
app.use("/api/rpa", rpaRouter);
app.use("/rpa", rpaRouter);
app.use("/backend/rpa", rpaRouter);
app.use('/pms',PMS)






app.all("*", async (req, res) => {
  res.status(401).send({
    Status: false,
    Message: "Invalid Request",
  });
});
app.use((err, req, res, next) => {
  const status = Number(err?.statusCode || err?.status) || 500;
  console.error(`🔥 Global Error (${status}):`, sanitizeText(err?.message || "Unknown error"));
  errorLogger(err, req);

  if (res.headersSent) {
    return next(err);
  }

  return res.status(status).json({
    success: false,
    message: sanitizeClientErrorMessage(err, status),
  });
});
// On local/dev startup: scan config-*.json bundles and merge into config.json
if (process.env.NODE_ENV !== 'production') {
  require('./utils/mergeConfigs').mergeAllBundles();
}

// Mem0 OSS Durable Outbox Recovery Worker
const { mem0MemoryService } = require("./routes/aiservice/services/memory/mem0");

function initMem0OutboxRecovery() {
  const getCompCode = () => {
    return String(
      process.env.GLOBAL_AI_COMPCODE ||
      process.env.DEFAULT_COMP_CODE ||
      process.env.DEFAULT_COMPCODE ||
      "AUTOVYN"
    ).trim();
  };

  const sweepOutbox = async () => {
    try {
      const comp = getCompCode();
      const defaultSeq = await dbname({ headers: { compcode: comp } }, comp);
      if (defaultSeq?.query) {
        const swept = await mem0MemoryService.processPendingOutboxJobs(defaultSeq, 15);
        if (swept > 0) {
          console.log(`🔄 [Mem0-OutboxRecovery] Swept and processed ${swept} pending background extraction jobs.`);
        }
      }
    } catch (_) {}
  };

  const purgeExpired = async () => {
    try {
      const comp = getCompCode();
      const defaultSeq = await dbname({ headers: { compcode: comp } }, comp);
      if (defaultSeq?.query) {
        await mem0MemoryService.purgeExpiredVectors({ batchSize: 100, sequelize: defaultSeq });
      } else {
        await mem0MemoryService.purgeExpiredVectors({ batchSize: 100 });
      }
    } catch (_) {}
  };

  // Immediate recovery shortly after server port binding
  setTimeout(sweepOutbox, 3000);
  setTimeout(purgeExpired, 10000);

  // Recurring 5-minute maintenance sweep
  const interval = setInterval(sweepOutbox, 5 * 60 * 1000);
  if (interval?.unref) interval.unref();

  // Recurring 30-minute vector TTL purge
  const purgeInterval = setInterval(purgeExpired, 30 * 60 * 1000);
  if (purgeInterval?.unref) purgeInterval.unref();
}

const server = app.listen(port, function (err) {
  if (err) {
    console.log("ERROR!", sanitizeText(err?.message || ""));
    return;
  }
  console.log(`server started on port ${port}`);
  initMem0OutboxRecovery();
});

const shutdownPoolsGracefully = async () => {
  try {
    await closeAllPools();
  } catch (_) {}
  if (server && typeof server.close === "function") {
    server.close(() => process.exit(0));
  } else {
    process.exit(0);
  }
};
process.on("SIGTERM", shutdownPoolsGracefully);
process.on("SIGINT", shutdownPoolsGracefully);
