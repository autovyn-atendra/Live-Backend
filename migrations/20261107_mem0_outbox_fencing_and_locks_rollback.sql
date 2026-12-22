-- ==============================================================================
-- AutoVyn AI V6 — Rollback Script: Outbox Fencing & Dedicated Locks Table
-- Version: 20261107_mem0_outbox_fencing_and_locks_rollback.sql
-- Database: MSSQL 2019+
-- Execution Identity: DBA / DDL Admin
-- NOTE: Do not execute in production without operational approval.
-- ==============================================================================

SET NOCOUNT ON;
BEGIN TRANSACTION;

BEGIN TRY
    -- 1. Drop AI_Mem0_Locks table if exists
    IF OBJECT_ID('dbo.AI_Mem0_Locks', 'U') IS NOT NULL
    BEGIN
        DROP TABLE [dbo].[AI_Mem0_Locks];
        PRINT 'Dropped table [dbo].[AI_Mem0_Locks].';
    END;

    -- 2. Dynamically resolve and drop default constraint attached to Claim_Version
    IF OBJECT_ID('dbo.AI_Mem0_Outbox_Tbl', 'U') IS NOT NULL
    BEGIN
        DECLARE @ConstraintName NVARCHAR(256);
        SELECT @ConstraintName = d.name
        FROM sys.default_constraints d
        INNER JOIN sys.columns c 
            ON d.parent_object_id = c.object_id 
            AND d.parent_column_id = c.column_id
        WHERE d.parent_object_id = OBJECT_ID(N'dbo.AI_Mem0_Outbox_Tbl')
          AND c.name = 'Claim_Version';

        IF @ConstraintName IS NOT NULL
        BEGIN
            DECLARE @DropConstraintSql NVARCHAR(512) = N'ALTER TABLE [dbo].[AI_Mem0_Outbox_Tbl] DROP CONSTRAINT [' + @ConstraintName + N'];';
            EXEC sp_executesql @DropConstraintSql;
            PRINT 'Dropped default constraint [' + @ConstraintName + '] on [Claim_Version].';
        END;

        -- Drop Claim_Version column
        IF EXISTS (
            SELECT 1 FROM sys.columns 
            WHERE object_id = OBJECT_ID('dbo.AI_Mem0_Outbox_Tbl') AND name = 'Claim_Version'
        )
        BEGIN
            ALTER TABLE [dbo].[AI_Mem0_Outbox_Tbl] DROP COLUMN [Claim_Version];
            PRINT 'Dropped column [Claim_Version] from [dbo].[AI_Mem0_Outbox_Tbl].';
        END;

        -- Drop Claim_Token column
        IF EXISTS (
            SELECT 1 FROM sys.columns 
            WHERE object_id = OBJECT_ID('dbo.AI_Mem0_Outbox_Tbl') AND name = 'Claim_Token'
        )
        BEGIN
            ALTER TABLE [dbo].[AI_Mem0_Outbox_Tbl] DROP COLUMN [Claim_Token];
            PRINT 'Dropped column [Claim_Token] from [dbo].[AI_Mem0_Outbox_Tbl].';
        END;
    END;

    -- 3. Remove version tracking entry
    IF OBJECT_ID('dbo.AI_Schema_Versions', 'U') IS NOT NULL
    BEGIN
        DELETE FROM [dbo].[AI_Schema_Versions] 
        WHERE [Version] = '20261107_mem0_outbox_fencing_and_locks';
        PRINT 'Removed version tracking entry for 20261107_mem0_outbox_fencing_and_locks.';
    END;

    COMMIT TRANSACTION;
    PRINT 'Rollback completed successfully.';
END TRY
BEGIN CATCH
    ROLLBACK TRANSACTION;
    DECLARE @ErrMsg NVARCHAR(4000) = ERROR_MESSAGE();
    RAISERROR('Rollback failed and was aborted: %s', 16, 1, @ErrMsg);
END CATCH;

