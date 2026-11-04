@echo off
title AUTOVYN RPA - AUTOVYN-STARTUP ICM REGISTER AUTOMATION (NATIVE WINDOWS)
color 0A
echo ======================================================================
echo    AUTOVYN ERP - AUTOVYN-STARTUP ICM REGISTER AUTOMATION
echo ======================================================================
echo Engine: Native Windows Win32 API (Zero Python Required)
echo [FAIL-SAFE]: Press 'ESC' or move mouse to screen corner (0,0) to STOP.
echo ======================================================================
echo.

set DATE_FROM=%~1
set DATE_UPTO=%~2
set ACTION=%~3
if "%ACTION%"=="" set ACTION=full
set SUBMIT_BTN=%~4
if "%SUBMIT_BTN%"=="" set SUBMIT_BTN=email
set SHORTCUT=%~5
if "%SHORTCUT%"=="" set SHORTCUT=Suwalka Motors Start-up

if "%APP_PASSWORD%"=="" (
    echo [ERROR] APP_PASSWORD environment variable is not set.
    echo Please set APP_PASSWORD and RDP_PASSWORD before running this script.
    exit /b 1
)

if "%RDP_PASSWORD%"=="" (
    echo [ERROR] RDP_PASSWORD environment variable is not set.
    exit /b 1
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0vynfinance_automation.ps1" -Username "%APP_USERNAME%" -Password "%APP_PASSWORD%" -RdpUsername "%RDP_USERNAME%" -RdpPassword "%RDP_PASSWORD%" -DateFrom "%DATE_FROM%" -DateUpto "%DATE_UPTO%" -Action "%ACTION%" -SubmitButton "%SUBMIT_BTN%" -Shortcut "%SHORTCUT%"

echo.
echo Automation process exited with code %ERRORLEVEL%.
exit /b %ERRORLEVEL%
