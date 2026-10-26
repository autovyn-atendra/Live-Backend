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
