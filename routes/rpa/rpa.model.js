const { QueryTypes } = require("sequelize");
const { dbname } = require("../../utils/dbconfig");

const DEFAULT_COMP_CODE = process.env.RPA_COMP_CODE || "devteam";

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
        messageId,
        attachmentId: jobData.attachmentId || null,
        senderEmail,
        emailSubject: jobData.emailSubject || "Local Folder Ingestion",
        attachmentName,
        filePath: jobData.filePath,
        fileSizeBytes: jobData.fileSizeBytes || null,
        fileHash: jobData.fileHash || null,
        status: jobData.status || "READY_FOR_UPLOAD",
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
 * Atomically lock a job for processing to prevent duplicate or overlapping executions
 */
async function acquireJobForProcessing(jobId, compCode = DEFAULT_COMP_CODE) {
    const sequelize = await getSequelize(compCode);
    const sql = `
        UPDATE dbo.RPA_Jobs
        SET Status = 'UPLOADING',
            Started_At = SYSUTCDATETIME(),
            Attempt_Count = Attempt_Count + 1,
            Updated_At = SYSUTCDATETIME()
        OUTPUT INSERTED.*
        WHERE Job_Id = :jobId
          AND Status IN ('READY_FOR_UPLOAD', 'FAILED')
          AND Attempt_Count < Max_Attempts
    `;
    const updated = await sequelize.query(sql, {
        replacements: { jobId },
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

module.exports = {
    DEFAULT_COMP_CODE,
    getSequelize,
    ensureTablesExist,
    findJobByFileHash,
    findJobByMessageAndAttachment,
    createJob,
    getJobById,
    getJobs,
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
};

