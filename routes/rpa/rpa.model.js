const { QueryTypes } = require("sequelize");
const { dbname } = require("../../utils/dbconfig");

const DEFAULT_COMP_CODE = process.env.RPA_COMP_CODE;

/**
 * Get sequelize instance safely for RPA queries
 */
async function getSequelize(compCode = DEFAULT_COMP_CODE) {
    const activeComp = compCode || DEFAULT_COMP_CODE;
    const reqMock = {
        headers: { compcode: activeComp, name: "RPA_MODULE" },
        query: "",
        logQuery: () => {},
    };
    const sequelize = await dbname(reqMock, activeComp);
    if (!sequelize) {
        throw new Error(`[RPA-MODEL] Failed to connect to MSSQL database for company: ${activeComp}`);
    }
    return sequelize;
}

/**
 * Ensure RPA tables exist in target database
 */
async function ensureTablesExist(compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const createJobsTableSql = `
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Jobs' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Jobs (
                Job_Id BIGINT IDENTITY(1,1) NOT NULL,
                Comp_Code VARCHAR(20) NOT NULL DEFAULT 'devteam',
                Message_Id NVARCHAR(255) NOT NULL,
                Attachment_Id NVARCHAR(255) NULL,
                Sender_Email NVARCHAR(255) NOT NULL DEFAULT 'LOCAL_FOLDER',
                Email_Subject NVARCHAR(500) NULL,
                Attachment_Name NVARCHAR(255) NOT NULL,
                File_Path NVARCHAR(500) NOT NULL,
                File_Size_Bytes BIGINT NULL,
                File_Hash NVARCHAR(64) NULL,
                Status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
                Attempt_Count INT NOT NULL DEFAULT 0,
                Max_Attempts INT NOT NULL DEFAULT 3,
                Started_At DATETIME2 NULL,
                Completed_At DATETIME2 NULL,
                Error_Details NVARCHAR(MAX) NULL,
                Result_Details NVARCHAR(MAX) NULL,
                Created_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                Updated_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                CONSTRAINT PK_RPA_Jobs PRIMARY KEY CLUSTERED (Job_Id ASC),
                CONSTRAINT UQ_RPA_Jobs_Msg_Att UNIQUE (Message_Id, Attachment_Name)
            );
            CREATE NONCLUSTERED INDEX IX_RPA_Jobs_Status ON dbo.RPA_Jobs(Status, Comp_Code);
            CREATE NONCLUSTERED INDEX IX_RPA_Jobs_Created_At ON dbo.RPA_Jobs(Created_At DESC);
            CREATE NONCLUSTERED INDEX IX_RPA_Jobs_File_Hash ON dbo.RPA_Jobs(File_Hash);
        END;

        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Job_Logs' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Job_Logs (
                Log_Id BIGINT IDENTITY(1,1) NOT NULL,
                Job_Id BIGINT NOT NULL,
                Event_Type VARCHAR(50) NOT NULL,
                Message NVARCHAR(MAX) NOT NULL,
                Details NVARCHAR(MAX) NULL,
                Created_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                CONSTRAINT PK_RPA_Job_Logs PRIMARY KEY CLUSTERED (Log_Id ASC),
                CONSTRAINT FK_RPA_Job_Logs_Job_Id FOREIGN KEY (Job_Id) 
                    REFERENCES dbo.RPA_Jobs(Job_Id) ON DELETE CASCADE
            );
            CREATE NONCLUSTERED INDEX IX_RPA_Job_Logs_Job_Id ON dbo.RPA_Job_Logs(Job_Id, Created_At DESC);
        END;

        -- Ensure modern queue lease and unified audit columns exist in dbo.RPA_Jobs
        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Jobs') AND name = 'Job_Type')
            ALTER TABLE dbo.RPA_Jobs ADD Job_Type VARCHAR(50) NOT NULL DEFAULT 'EXCEL_IMPORT';

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Jobs') AND name = 'Server_Id')
            ALTER TABLE dbo.RPA_Jobs ADD Server_Id INT NULL;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Jobs') AND name = 'Worker_Id')
            ALTER TABLE dbo.RPA_Jobs ADD Worker_Id NVARCHAR(100) NULL;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Jobs') AND name = 'Lock_Time')
            ALTER TABLE dbo.RPA_Jobs ADD Lock_Time DATETIME2 NULL;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Jobs') AND name = 'Heartbeat_At')
            ALTER TABLE dbo.RPA_Jobs ADD Heartbeat_At DATETIME2 NULL;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Jobs') AND name = 'Duration_Ms')
            ALTER TABLE dbo.RPA_Jobs ADD Duration_Ms BIGINT NULL;
    `;
    await sequelize.query(createJobsTableSql);
    return true;
}

/**
 * Find job by file hash to prevent duplicate uploads
 */
async function findJobByFileHash(fileHash, compCode = DEFAULT_COMP_CODE) {
    if (!fileHash) return null;
    const sequelize = await getSequelize(compCode);
    const sql = `
        SELECT TOP 1 *
        FROM dbo.RPA_Jobs
        WHERE File_Hash = :fileHash
          AND Status IN ('COMPLETED', 'READY_FOR_UPLOAD', 'UPLOADING')
        ORDER BY Job_Id DESC
    `;
    const results = await sequelize.query(sql, {
        replacements: { fileHash },
        type: QueryTypes.SELECT,
    });
    return results && results.length > 0 ? results[0] : null;
}

/**
 * Find existing job by Message_Id and Attachment_Name
 */
async function findJobByMessageAndAttachment(messageId, attachmentName, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        SELECT TOP 1 *
        FROM dbo.RPA_Jobs
        WHERE Message_Id = :messageId AND Attachment_Name = :attachmentName
    `;
    const results = await sequelize.query(sql, {
        replacements: { messageId, attachmentName },
        type: QueryTypes.SELECT,
    });
    return results && results.length > 0 ? results[0] : null;
}

/**
 * Create a new RPA job record
 */
async function createJob(jobData, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    await ensureTablesExist(compCode);

    const messageId = jobData.messageId || `FILE_${(jobData.fileHash || "HASH").slice(0, 16)}_${Date.now()}`;
    const attachmentName = jobData.attachmentName || jobData.fileName || "unnamed.xlsx";
    const senderEmail = jobData.senderEmail || "LOCAL_FOLDER";

    const sql = `
        INSERT INTO dbo.RPA_Jobs (
            Comp_Code,
            Message_Id,
            Attachment_Id,
            Sender_Email,
            Email_Subject,
            Attachment_Name,
            File_Path,
            File_Size_Bytes,
            File_Hash,
            Status,
            Job_Type,
            Server_Id,
            Worker_Id,
            Attempt_Count,
            Max_Attempts,
            Error_Details,
            Result_Details,
            Created_At,
            Updated_At
        )
        OUTPUT INSERTED.Job_Id, INSERTED.Status, INSERTED.Created_At
        VALUES (
            :compCode,
            :messageId,
            :attachmentId,
            :senderEmail,
            :emailSubject,
            :attachmentName,
            :filePath,
            :fileSizeBytes,
            :fileHash,
            :status,
            :jobType,
            :serverId,
            :workerId,
            :attemptCount,
            :maxAttempts,
            :errorDetails,
            :resultDetails,
            SYSUTCDATETIME(),
            SYSUTCDATETIME()
        )
    `;

    const replacements = {
        compCode: compCode || DEFAULT_COMP_CODE,
        messageId: messageId || null,
        attachmentId: jobData.attachmentId || null,
        senderEmail: senderEmail || null,
        emailSubject: jobData.emailSubject || "Local Folder Ingestion",
        attachmentName: attachmentName || null,
        filePath: jobData.filePath || null,
        fileSizeBytes: jobData.fileSizeBytes || null,
        fileHash: jobData.fileHash || null,
        status: jobData.status || "READY_FOR_UPLOAD",
        jobType: jobData.jobType || "EXCEL_IMPORT",
        serverId: jobData.serverId || null,
        workerId: jobData.workerId || null,
        attemptCount: jobData.attemptCount || 0,
        maxAttempts: jobData.maxAttempts || 3,
        errorDetails: jobData.errorDetails || null,
        resultDetails: jobData.resultDetails || null,
    };

    const [result] = await sequelize.query(sql, { replacements, type: QueryTypes.INSERT });
    const insertedId = result?.[0]?.Job_Id || (Array.isArray(result) ? result[0]?.Job_Id : result);
    return getJobById(insertedId, compCode);
}

/**
 * Get job by ID
 */
async function getJobById(jobId, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        SELECT TOP 1 *
        FROM dbo.RPA_Jobs
        WHERE Job_Id = :jobId
    `;
    const results = await sequelize.query(sql, {
        replacements: { jobId },
        type: QueryTypes.SELECT,
    });
    return results && results.length > 0 ? results[0] : null;
}

/**
 * Get jobs with pagination and filter criteria
 */
async function getJobs({ status, search, limit = 20, offset = 0 }, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    await ensureTablesExist(compCode);

    let whereClause = "WHERE 1=1";
    const replacements = { limit: parseInt(limit, 10), offset: parseInt(offset, 10) };

    if (status) {
        whereClause += " AND Status = :status";
        replacements.status = status;
    }
    if (search) {
        whereClause += " AND (Attachment_Name LIKE :search OR File_Hash LIKE :search OR Email_Subject LIKE :search)";
        replacements.search = `%${search}%`;
    }

    const countSql = `
        SELECT COUNT(*) AS total
        FROM dbo.RPA_Jobs
        ${whereClause}
    `;
    const [countResult] = await sequelize.query(countSql, { replacements, type: QueryTypes.SELECT });
    const total = countResult?.total || 0;

    const dataSql = `
        SELECT *
        FROM dbo.RPA_Jobs
        ${whereClause}
        ORDER BY Job_Id DESC
        OFFSET :offset ROWS
        FETCH NEXT :limit ROWS ONLY
    `;
    const rows = await sequelize.query(dataSql, { replacements, type: QueryTypes.SELECT });

    return { total, rows, limit: parseInt(limit, 10), offset: parseInt(offset, 10) };
}

/**
 * Atomically claim the next eligible pending job for a specific worker.
 * Uses SQL Server UPDLOCK and READPAST to prevent duplicate processing by concurrent workers.
 */
async function claimNextJob(workerId = "worker-default", lockTimeoutSeconds = 600, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    await ensureTablesExist(compCode);

    // Desktop (RemoteApp) jobs are claimed only by a machine whose desktop driver is windows or linux (RPA_DESKTOP_DRIVER)
    const desktopOff = require("./desktopDriver").getDesktopDriver() === "off";
    const platformFilter = desktopOff ? "AND (Job_Type IS NULL OR Job_Type != 'VYNFINANCE_DESKTOP')" : "";

    const sql = `
        WITH NextJob AS (
            SELECT TOP 1 *
            FROM dbo.RPA_Jobs WITH (UPDLOCK, READPAST)
            WHERE (Status IN ('READY_FOR_UPLOAD', 'PENDING')
               OR (Status = 'UPLOADING' AND Heartbeat_At < DATEADD(SECOND, 0 - :lockTimeoutSeconds, SYSUTCDATETIME()) AND Attempt_Count < Max_Attempts))
               ${platformFilter}
            ORDER BY Created_At ASC
        )
        UPDATE NextJob
        SET Status = 'UPLOADING',
            Worker_Id = :workerId,
            Lock_Time = SYSUTCDATETIME(),
            Heartbeat_At = SYSUTCDATETIME(),
            Started_At = COALESCE(Started_At, SYSUTCDATETIME()),
            Attempt_Count = Attempt_Count + 1,
            Updated_At = SYSUTCDATETIME()
        OUTPUT INSERTED.*;
    `;

    const result = await sequelize.query(sql, {
        replacements: { workerId, lockTimeoutSeconds },
        type: QueryTypes.UPDATE,
    });

    return result?.[0]?.[0] || (Array.isArray(result[0]) ? result[0][0] : null) || null;
}

/**
 * Update worker heartbeat for a currently executing job
 */
async function updateJobHeartbeat(jobId, workerId = null, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        UPDATE dbo.RPA_Jobs
        SET Heartbeat_At = SYSUTCDATETIME(),
            Updated_At = SYSUTCDATETIME()
        WHERE Job_Id = :jobId
          AND Status = 'UPLOADING'
          AND (Worker_Id = :workerId OR :workerId IS NULL)
    `;
    await sequelize.query(sql, { replacements: { jobId, workerId: workerId || null } });
    return true;
}

/**
 * Recover stale or abandoned jobs that were locked by a crashed worker
 */
async function recoverStaleJobs(staleMinutes = 10, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    await ensureTablesExist(compCode);

    const sql = `
        UPDATE dbo.RPA_Jobs
        SET Status = CASE 
                        WHEN Attempt_Count >= Max_Attempts THEN 'FAILED'
                        ELSE 'READY_FOR_UPLOAD'
                     END,
            Error_Details = CONCAT(COALESCE(Error_Details, ''), ' [STALE_RECOVERED: Worker heartbeat lost]'),
            Worker_Id = NULL,
            Lock_Time = NULL,
            Heartbeat_At = NULL,
            Updated_At = SYSUTCDATETIME()
        OUTPUT INSERTED.Job_Id, INSERTED.Status, INSERTED.Attempt_Count
        WHERE Status = 'UPLOADING'
          AND (Heartbeat_At IS NULL OR Heartbeat_At < DATEADD(MINUTE, 0 - :staleMinutes, SYSUTCDATETIME()))
    `;

    const recovered = await sequelize.query(sql, {
        replacements: { staleMinutes },
        type: QueryTypes.SELECT,
    });
    return recovered || [];
}

/**
 * Acquire exclusive lock for desktop automation (prevents multiple RDP tasks on the same screen)
 */
async function acquireDesktopLock(lockName = "AUTOVYN_DESKTOP_RPA", workerId = "default", ttlSeconds = 1200, compCode = DEFAULT_COMP_CODE) {
    await ensureRpaConfigTable(compCode);
    const sequelize = await getSequelize(compCode);
    const lockKey = `LOCK_${lockName}`;

    const sql = `
        DECLARE @now DATETIME2 = SYSUTCDATETIME();
        DECLARE @existingValue NVARCHAR(MAX);
        DECLARE @updatedAt DATETIME2;

        SELECT @existingValue = Config_Value, @updatedAt = Updated_At
        FROM dbo.RPA_Config WITH (UPDLOCK)
        WHERE Config_Key = :lockKey;

        IF @existingValue IS NULL OR @updatedAt < DATEADD(SECOND, 0 - :ttlSeconds, @now)
        BEGIN
            IF @existingValue IS NULL
                INSERT INTO dbo.RPA_Config (Config_Key, Config_Value, Description, Updated_At)
                VALUES (:lockKey, :workerId, 'Desktop RPA Mutex Lock', @now);
            ELSE
                UPDATE dbo.RPA_Config
                SET Config_Value = :workerId, Updated_At = @now
                WHERE Config_Key = :lockKey;

            SELECT 1 AS Acquired;
        END
        ELSE IF @existingValue = :workerId
        BEGIN
            UPDATE dbo.RPA_Config SET Updated_At = @now WHERE Config_Key = :lockKey;
            SELECT 1 AS Acquired;
        END
        ELSE
        BEGIN
            SELECT 0 AS Acquired;
        END;
    `;

    const res = await sequelize.query(sql, {
        replacements: { lockKey, workerId, ttlSeconds },
        type: QueryTypes.SELECT,
    });

    return Boolean(res?.[0]?.Acquired === 1);
}

/**
 * Release exclusive lock for desktop automation
 */
async function releaseDesktopLock(lockName = "AUTOVYN_DESKTOP_RPA", workerId = "default", compCode = DEFAULT_COMP_CODE) {
    try {
        await ensureRpaConfigTable(compCode);
        const sequelize = await getSequelize(compCode);
        const lockKey = `LOCK_${lockName}`;
        const sql = `
            DELETE FROM dbo.RPA_Config
            WHERE Config_Key = :lockKey
              AND (Config_Value = :workerId OR :workerId IS NULL)
        `;
        await sequelize.query(sql, { replacements: { lockKey, workerId } });
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Atomically lock a job for processing to prevent duplicate or overlapping executions
 */
async function acquireJobForProcessing(jobId, compCode = DEFAULT_COMP_CODE, workerId = null) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        UPDATE dbo.RPA_Jobs
        SET Status = 'UPLOADING',
            Worker_Id = COALESCE(:workerId, Worker_Id),
            Lock_Time = SYSUTCDATETIME(),
            Heartbeat_At = SYSUTCDATETIME(),
            Started_At = COALESCE(Started_At, SYSUTCDATETIME()),
            Attempt_Count = CASE WHEN Status = 'UPLOADING' THEN Attempt_Count ELSE Attempt_Count + 1 END,
            Updated_At = SYSUTCDATETIME()
        OUTPUT INSERTED.*
        WHERE Job_Id = :jobId
          AND (
              Status IN ('READY_FOR_UPLOAD', 'FAILED', 'PENDING')
              OR (Status = 'UPLOADING' AND (Worker_Id = :workerId OR Worker_Id IS NULL OR :workerId IS NULL))
          )
          AND Attempt_Count <= Max_Attempts
    `;
    const updated = await sequelize.query(sql, {
        replacements: { jobId, workerId: workerId || null },
        type: QueryTypes.UPDATE,
    });

    const job = updated?.[0]?.[0] || (Array.isArray(updated[0]) ? updated[0][0] : null);
    return job;
}

/**
 * Update job record status and details
 */
async function updateJobStatus(jobId, updates, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const setClauses = ["Updated_At = SYSUTCDATETIME()"];
    const replacements = { jobId };

    if (updates.status !== undefined) {
        setClauses.push("Status = :status");
        replacements.status = updates.status;
    }
    if (updates.filePath !== undefined) {
        setClauses.push("File_Path = :filePath");
        replacements.filePath = updates.filePath;
    }
    if (updates.completedAt !== undefined) {
        setClauses.push("Completed_At = :completedAt");
        replacements.completedAt = updates.completedAt;
    }
    if (updates.durationMs !== undefined) {
        setClauses.push("Duration_Ms = :durationMs");
        replacements.durationMs = updates.durationMs;
    }
    if (updates.workerId !== undefined) {
        setClauses.push("Worker_Id = :workerId");
        replacements.workerId = updates.workerId;
    }
    if (updates.errorDetails !== undefined) {
        setClauses.push("Error_Details = :errorDetails");
        replacements.errorDetails = updates.errorDetails ? String(updates.errorDetails).slice(0, 4000) : null;
    }
    if (updates.resultDetails !== undefined) {
        setClauses.push("Result_Details = :resultDetails");
        replacements.resultDetails = updates.resultDetails ? String(updates.resultDetails).slice(0, 4000) : null;
    }

    const sql = `
        UPDATE dbo.RPA_Jobs
        SET ${setClauses.join(", ")}
        OUTPUT INSERTED.*
        WHERE Job_Id = :jobId
    `;

    const result = await sequelize.query(sql, { replacements, type: QueryTypes.UPDATE });
    return result?.[0]?.[0] || getJobById(jobId, compCode);
}

/**
 * Log an audit event for a job
 */
async function logJobEvent(jobId, eventType, message, details = null, compCode = DEFAULT_COMP_CODE) {
    try {
        const sequelize = await getSequelize(compCode);
        const sql = `
            INSERT INTO dbo.RPA_Job_Logs (Job_Id, Event_Type, Message, Details, Created_At)
            VALUES (:jobId, :eventType, :message, :details, SYSUTCDATETIME())
        `;
        await sequelize.query(sql, {
            replacements: {
                jobId,
                eventType,
                message: String(message).slice(0, 1000),
                details: details ? (typeof details === "string" ? details : JSON.stringify(details)).slice(0, 4000) : null,
            },
            type: QueryTypes.INSERT,
        });
    } catch (err) {
        console.error(`[RPA-MODEL] Failed to write event log for job ${jobId}:`, err?.message);
    }
}

/**
 * Get chronological audit logs for a job
 */
async function getJobLogs(jobId, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        SELECT *
        FROM dbo.RPA_Job_Logs
        WHERE Job_Id = :jobId
        ORDER BY Log_Id ASC
    `;
    return sequelize.query(sql, { replacements: { jobId }, type: QueryTypes.SELECT });
}

/**
 * Check database connectivity
 */
async function checkDbHealth(compCode = DEFAULT_COMP_CODE) {
    try {
        const sequelize = await getSequelize(compCode);
        await sequelize.query("SELECT 1 AS HealthCheck", { type: QueryTypes.SELECT });
        return { ok: true, compCode };
    } catch (err) {
        return { ok: false, error: err?.message, compCode };
    }
}

/**
 * Ensure dbo.RPA_Dealer_Mailboxes table exists
 */
async function ensureDealerMailboxesTable(compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Dealer_Mailboxes' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Dealer_Mailboxes (
                Connection_Id BIGINT IDENTITY(1,1) NOT NULL,
                Comp_Code VARCHAR(20) NOT NULL DEFAULT 'devteam',
                User_Id VARCHAR(100) NOT NULL DEFAULT 'admin',
                Provider VARCHAR(20) NOT NULL,
                Mailbox_Email NVARCHAR(255) NOT NULL,
                Encrypted_Refresh_Token NVARCHAR(MAX) NOT NULL,
                Token_Iv NVARCHAR(64) NOT NULL,
                Token_Tag NVARCHAR(64) NOT NULL,
                Scope NVARCHAR(500) NULL,
                Status VARCHAR(30) NOT NULL DEFAULT 'CONNECTED',
                Expires_At DATETIME2 NULL,
                Last_Sync_At DATETIME2 NULL,
                Created_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                Updated_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                CONSTRAINT PK_RPA_Dealer_Mailboxes PRIMARY KEY CLUSTERED (Connection_Id ASC),
                CONSTRAINT UQ_RPA_Dealer_Mailboxes UNIQUE (Comp_Code, Provider, Mailbox_Email)
            );
            CREATE NONCLUSTERED INDEX IX_RPA_Mailboxes_Dealer ON dbo.RPA_Dealer_Mailboxes(Comp_Code, Status);
            CREATE NONCLUSTERED INDEX IX_RPA_Mailboxes_Email ON dbo.RPA_Dealer_Mailboxes(Mailbox_Email);
        END;
    `;
    await sequelize.query(sql);
}

/**
 * Save or update dealer mailbox connection (upsert based on Comp_Code, Provider, Mailbox_Email)
 */
async function saveDealerMailbox(data, compCode = DEFAULT_COMP_CODE) {
    await ensureDealerMailboxesTable(compCode);
    const sequelize = await getSequelize(compCode);

    const activeComp = compCode || DEFAULT_COMP_CODE;
    const {
        userId = "admin",
        provider,
        mailboxEmail,
        encryptedRefreshToken,
        tokenIv,
        tokenTag,
        scope = null,
        status = "CONNECTED",
        expiresAt = null,
    } = data;

    const sql = `
        MERGE dbo.RPA_Dealer_Mailboxes AS target
        USING (SELECT :compCode AS Comp_Code, :provider AS Provider, :mailboxEmail AS Mailbox_Email) AS source
        ON (target.Comp_Code = source.Comp_Code AND target.Provider = source.Provider AND target.Mailbox_Email = source.Mailbox_Email)
        WHEN MATCHED THEN
            UPDATE SET 
                User_Id = :userId,
                Encrypted_Refresh_Token = :encryptedRefreshToken,
                Token_Iv = :tokenIv,
                Token_Tag = :tokenTag,
                Scope = :scope,
                Status = :status,
                Expires_At = :expiresAt,
                Last_Sync_At = SYSUTCDATETIME(),
                Updated_At = SYSUTCDATETIME()
        WHEN NOT MATCHED THEN
            INSERT (Comp_Code, User_Id, Provider, Mailbox_Email, Encrypted_Refresh_Token, Token_Iv, Token_Tag, Scope, Status, Expires_At, Last_Sync_At, Created_At, Updated_At)
            VALUES (:compCode, :userId, :provider, :mailboxEmail, :encryptedRefreshToken, :tokenIv, :tokenTag, :scope, :status, :expiresAt, SYSUTCDATETIME(), SYSUTCDATETIME(), SYSUTCDATETIME())
        OUTPUT inserted.Connection_Id, inserted.Comp_Code, inserted.Provider, inserted.Mailbox_Email, inserted.Status;
    `;

    const [rows] = await sequelize.query(sql, {
        replacements: {
            compCode: activeComp,
            userId,
            provider,
            mailboxEmail: mailboxEmail.toLowerCase().trim(),
            encryptedRefreshToken,
            tokenIv,
            tokenTag,
            scope,
            status,
            expiresAt,
        },
    });

    return rows[0] || null;
}

/**
 * List connected mailboxes for a dealer (refresh tokens omitted for security)
 */
async function getDealerMailboxes(compCode = DEFAULT_COMP_CODE, userId = null) {
    await ensureDealerMailboxesTable(compCode);
    const sequelize = await getSequelize(compCode);

    let whereClause = "WHERE Comp_Code = :compCode";
    const replacements = { compCode };

    if (userId) {
        whereClause += " AND User_Id = :userId";
        replacements.userId = userId;
    }

    const sql = `
        SELECT Connection_Id, Comp_Code, User_Id, Provider, Mailbox_Email, Scope, Status, Expires_At, Last_Sync_At, Created_At, Updated_At
        FROM dbo.RPA_Dealer_Mailboxes
        ${whereClause}
        ORDER BY Updated_At DESC
    `;

    return sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
}

/**
 * Get single mailbox record with credentials for authorized background execution
 */
async function getDealerMailboxById(connectionId, compCode = DEFAULT_COMP_CODE) {
    await ensureDealerMailboxesTable(compCode);
    const sequelize = await getSequelize(compCode);

    const sql = `
        SELECT *
        FROM dbo.RPA_Dealer_Mailboxes
        WHERE Connection_Id = :connectionId AND Comp_Code = :compCode
    `;

    const records = await sequelize.query(sql, {
        replacements: { connectionId, compCode },
        type: QueryTypes.SELECT,
    });

    return records[0] || null;
}

/**
 * Find mailbox by provider and email address
 */
async function findDealerMailboxByEmail(provider, mailboxEmail, compCode = DEFAULT_COMP_CODE) {
    await ensureDealerMailboxesTable(compCode);
    const sequelize = await getSequelize(compCode);

    const sql = `
        SELECT *
        FROM dbo.RPA_Dealer_Mailboxes
        WHERE Comp_Code = :compCode AND Provider = :provider AND Mailbox_Email = :mailboxEmail
    `;

    const records = await sequelize.query(sql, {
        replacements: { compCode, provider: provider.toUpperCase(), mailboxEmail: mailboxEmail.toLowerCase().trim() },
        type: QueryTypes.SELECT,
    });

    return records[0] || null;
}

/**
 * Update connection status (e.g. EXPIRED, REVOKED, CONNECTED)
 */
async function updateDealerMailboxStatus(connectionId, status, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        UPDATE dbo.RPA_Dealer_Mailboxes
        SET Status = :status, Updated_At = SYSUTCDATETIME()
        WHERE Connection_Id = :connectionId AND Comp_Code = :compCode
    `;
    await sequelize.query(sql, { replacements: { connectionId, status, compCode } });
}

/**
 * Delete a dealer mailbox connection
 */
async function deleteDealerMailbox(connectionId, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        DELETE FROM dbo.RPA_Dealer_Mailboxes
        WHERE Connection_Id = :connectionId AND Comp_Code = :compCode
    `;
    await sequelize.query(sql, { replacements: { connectionId, compCode } });
}

const _ensuredVynfinanceTable = new Set();

const EMAIL_PROCESS_CATALOG = [
    {
        id: "ICM_DELV_DATE",
        label: "ICM Register (Delv.Date)",
        shortLabel: "Delv.Date",
        description: "Multi-Location (Ctrl+M) -> Module Integration -> Pre-Sales -> ICM Register -> Delv.Date -> E-Mail",
        color: "#2563EB",
    },
    {
        id: "ICM_BND",
        label: "Cost-Sheet ICM (BND)",
        shortLabel: "BND",
        description: "Right Sidebar -> Cost-Sheet (ICM) -> ICM Register -> BND -> E-Mail",
        color: "#7C3AED",
    },
];

function normalizeEmailProcesses(raw, fallback = null) {
    if (raw === undefined || raw === null) return fallback;
    let arr = [];
    if (Array.isArray(raw)) {
        arr = raw;
    } else if (typeof raw === "string") {
        const s = raw.trim();
        if (!s) return [];
        if (s.startsWith("[")) {
            try {
                const parsed = JSON.parse(s);
                if (Array.isArray(parsed)) arr = parsed;
            } catch (_) {
                arr = s.split(",");
            }
        } else {
            arr = s.split(",");
        }
    }
    const clean = [];
    for (const item of arr) {
        const k = String(item || "").trim().toUpperCase();
        if (k && !clean.includes(k)) clean.push(k);
    }
    return clean;
}

function hydrateServerRow(row) {
    if (!row) return row;
    return {
        ...row,
        email_processes: normalizeEmailProcesses(row.email_processes, []),
    };
}

/**
 * Ensure RPA_Vynfinance_Servers table exists in target database
 */
async function ensureVynfinanceServersTable(compCode = DEFAULT_COMP_CODE) {
    if (_ensuredVynfinanceTable.has(compCode)) return true;
    const sequelize = await getSequelize(compCode);
    const sqlCreateAndAlter = `
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Vynfinance_Servers' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Vynfinance_Servers (
                id INT IDENTITY(1,1) NOT NULL,
                server_name NVARCHAR(100) NOT NULL,
                shortcut_name NVARCHAR(100) NOT NULL,
                server_ip NVARCHAR(50) NULL,
                rdp_username NVARCHAR(50) NULL,
                rdp_password NVARCHAR(255) NULL,
                app_username NVARCHAR(50) NULL,
                app_password NVARCHAR(255) NULL,
                submit_action NVARCHAR(20) NULL,
                date_range_mode NVARCHAR(30) NULL,
                execution_order INT NULL,
                is_active BIT NULL DEFAULT 1,
                is_dms_active BIT NULL DEFAULT 0,
                is_email_active BIT NULL DEFAULT 1,
                is_merge_active BIT NULL DEFAULT 0,
                email_processes NVARCHAR(MAX) NULL,
                last_run_at DATETIME2 NULL,
                last_run_status NVARCHAR(50) NULL,
                last_error_log NVARCHAR(MAX) NULL,
                created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                CONSTRAINT PK_RPA_Vynfinance_Servers PRIMARY KEY CLUSTERED (id ASC)
            );
            CREATE NONCLUSTERED INDEX IX_RPA_Vynfinance_Servers_Active 
                ON dbo.RPA_Vynfinance_Servers (is_active, execution_order);
        END;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Vynfinance_Servers') AND name = 'is_dms_active')
            ALTER TABLE dbo.RPA_Vynfinance_Servers ADD is_dms_active BIT NULL DEFAULT 0;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Vynfinance_Servers') AND name = 'is_email_active')
            ALTER TABLE dbo.RPA_Vynfinance_Servers ADD is_email_active BIT NULL DEFAULT 1;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Vynfinance_Servers') AND name = 'is_merge_active')
            ALTER TABLE dbo.RPA_Vynfinance_Servers ADD is_merge_active BIT NULL DEFAULT 0;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Vynfinance_Servers') AND name = 'email_processes')
            ALTER TABLE dbo.RPA_Vynfinance_Servers ADD email_processes NVARCHAR(MAX) NULL;

        IF NOT EXISTS (SELECT * FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RPA_Vynfinance_Servers') AND name = 'dmsync_path')
            ALTER TABLE dbo.RPA_Vynfinance_Servers ADD dmsync_path NVARCHAR(500) NULL;
    `;
    await sequelize.query(sqlCreateAndAlter);

    const sqlInitDefaults = `
        EXEC sp_executesql N'
            UPDATE dbo.RPA_Vynfinance_Servers
            SET is_dms_active = CASE 
                WHEN LOWER(submit_action) = ''dms'' OR LOWER(shortcut_name) LIKE ''%unicorn%'' OR LOWER(server_name) LIKE ''%unicorn%'' THEN 1 
                ELSE 0 
            END
            WHERE is_dms_active IS NULL;

            UPDATE dbo.RPA_Vynfinance_Servers
            SET is_email_active = CASE 
                WHEN (LOWER(submit_action) = ''dms'' OR LOWER(shortcut_name) LIKE ''%unicorn%'' OR LOWER(server_name) LIKE ''%unicorn%'') THEN 0 
                ELSE 1 
            END
            WHERE is_email_active IS NULL;

            UPDATE dbo.RPA_Vynfinance_Servers
            SET is_merge_active = CASE 
                WHEN LOWER(shortcut_name) LIKE ''%suwalka%'' OR LOWER(server_name) LIKE ''%suwalka%'' OR LOWER(server_name) LIKE ''%outstanding%'' THEN 1 
                ELSE 0 
            END
            WHERE is_merge_active IS NULL;

            UPDATE dbo.RPA_Vynfinance_Servers
            SET email_processes = CASE
                WHEN is_email_active = 1 AND LOWER(ISNULL(shortcut_name, '''')) NOT LIKE ''%suwalka%'' AND LOWER(ISNULL(server_name, '''')) NOT LIKE ''%suwalka%'' THEN ''["ICM_DELV_DATE","ICM_BND"]''
                ELSE ''[]''
            END
            WHERE email_processes IS NULL;
        ';
    `;
    await sequelize.query(sqlInitDefaults);
    _ensuredVynfinanceTable.add(compCode);
    return true;
}

async function getVynfinanceServers(compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `
        SELECT id, server_name, shortcut_name, server_ip, rdp_username, rdp_password,
               app_username, app_password, submit_action, date_range_mode, execution_order,
               is_active, is_dms_active, is_email_active, is_merge_active, email_processes, dmsync_path, last_run_at, last_run_status, last_error_log, created_at, updated_at
        FROM dbo.RPA_Vynfinance_Servers
        ORDER BY ISNULL(execution_order, 999) ASC, id ASC
    `;
    const rows = await sequelize.query(sql, { type: QueryTypes.SELECT });
    return rows.map(hydrateServerRow);
}

async function getVynfinanceServerById(id, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `
        SELECT * FROM dbo.RPA_Vynfinance_Servers WHERE id = :id
    `;
    const rows = await sequelize.query(sql, { replacements: { id }, type: QueryTypes.SELECT });
    return hydrateServerRow(rows[0] || null);
}

/**
 * Find VYNFINANCE server by ID or Shortcut / Name
 */
async function getVynfinanceServerByShortcutOrId(shortcutOrId, compCode = DEFAULT_COMP_CODE) {
    if (!shortcutOrId) return null;
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);

    if (/^\d+$/.test(String(shortcutOrId).trim())) {
        const byId = await getVynfinanceServerById(Number(shortcutOrId), compCode);
        if (byId) return byId;
    }

    const target = String(shortcutOrId).trim().toLowerCase();
    const targetClean = target.replace(/\.rdp$/i, "");

    const sql = `
        SELECT TOP 1 * FROM dbo.RPA_Vynfinance_Servers
        WHERE LOWER(LTRIM(RTRIM(shortcut_name))) = :target
           OR LOWER(LTRIM(RTRIM(REPLACE(shortcut_name, '.rdp', '')))) = :targetClean
           OR LOWER(LTRIM(RTRIM(server_name))) LIKE :targetLike
           OR LOWER(LTRIM(RTRIM(server_ip))) = :target
           OR LOWER(LTRIM(RTRIM(server_ip))) LIKE :targetLike
        ORDER BY is_active DESC, execution_order ASC, id ASC
    `;
    const rows = await sequelize.query(sql, {
        replacements: { target, targetClean, targetLike: `%${targetClean}%` },
        type: QueryTypes.SELECT,
    });
    return hydrateServerRow(rows[0] || null);
}

async function getVynfinanceServerByIp(serverIp, compCode = DEFAULT_COMP_CODE) {
    if (!serverIp || !serverIp.trim()) return null;
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `
        SELECT TOP 1 * FROM dbo.RPA_Vynfinance_Servers 
        WHERE LOWER(LTRIM(RTRIM(server_ip))) = LOWER(:serverIp)
    `;
    const rows = await sequelize.query(sql, { 
        replacements: { serverIp: serverIp.trim() }, 
        type: QueryTypes.SELECT 
    });
    return rows[0] || null;
}

async function createVynfinanceServer(data, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `
        INSERT INTO dbo.RPA_Vynfinance_Servers (
            server_name, shortcut_name, server_ip, rdp_username, rdp_password,
            app_username, app_password, submit_action, date_range_mode, execution_order,
            is_active, is_dms_active, is_email_active, is_merge_active, email_processes, dmsync_path
        )
        OUTPUT INSERTED.id
        VALUES (
            :server_name, :shortcut_name, :server_ip, :rdp_username, :rdp_password,
            :app_username, :app_password, :submit_action, :date_range_mode, :execution_order,
            :is_active, :is_dms_active, :is_email_active, :is_merge_active, :email_processes, :dmsync_path
        )
    `;
    const defaultEmailProcs = (data.is_email_active !== undefined ? Boolean(data.is_email_active) : true)
        ? ["ICM_DELV_DATE", "ICM_BND"]
        : [];
    const normalizedEmailProcs = normalizeEmailProcesses(data.email_processes, defaultEmailProcs);
    const result = await sequelize.query(sql, {
        replacements: {
            server_name: data.server_name || "",
            shortcut_name: data.shortcut_name || "",
            dmsync_path: data.dmsync_path ? String(data.dmsync_path).trim() : null,
            server_ip: data.server_ip || null,
            rdp_username: data.rdp_username || null,
            rdp_password: data.rdp_password || null,
            app_username: data.app_username || null,
            app_password: data.app_password || null,
            submit_action: data.submit_action || "email",
            date_range_mode: data.date_range_mode || "month_till_date",
            execution_order: data.execution_order !== undefined && data.execution_order !== null ? parseInt(data.execution_order, 10) : 1,
            is_active: data.is_active !== undefined ? (data.is_active ? 1 : 0) : 1,
            is_dms_active: data.is_dms_active !== undefined ? (data.is_dms_active ? 1 : 0) : 0,
            is_email_active: data.is_email_active !== undefined ? (data.is_email_active ? 1 : 0) : 1,
            is_merge_active: data.is_merge_active !== undefined ? (data.is_merge_active ? 1 : 0) : 0,
            email_processes: JSON.stringify(normalizedEmailProcs),
        },
        type: QueryTypes.INSERT,
    });
    return result[0]?.[0]?.id || null;
}

async function updateVynfinanceServer(id, data, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);

    // Boolean values ko safely convert karo.
    // Property missing/null hone par null return hoga,
    // taaki database ki existing value preserve ho.
    const normalizeBoolean = (value) => {
        if (value === undefined || value === null || value === "") {
            return null;
        }

        if (typeof value === "string") {
            const normalized = value.trim().toLowerCase();

            if (["true", "1", "yes", "on"].includes(normalized)) {
                return 1;
            }

            if (["false", "0", "no", "off"].includes(normalized)) {
                return 0;
            }
        }

        if (typeof value === "boolean") {
            return value ? 1 : 0;
        }

        if (typeof value === "number") {
            return value === 1 ? 1 : 0;
        }

        return null;
    };

    const sql = `
        UPDATE dbo.RPA_Vynfinance_Servers
        SET server_name = :server_name,
            shortcut_name = :shortcut_name,
            server_ip = :server_ip,
            rdp_username = :rdp_username,
            rdp_password = :rdp_password,
            app_username = :app_username,
            app_password = :app_password,
            submit_action = :submit_action,
            date_range_mode = :date_range_mode,
            execution_order = :execution_order,
            is_active = :is_active,

            -- Missing value par existing DB value preserve hogi
            is_dms_active = COALESCE(:is_dms_active, is_dms_active),
            is_email_active = COALESCE(:is_email_active, is_email_active),
            is_merge_active = COALESCE(:is_merge_active, is_merge_active),
            email_processes = COALESCE(:email_processes, email_processes),
            dmsync_path = COALESCE(:dmsync_path, dmsync_path),

            updated_at = SYSUTCDATETIME()
        WHERE id = :id
    `;

    const normalizedEmailProcsUpdate = normalizeEmailProcesses(data.email_processes, null);

    await sequelize.query(sql, {
        replacements: {
            id,

            server_name: data.server_name || "",
            shortcut_name: data.shortcut_name || "",
            dmsync_path: data.dmsync_path ? String(data.dmsync_path).trim() : null,
            server_ip: data.server_ip || null,

            rdp_username: data.rdp_username || null,
            rdp_password: data.rdp_password || null,

            app_username: data.app_username || null,
            app_password: data.app_password || null,

            submit_action: data.submit_action || "email",
            date_range_mode: data.date_range_mode || "month_till_date",

            execution_order:
                data.execution_order !== undefined &&
                data.execution_order !== null
                    ? parseInt(data.execution_order, 10)
                    : 1,

            is_active:
                data.is_active !== undefined
                    ? (data.is_active ? 1 : 0)
                    : 1,

            // Missing property => null => DB existing value preserved
            is_dms_active: normalizeBoolean(data.is_dms_active),
            is_email_active: normalizeBoolean(data.is_email_active),
            is_merge_active: normalizeBoolean(data.is_merge_active),
            email_processes: normalizedEmailProcsUpdate !== null ? JSON.stringify(normalizedEmailProcsUpdate) : null,
        },
    });

    return true;
}

async function deleteVynfinanceServer(id, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `DELETE FROM dbo.RPA_Vynfinance_Servers WHERE id = :id`;
    await sequelize.query(sql, { replacements: { id } });
    return true;
}

async function toggleVynfinanceServerActive(id, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `
        UPDATE dbo.RPA_Vynfinance_Servers
        SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END,
            updated_at = SYSUTCDATETIME()
        WHERE id = :id
    `;
    await sequelize.query(sql, { replacements: { id } });
    return true;
}

async function toggleVynfinanceServerProcess(id, processType, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const p = String(processType || "").toLowerCase();
    const col = p === "dms" ? "is_dms_active" : p === "merge" ? "is_merge_active" : "is_email_active";
    const sql = `
        UPDATE dbo.RPA_Vynfinance_Servers
        SET ${col} = CASE WHEN ${col} = 1 THEN 0 ELSE 1 END,
            updated_at = SYSUTCDATETIME()
        WHERE id = :id
    `;
    await sequelize.query(sql, { replacements: { id } });
    return true;
}

async function toggleVynfinanceEmailProcess(id, processId, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const key = String(processId || "").trim().toUpperCase();
    if (!key) throw new Error("processId is required");
    const srv = await getVynfinanceServerById(id, compCode);
    if (!srv) throw new Error(`Server #${id} not found`);
    const current = Array.isArray(srv.email_processes) ? [...srv.email_processes] : [];
    const idx = current.indexOf(key);
    if (idx >= 0) {
        current.splice(idx, 1);
    } else {
        current.push(key);
    }
    const orderMap = new Map(EMAIL_PROCESS_CATALOG.map((p, i) => [p.id, i]));
    current.sort((a, b) => (orderMap.has(a) ? orderMap.get(a) : 999) - (orderMap.has(b) ? orderMap.get(b) : 999));

    const sequelize = await getSequelize(compCode);
    await sequelize.query(
        `UPDATE dbo.RPA_Vynfinance_Servers SET email_processes = :email_processes, updated_at = SYSUTCDATETIME() WHERE id = :id`,
        { replacements: { id, email_processes: JSON.stringify(current) } }
    );
    return current;
}

async function updateVynfinanceServerRunStatus(id, status, errorLog = null, compCode = DEFAULT_COMP_CODE) {
    await ensureVynfinanceServersTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `
        UPDATE dbo.RPA_Vynfinance_Servers
        SET last_run_at = SYSUTCDATETIME(),
            last_run_status = :status,
            last_error_log = :errorLog,
            updated_at = SYSUTCDATETIME()
        WHERE id = :id
    `;
    await sequelize.query(sql, { 
        replacements: { 
            id, 
            status: status ? String(status).slice(0, 50) : "COMPLETED", 
            errorLog: errorLog ? String(errorLog).slice(0, 4000) : null 
        } 
    });
    return true;
}

/**
 * Ensure RPA_Config table exists in target database
 */
async function ensureRpaConfigTable(compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Config' AND type = 'U')
        BEGIN
            CREATE TABLE dbo.RPA_Config (
                Config_Key NVARCHAR(100) NOT NULL,
                Config_Value NVARCHAR(MAX) NOT NULL,
                Description NVARCHAR(255) NULL,
                Updated_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
                CONSTRAINT PK_RPA_Config PRIMARY KEY CLUSTERED (Config_Key ASC)
            );
        END;
    `;
    await sequelize.query(sql);
    return true;
}

/**
 * Get config value from Database (dbo.RPA_Config).
 * Falls back to process.env if not found in database.
 */
async function getRpaConfig(key, compCode = DEFAULT_COMP_CODE, fallback = null) {
    if (!key) return fallback;
    try {
        await ensureRpaConfigTable(compCode);
        const sequelize = await getSequelize(compCode);
        const sql = `SELECT Config_Value FROM dbo.RPA_Config WHERE Config_Key = :key`;
        const rows = await sequelize.query(sql, {
            replacements: { key },
            type: QueryTypes.SELECT,
        });
        if (rows && rows.length > 0 && rows[0].Config_Value !== null && rows[0].Config_Value !== undefined) {
            return rows[0].Config_Value;
        }
    } catch (err) {
        console.warn(`[RPA-MODEL] Failed to read RPA_Config for key '${key}':`, err.message);
    }
    if (process.env[key] !== undefined && process.env[key] !== "") {
        return process.env[key];
    }
    return fallback;
}

/**
 * Set config value in Database (dbo.RPA_Config)
 */
async function setRpaConfig(key, value, description = null, compCode = DEFAULT_COMP_CODE) {
    if (!key) return false;
    await ensureRpaConfigTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `
        IF EXISTS (SELECT 1 FROM dbo.RPA_Config WHERE Config_Key = :key)
        BEGIN
            UPDATE dbo.RPA_Config
            SET Config_Value = :value,
                Description = COALESCE(:description, Description),
                Updated_At = SYSUTCDATETIME()
            WHERE Config_Key = :key;
        END
        ELSE
        BEGIN
            INSERT INTO dbo.RPA_Config (Config_Key, Config_Value, Description, Updated_At)
            VALUES (:key, :value, :description, SYSUTCDATETIME());
        END;
    `;
    await sequelize.query(sql, {
        replacements: { key, value: String(value), description },
    });
    return true;
}

/**
 * Get all config entries from Database (dbo.RPA_Config)
 */
async function getAllRpaConfig(compCode = DEFAULT_COMP_CODE) {
    await ensureRpaConfigTable(compCode);
    const sequelize = await getSequelize(compCode);
    const sql = `SELECT Config_Key, Config_Value, Description, Updated_At FROM dbo.RPA_Config ORDER BY Config_Key ASC`;
    return await sequelize.query(sql, { type: QueryTypes.SELECT });
}

module.exports = {
    DEFAULT_COMP_CODE,
    getSequelize,
    ensureTablesExist,
    findJobByFileHash,
    findJobByMessageAndAttachment,
    createJob,
    getJobById,
    getJobs,
    claimNextJob,
    updateJobHeartbeat,
    recoverStaleJobs,
    acquireDesktopLock,
    releaseDesktopLock,
    acquireJobForProcessing,
    updateJobStatus,
    logJobEvent,
    getJobLogs,
    checkDbHealth,
    ensureDealerMailboxesTable,
    saveDealerMailbox,
    getDealerMailboxes,
    getDealerMailboxById,
    findDealerMailboxByEmail,
    updateDealerMailboxStatus,
    deleteDealerMailbox,
    ensureVynfinanceServersTable,
    getVynfinanceServers,
    getVynfinanceServerById,
    getVynfinanceServerByIp,
    getVynfinanceServerByShortcutOrId,
    createVynfinanceServer,
    updateVynfinanceServer,
    deleteVynfinanceServer,
    toggleVynfinanceServerActive,
    toggleVynfinanceServerProcess,
    toggleVynfinanceEmailProcess,
    EMAIL_PROCESS_CATALOG,
    normalizeEmailProcesses,
    updateVynfinanceServerRunStatus,
    ensureRpaConfigTable,
    getRpaConfig,
    setRpaConfig,
    getAllRpaConfig,
};
