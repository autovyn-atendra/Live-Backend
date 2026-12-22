const fs = require("fs");
const path = require("path");
const rpaModel = require("./rpa.model");
const excelService = require("./excel.service");
const playwrightService = require("./playwright.service");

/**
 * Scan local input folder, validate files, and queue jobs in MSSQL
 */
async function scanLocalFolderAndCreateJobs(options = {}) {
    const compCode = options.compCode || rpaModel.DEFAULT_COMP_CODE;

    const dirs = excelService.ensureRpaDirectories();
    console.log(`[RPA-SERVICE] Scanning local input directory: ${dirs.inputDir}`);

    const eligibleFiles = await excelService.listEligibleInputFiles();
    console.log(`[RPA-SERVICE] Found ${eligibleFiles.length} candidate .xlsx file(s) in input folder.`);

    const summary = {
        scannedFiles: eligibleFiles.length,
        createdJobs: 0,
        skippedDuplicates: 0,
        failedValidations: 0,
        unstableFilesSkipped: 0,
        jobs: [],
    };

    for (const item of eligibleFiles) {
        const { fileName, fullPath } = item;

        // 1. Verify file is completely written and not locked by another process
        const isStable = await excelService.isFileStable(fullPath);
        if (!isStable) {
            console.log(`[RPA-SERVICE] File '${fileName}' is not stable yet (still copying/writing). Skipping for next cycle.`);
            summary.unstableFilesSkipped++;
            continue;
        }

        // 2. Claim file: Atomically move from input/ to processing/
        let claimed = null;
        try {
            claimed = await excelService.claimInputFile(fullPath);
            console.log(`[RPA-SERVICE] Claimed file '${fileName}' -> Moved to: ${claimed.processingPath}`);
        } catch (claimErr) {
            console.error(`[RPA-SERVICE] Failed to claim file '${fileName}':`, claimErr.message);
            continue;
        }

        // 3. Compute SHA-256 hash for duplicate prevention
        let fileHash = null;
        let fileStat = null;
        try {
            fileHash = excelService.computeHash(claimed.processingPath);
            fileStat = await fs.promises.stat(claimed.processingPath);
        } catch (hashErr) {
            console.error(`[RPA-SERVICE] Failed to compute hash for '${fileName}':`, hashErr.message);
            await excelService.moveToFailed(claimed.processingPath, fileName);
            continue;
        }

        // 4. Duplicate prevention check against database
        const existingJob = await rpaModel.findJobByFileHash(fileHash, compCode);
        if (existingJob) {
            console.warn(
                `[RPA-SERVICE] Duplicate file detected: '${fileName}' has identical hash to Job #${existingJob.Job_Id} (Status: ${existingJob.Status}). Moving to failed.`
            );
            const failedDest = await excelService.moveToFailed(claimed.processingPath, fileName);

            const dupJob = await rpaModel.createJob(
                {
                    fileName,
                    filePath: failedDest,
                    fileSizeBytes: fileStat.size,
                    fileHash,
                    status: "FAILED_DUPLICATE",
                    errorDetails: `Duplicate file content. Identical hash to existing Job #${existingJob.Job_Id} (${existingJob.Attachment_Name}).`,
                    senderEmail: "LOCAL_FOLDER",
                    emailSubject: "Duplicate Local File",
                },
                compCode
            );

            await rpaModel.logJobEvent(
                dupJob.Job_Id,
                "DUPLICATE_DETECTED",
                `File hash matches existing Job #${existingJob.Job_Id}. Moved to failed directory.`,
                { existingJobId: existingJob.Job_Id },
                compCode
            );

            summary.skippedDuplicates++;
            summary.jobs.push(dupJob);
            continue;
        }

        // 5. Validate Excel spreadsheet structure, headers, and required columns
        const validation = await excelService.validateExcelFile(claimed.processingPath);

        if (!validation.valid) {
            console.error(`[RPA-SERVICE] Validation failed for '${fileName}': ${validation.error}`);
            const failedDest = await excelService.moveToFailed(claimed.processingPath, fileName);

            const failedJob = await rpaModel.createJob(
                {
                    fileName,
                    filePath: failedDest,
                    fileSizeBytes: fileStat.size,
                    fileHash,
                    status: "FAILED_VALIDATION",
                    errorDetails: validation.error,
                    senderEmail: "LOCAL_FOLDER",
                    emailSubject: "Local Folder Validation Failure",
                },
                compCode
            );

            await rpaModel.logJobEvent(
                failedJob.Job_Id,
                "VALIDATION_FAILED",
                `Validation failed: ${validation.error}. File moved to failed directory.`,
                { validation },
                compCode
            );

            summary.failedValidations++;
            summary.jobs.push(failedJob);
            continue;
        }

        // 6. Valid file -> Create job in READY_FOR_UPLOAD status
        const validJob = await rpaModel.createJob(
            {
                fileName,
                filePath: claimed.processingPath,
                fileSizeBytes: fileStat.size,
                fileHash,
                status: "READY_FOR_UPLOAD",
                resultDetails: JSON.stringify({
                    sheets: validation.metadata.sheetNames,
                    rows: validation.metadata.totalRows,
                    headers: validation.metadata.headers,
                }),
                senderEmail: "LOCAL_FOLDER",
                emailSubject: "Local Folder Ingestion",
            },
            compCode
        );

        await rpaModel.logJobEvent(
            validJob.Job_Id,
            "VALIDATION_PASSED",
            `File passed all checks (${validation.metadata.totalRows} rows). Ready for ERP upload.`,
            { metadata: validation.metadata },
            compCode
        );

        summary.createdJobs++;
        summary.jobs.push(validJob);
    }

    console.log(
        `[RPA-SERVICE] Folder scan complete. Eligible: ${summary.scannedFiles}, Created: ${summary.createdJobs}, Duplicates: ${summary.skippedDuplicates}, Failed Validation: ${summary.failedValidations}, Unstable Skipped: ${summary.unstableFilesSkipped}`
    );

    return summary;
}

/**
 * Execute automated upload for a specific job record
 */
async function processJob(jobId, compCode = rpaModel.DEFAULT_COMP_CODE, workerId = null) {
    const startTime = Date.now();
    // 1. Atomically acquire lock on job (transitions READY_FOR_UPLOAD -> UPLOADING)
    const job = await rpaModel.acquireJobForProcessing(jobId, compCode, workerId);
    if (!job) {
        throw new Error(`[RPA-SERVICE] Cannot acquire Job #${jobId}. Either it does not exist, is already running, or has exceeded max attempts.`);
    }

    // =========================================================================
    // WORKFLOW A: VYNFINANCE DESKTOP AUTOMATION (Case 2: Linux -> Windows Worker)
    // =========================================================================
    if (job.Job_Type === "VYNFINANCE_DESKTOP") {
        const vynfinanceService = require("./vynfinance.service");
        await rpaModel.logJobEvent(
            job.Job_Id,
            "EXECUTION_STARTED",
            `Attempt #${job.Attempt_Count}: Claimed by Windows Worker (${workerId || "local"}). Preparing VYNFINANCE Remote Desktop automation...`,
            { workerId },
            compCode
        );

        let meta = {};
        try {
            meta = JSON.parse(job.Result_Details || "{}");
        } catch (_) {}

        try {
            // Find server config from Database Vault (dbo.RPA_Vynfinance_Servers)
            const allServers = await rpaModel.getVynfinanceServers(compCode);
            let targetServer = null;

            if (job.Server_Id) {
                targetServer = (allServers || []).find((s) => s.id === job.Server_Id);
            }
            if (!targetServer && job.Attachment_Name) {
                const cleanName = job.Attachment_Name.toLowerCase().replace(/\.rdp$/i, "");
                targetServer = (allServers || []).find((s) =>
                    (s.shortcut_name && s.shortcut_name.toLowerCase().includes(cleanName)) ||
                    (s.server_name && s.server_name.toLowerCase().includes(cleanName))
                );
            }

            if (!targetServer) {
                throw new Error(`Server configuration not found in dbo.RPA_Vynfinance_Servers for Job #${job.Job_Id} (Server ID: ${job.Server_Id}, Shortcut: ${job.Attachment_Name}).`);
            }

            console.log(`[RPA-SERVICE] Windows Worker executing VYNFINANCE for Server #${targetServer.id} ('${targetServer.server_name}')...`);

            const autoResult = await vynfinanceService.runVynfinanceAutomation({
                username: targetServer.app_username,
                password: targetServer.app_password,
                rdpUsername: targetServer.rdp_username,
                rdpPassword: targetServer.rdp_password,
                serverIp: targetServer.server_ip,
                shortcut: targetServer.shortcut_name || job.Attachment_Name,
                dateFrom: meta.dateFrom || "",
                dateUpto: meta.dateUpto || "",
                submitButton: meta.submitButton || targetServer.submit_action || "email",
                action: meta.action || "full",
                workerId: workerId || job.Worker_Id,
                jobId: job.Job_Id,
            });

            const durationMs = Date.now() - startTime;
            const isSuccess = !!autoResult.success;
            // The confirm "Yes" was clicked: the mail may already be out, so a failed run must never be retried
            const emailPossiblySent = !isSuccess && !!autoResult.emailSubmitted;

            // Update job status in dbo.RPA_Jobs
            await rpaModel.updateJobStatus(
                job.Job_Id,
                {
                    status: isSuccess ? "COMPLETED" : "FAILED",
                    completedAt: new Date().toISOString(),
                    durationMs,
                    workerId: workerId || job.Worker_Id,
                    resultDetails: JSON.stringify(autoResult),
                    errorDetails: isSuccess ? null : emailPossiblySent ? `EMAIL_POSSIBLY_SENT - not retried: ${autoResult.message}` : autoResult.message,
                },
                compCode
            );
            if (emailPossiblySent) {
                const sequelize = await rpaModel.getSequelize(compCode);
                await sequelize.query("UPDATE dbo.RPA_Jobs SET Attempt_Count = Max_Attempts, Updated_At = SYSUTCDATETIME() WHERE Job_Id = :jobId", {
                    replacements: { jobId: job.Job_Id },
                });
                console.warn(`[RPA-SERVICE] Job #${job.Job_Id}: EMAIL_POSSIBLY_SENT - Attempt_Count set to Max_Attempts, job will not be retried.`);
            }

            // Update server status in dbo.RPA_Vynfinance_Servers
            await rpaModel.updateVynfinanceServerRunStatus(
                targetServer.id,
                isSuccess ? "SUCCESS" : "FAILED",
                autoResult.message,
                compCode
            );

            await rpaModel.logJobEvent(
                job.Job_Id,
                isSuccess ? "EXECUTION_SUCCESS" : "EXECUTION_FAILED",
                `VYNFINANCE Remote Desktop automation ${isSuccess ? "completed successfully" : "failed"}: ${autoResult.message} (${durationMs}ms)`,
                { autoResult, durationMs },
                compCode
            );

            return {
                success: isSuccess,
                jobId: job.Job_Id,
                status: isSuccess ? "COMPLETED" : "FAILED",
                message: autoResult.message,
                durationMs,
            };
        } catch (vynErr) {
            const durationMs = Date.now() - startTime;
            console.error(`[RPA-SERVICE] Error executing VYNFINANCE Job #${job.Job_Id}:`, vynErr.message);

            await rpaModel.updateJobStatus(
                job.Job_Id,
                {
                    status: "FAILED",
                    completedAt: new Date().toISOString(),
                    durationMs,
                    workerId: workerId || job.Worker_Id,
                    errorDetails: vynErr.message,
                },
                compCode
            );

            if (job.Server_Id) {
                await rpaModel.updateVynfinanceServerRunStatus(job.Server_Id, "FAILED", vynErr.message, compCode);
            }

            await rpaModel.logJobEvent(
                job.Job_Id,
                "EXECUTION_FAILED",
                `VYNFINANCE execution encountered fatal error: ${vynErr.message} (${durationMs}ms)`,
                { error: vynErr.message, durationMs },
                compCode
            );

            return {
                success: false,
                jobId: job.Job_Id,
                status: "FAILED",
                error: vynErr.message,
                durationMs,
            };
        }
    }

    // =========================================================================
    // WORKFLOW B: EXCEL IMPORT AUTOMATION (Playwright Browser Pipeline)
    // =========================================================================
    await rpaModel.logJobEvent(job.Job_Id, "EXECUTION_STARTED", `Attempt #${job.Attempt_Count}: Initiating automated Playwright upload to ERP...`, { workerId }, compCode);

    try {
        // 2. Perform Playwright automation upload
        const uploadResult = await playwrightService.uploadExcelToErp(job.File_Path, { compCode });
        const durationMs = Date.now() - startTime;

        // 3. Move file from processing/ to processed/
        let processedPath = job.File_Path;
        try {
            processedPath = await excelService.moveToProcessed(job.File_Path, job.Attachment_Name);
        } catch (moveErr) {
            console.error(`[RPA-SERVICE] Failed to move file to processed directory:`, moveErr.message);
        }

        // 4. Mark job as COMPLETED in MSSQL
        const completedJob = await rpaModel.updateJobStatus(
            job.Job_Id,
            {
                status: "COMPLETED",
                filePath: processedPath,
                completedAt: new Date().toISOString(),
                durationMs,
                workerId: workerId || job.Worker_Id,
                resultDetails: JSON.stringify(uploadResult),
                errorDetails: null,
            },
            compCode
        );

        await rpaModel.logJobEvent(
            job.Job_Id,
            "UPLOAD_SUCCESS",
            `ERP upload verified successfully: ${uploadResult.message}. File moved to processed folder (${durationMs}ms).`,
            { uploadResult, processedPath, durationMs },
            compCode
        );

        return {
            success: true,
            jobId: job.Job_Id,
            status: "COMPLETED",
            message: uploadResult.message,
            processedPath,
            durationMs,
        };
    } catch (err) {
        const durationMs = Date.now() - startTime;
        console.error(`[RPA-SERVICE] Error executing Job #${job.Job_Id}:`, err.message);

        // Move file from processing/ to failed/
        let failedPath = job.File_Path;
        try {
            failedPath = await excelService.moveToFailed(job.File_Path, job.Attachment_Name);
        } catch (moveErr) {
            console.error(`[RPA-SERVICE] Failed to move file to failed directory:`, moveErr.message);
        }

        // Update job status to FAILED in MSSQL
        await rpaModel.updateJobStatus(
            job.Job_Id,
            {
                status: "FAILED",
                filePath: failedPath,
                completedAt: new Date().toISOString(),
                durationMs,
                workerId: workerId || job.Worker_Id,
                errorDetails: err.message,
            },
            compCode
        );

        await rpaModel.logJobEvent(
            job.Job_Id,
            "UPLOAD_FAILED",
            `Upload attempt #${job.Attempt_Count} failed: ${err.message}. File moved to failed folder (${durationMs}ms).`,
            { error: err.message, failedPath, durationMs },
            compCode
        );

        return {
            success: false,
            jobId: job.Job_Id,
            status: "FAILED",
            error: err.message,
            failedPath,
            durationMs,
        };
    }
}

/**
 * Retry a failed job safely without re-downloading or creating duplicate jobs
 */
async function retryJob(jobId, compCode = rpaModel.DEFAULT_COMP_CODE) {
    const job = await rpaModel.getJobById(jobId, compCode);
    if (!job) {
        throw new Error(`[RPA-SERVICE] Job #${jobId} not found.`);
    }

    if (!["FAILED", "FAILED_VALIDATION", "FAILED_DUPLICATE"].includes(job.Status)) {
        throw new Error(`[RPA-SERVICE] Only FAILED or FAILED_VALIDATION jobs can be retried. Current status is: ${job.Status}`);
    }

    if (!fs.existsSync(job.File_Path)) {
        throw new Error(`[RPA-SERVICE] Target file no longer exists on disk at: ${job.File_Path}. Cannot retry.`);
    }

    // Reclaim file back to processing/
    const processingPath = await excelService.reclaimFailedForRetry(job.File_Path, job.Attachment_Name);

    // Re-validate the file
    const validation = await excelService.validateExcelFile(processingPath);
    if (!validation.valid) {
        // Move back to failed
        const failedBack = await excelService.moveToFailed(processingPath, job.Attachment_Name);
        await rpaModel.updateJobStatus(job.Job_Id, { filePath: failedBack, errorDetails: validation.error }, compCode);
        throw new Error(`[RPA-SERVICE] Re-validation failed: ${validation.error}`);
    }

    // Reset status to READY_FOR_UPLOAD and update path
    await rpaModel.updateJobStatus(
        job.Job_Id,
        {
            status: "READY_FOR_UPLOAD",
            filePath: processingPath,
            errorDetails: null,
        },
        compCode
    );

    await rpaModel.logJobEvent(job.Job_Id, "JOB_RETRY_REQUESTED", "Job retry requested. Reclaimed file to processing directory and reset status to READY_FOR_UPLOAD.", null, compCode);

    // Trigger execution
    return processJob(job.Job_Id, compCode);
}

/**
 * List jobs with pagination and filters
 */
async function listJobs(filters = {}, compCode = rpaModel.DEFAULT_COMP_CODE) {
    return rpaModel.getJobs(filters, compCode);
}

/**
 * Get single job details with audit logs
 */
async function getJobDetails(jobId, compCode = rpaModel.DEFAULT_COMP_CODE) {
    const job = await rpaModel.getJobById(jobId, compCode);
    if (!job) {
        return null;
    }
    const logs = await rpaModel.getJobLogs(jobId, compCode);
    return { ...job, logs };
}

/**
 * Comprehensive health status of RPA subsystem
 */
async function getHealthStatus(compCode = rpaModel.DEFAULT_COMP_CODE) {
    const dbCheck = await rpaModel.checkDbHealth(compCode);
    const playwrightCheck = await playwrightService.testPlaywrightAvailability();

    // Check directories
    const dirs = excelService.getDirectories();
    const directoryStatus = {};
    for (const [key, dirPath] of Object.entries(dirs)) {
        try {
            const exists = fs.existsSync(dirPath);
            let fileCount = 0;
            if (exists) {
                fileCount = (await fs.promises.readdir(dirPath)).length;
            }
            directoryStatus[key] = {
                path: dirPath,
                exists,
                fileCount,
            };
        } catch (dirErr) {
            directoryStatus[key] = {
                path: dirPath,
                exists: false,
                error: dirErr.message,
            };
        }
    }

    let jobCounts = {};
    if (dbCheck.ok) {
        try {
            const { rows } = await rpaModel.getJobs({ limit: 1000 }, compCode);
            jobCounts = rows.reduce((acc, row) => {
                acc[row.Status] = (acc[row.Status] || 0) + 1;
                return acc;
            }, {});
        } catch (_) {}
    }

    return {
        module: "Autovyn ERP Local-Folder RPA",
        workflow: "Local Folder Excel Ingestion (No Outlook/Graph Required)",
        timestamp: new Date().toISOString(),
        database: dbCheck,
        directories: directoryStatus,
        playwright: playwrightCheck,
        jobCounts,
    };
}

module.exports = {
    scanLocalFolderAndCreateJobs,
    processJob,
    retryJob,
    listJobs,
    getJobDetails,
    getHealthStatus,
};
