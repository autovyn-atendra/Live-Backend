-- ============================================================================
-- Autovyn ERP - Email-to-Excel RPA Module Database Migration
-- Target Database: MSSQL (Central DBCON or Tenant Database)
-- ============================================================================

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Jobs' AND type = 'U')
BEGIN
    CREATE TABLE dbo.RPA_Jobs (
        Job_Id BIGINT IDENTITY(1,1) NOT NULL,
        Comp_Code VARCHAR(20) NOT NULL DEFAULT 'DBCON',
        Message_Id NVARCHAR(255) NOT NULL,
        Attachment_Id NVARCHAR(255) NULL,
        Sender_Email NVARCHAR(255) NOT NULL,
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
    CREATE NONCLUSTERED INDEX IX_RPA_Jobs_Message_Id ON dbo.RPA_Jobs(Message_Id);

    PRINT 'Table dbo.RPA_Jobs created successfully.';
END
ELSE
BEGIN
    PRINT 'Table dbo.RPA_Jobs already exists.';
END
GO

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

    PRINT 'Table dbo.RPA_Job_Logs created successfully.';
END
ELSE
BEGIN
    PRINT 'Table dbo.RPA_Job_Logs already exists.';
END
GO

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Dealer_Mailboxes' AND type = 'U')
BEGIN
    CREATE TABLE dbo.RPA_Dealer_Mailboxes (
        Connection_Id BIGINT IDENTITY(1,1) NOT NULL,
        Comp_Code VARCHAR(20) NOT NULL DEFAULT 'devteam',
        User_Id VARCHAR(100) NOT NULL DEFAULT 'admin',
        Provider VARCHAR(20) NOT NULL, -- 'GMAIL' or 'OUTLOOK'
        Mailbox_Email NVARCHAR(255) NOT NULL,
        Encrypted_Refresh_Token NVARCHAR(MAX) NOT NULL,
        Token_Iv NVARCHAR(64) NOT NULL,
        Token_Tag NVARCHAR(64) NOT NULL,
        Scope NVARCHAR(500) NULL,
        Status VARCHAR(30) NOT NULL DEFAULT 'CONNECTED', -- 'CONNECTED', 'EXPIRED', 'REVOKED'
        Expires_At DATETIME2 NULL,
        Last_Sync_At DATETIME2 NULL,
        Created_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
        Updated_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),

        CONSTRAINT PK_RPA_Dealer_Mailboxes PRIMARY KEY CLUSTERED (Connection_Id ASC),
        CONSTRAINT UQ_RPA_Dealer_Mailboxes UNIQUE (Comp_Code, Provider, Mailbox_Email)
    );

    CREATE NONCLUSTERED INDEX IX_RPA_Mailboxes_Dealer ON dbo.RPA_Dealer_Mailboxes(Comp_Code, Status);
    CREATE NONCLUSTERED INDEX IX_RPA_Mailboxes_Email ON dbo.RPA_Dealer_Mailboxes(Mailbox_Email);

    PRINT 'Table dbo.RPA_Dealer_Mailboxes created successfully.';
END
ELSE
BEGIN
    PRINT 'Table dbo.RPA_Dealer_Mailboxes already exists.';
END
GO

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
        last_run_at DATETIME2 NULL,
        last_run_status NVARCHAR(50) NULL,
        last_error_log NVARCHAR(MAX) NULL,
        created_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
        updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),

        CONSTRAINT PK_RPA_Vynfinance_Servers PRIMARY KEY CLUSTERED (id ASC)
    );

    CREATE NONCLUSTERED INDEX IX_RPA_Vynfinance_Servers_Active 
        ON dbo.RPA_Vynfinance_Servers (is_active, execution_order);

    PRINT 'Table dbo.RPA_Vynfinance_Servers created successfully.';
END
ELSE
BEGIN
    PRINT 'Table dbo.RPA_Vynfinance_Servers already exists.';
END
GO

IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Config' AND type = 'U')
BEGIN
    CREATE TABLE dbo.RPA_Config (
        Config_Key NVARCHAR(100) NOT NULL,
        Config_Value NVARCHAR(MAX) NOT NULL,
        Description NVARCHAR(255) NULL,
        Updated_At DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),

        CONSTRAINT PK_RPA_Config PRIMARY KEY CLUSTERED (Config_Key ASC)
    );

-- Add unified auditing and worker queue lease columns to dbo.RPA_Jobs
IF EXISTS (SELECT * FROM sys.tables WHERE name = 'RPA_Jobs' AND type = 'U')
BEGIN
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

    IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_RPA_Jobs_Queue' AND object_id = OBJECT_ID('dbo.RPA_Jobs'))
        CREATE NONCLUSTERED INDEX IX_RPA_Jobs_Queue ON dbo.RPA_Jobs(Status, Job_Type, Lock_Time);

    PRINT 'Table dbo.RPA_Jobs updated with queue lease & audit columns.';
END
GO

