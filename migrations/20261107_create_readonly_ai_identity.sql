-- ==============================================================================
-- AutoVyn AI V6 — Dedicated Restricted Read-Only Principal for AI SQL Execution
-- Version: 20261107_create_readonly_ai_identity.sql
-- Database: MSSQL 2019+
-- Execution Identity: sysadmin / securityadmin
-- Objective: Principle of Least Privilege for AI Copilot Read Pipeline
-- ==============================================================================

USE [master];
GO

-- 1. Create Server Login if not exists (Strong, rotated password placeholder)
IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = 'autovyn_ai_readonly')
BEGIN
    CREATE LOGIN [autovyn_ai_readonly] 
    WITH PASSWORD = 'ChangeThisStrongSecret_2026!#AiReadOnly', 
         CHECK_POLICY = ON, 
         CHECK_EXPIRATION = OFF;
    PRINT 'Created server login [autovyn_ai_readonly].';
END;
GO

-- 2. Switch to Target ERP Database
USE [AUTOVYN]; -- Replace with target database name per tenant/dlrId
GO

-- 3. Create Database User
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = 'autovyn_ai_readonly')
BEGIN
    CREATE USER [autovyn_ai_readonly] FOR LOGIN [autovyn_ai_readonly];
    PRINT 'Created database user [autovyn_ai_readonly].';
END;
GO

-- 4. Create Dedicated Role for AI Copilot with Read-Only Table Scoping
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = 'db_ai_readonly' AND type = 'R')
BEGIN
    CREATE ROLE [db_ai_readonly];
    PRINT 'Created database role [db_ai_readonly].';
END;
GO

ALTER ROLE [db_ai_readonly] ADD MEMBER [autovyn_ai_readonly];
GO

-- 5. Grant Explicit SELECT on Approved ERP Catalog Tables ONLY
GRANT SELECT ON [dbo].[EMPLOYEEMASTER] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[attendancetable] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[SALARYFILE] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[misc_mst] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[BRANCH_MST] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[DEPT_MST] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[EMP_LEAVEMASTER] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[EMP_LOAN_MASTER] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[HOLIDAY_MASTER] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[AI_Mem0_Outbox_Tbl] TO [db_ai_readonly];
GRANT SELECT ON [dbo].[AI_Mem0_Locks] TO [db_ai_readonly];

-- 6. Explicitly DENY all DDL, DML, and dangerous procedures
DENY INSERT, UPDATE, DELETE ON SCHEMA::[dbo] TO [db_ai_readonly];
DENY EXECUTE ON SCHEMA::[dbo] TO [db_ai_readonly];
DENY ALTER ON SCHEMA::[dbo] TO [db_ai_readonly];
DENY CREATE TABLE TO [db_ai_readonly];

PRINT 'Configured least-privilege permissions for role [db_ai_readonly].';
GO

