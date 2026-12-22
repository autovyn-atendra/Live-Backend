-- ==============================================================================
-- AutoVyn AI V6 — Migration: Durable Outbox Fencing & Dedicated Locks Table
-- Version: 20261107_mem0_outbox_fencing_and_locks.sql
-- Database: MSSQL 2019+
-- Execution Identity: DBA / DDL Admin (Requires ALTER TABLE, CREATE TABLE permissions)
-- Runtime Application Identity: Requires SELECT, INSERT, UPDATE, DELETE only.
-- ==============================================================================

SET NOCOUNT ON;
BEGIN TRANSACTION;

-- 1. Schema Version Tracking Table
IF OBJECT_ID('dbo.AI_Schema_Versions', 'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[AI_Schema_Versions] (
        [Version] VARCHAR(100) NOT NULL PRIMARY KEY CLUSTERED,
        [Applied_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
        [Description] NVARCHAR(500) NOT NULL
    );
END;

-- Check if migration already applied
IF NOT EXISTS (SELECT 1 FROM [dbo].[AI_Schema_Versions] WHERE [Version] = '20261107_mem0_outbox_fencing_and_locks')
BEGIN
    -- 2. Durable Outbox Table
    IF OBJECT_ID('dbo.AI_Mem0_Outbox_Tbl', 'U') IS NULL
    BEGIN
        CREATE TABLE [dbo].[AI_Mem0_Outbox_Tbl] (
            [UTD] BIGINT IDENTITY(1,1) PRIMARY KEY CLUSTERED,
            [Job_Id] VARCHAR(100) NOT NULL,
            [Conversation_Id] VARCHAR(100) NOT NULL,
            [User_Code] VARCHAR(50) NOT NULL,
            [Comp_Code] VARCHAR(50) NOT NULL,
            [Payload_JSON] NVARCHAR(MAX) NOT NULL,
            [Status] VARCHAR(20) NOT NULL DEFAULT 'PENDING',
            [Retry_Count] INT NOT NULL DEFAULT 0,
            [Error_Message] NVARCHAR(MAX) NULL,
            [Claim_Token] VARCHAR(100) NULL,
            [Claim_Version] INT NOT NULL DEFAULT 0,
            [Claimed_At] DATETIME2(7) NULL,
            [Claimed_By] VARCHAR(100) NULL,
            [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
            [Updated_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
        );

        CREATE NONCLUSTERED INDEX [IX_AI_Mem0_Outbox_Status]
        ON [dbo].[AI_Mem0_Outbox_Tbl] ([Status], [Created_At]);
    END
    ELSE
    BEGIN
        -- Add Claim_Token if missing
        IF NOT EXISTS (
            SELECT 1 FROM sys.columns 
            WHERE object_id = OBJECT_ID('dbo.AI_Mem0_Outbox_Tbl') AND name = 'Claim_Token'
        )
        BEGIN
            ALTER TABLE [dbo].[AI_Mem0_Outbox_Tbl] ADD [Claim_Token] VARCHAR(100) NULL;
        END;

        -- Add Claim_Version with explicit constraint name if missing
        IF NOT EXISTS (
            SELECT 1 FROM sys.columns 
            WHERE object_id = OBJECT_ID('dbo.AI_Mem0_Outbox_Tbl') AND name = 'Claim_Version'
        )
        BEGIN
            ALTER TABLE [dbo].[AI_Mem0_Outbox_Tbl] 
            ADD [Claim_Version] INT NOT NULL CONSTRAINT DF_AI_Mem0_Outbox_Claim_Version DEFAULT 0;
        END;
    END;

    -- 3. Dedicated Distributed Locks Table for TTL Purge & Long Tasks
    IF OBJECT_ID('dbo.AI_Mem0_Locks', 'U') IS NULL
    BEGIN
        CREATE TABLE [dbo].[AI_Mem0_Locks] (
            [Lock_Name] VARCHAR(100) NOT NULL PRIMARY KEY CLUSTERED,
            [Owner_Id] VARCHAR(100) NOT NULL,
            [Lock_Token] VARCHAR(100) NOT NULL,
            [Expires_At] DATETIME2(7) NOT NULL,
            [Created_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME(),
            [Updated_At] DATETIME2(7) NOT NULL DEFAULT SYSDATETIME()
        );
    END;

    -- Record migration completion
    INSERT INTO [dbo].[AI_Schema_Versions] ([Version], [Description])
    VALUES ('20261107_mem0_outbox_fencing_and_locks', 'Added Claim_Token, Claim_Version to Outbox and created AI_Mem0_Locks table.');

    PRINT 'Migration 20261107_mem0_outbox_fencing_and_locks applied successfully.';
END
ELSE
BEGIN
    PRINT 'Migration 20261107_mem0_outbox_fencing_and_locks is already applied.';
END;

COMMIT TRANSACTION;

