@echo off
title AUTOVYN RPA - AUTOVYN-STARTUP ICM REGISTER AUTOMATION (NATIVE WINDOWS)
color 0A
echo ======================================================================
echo    AUTOVYN ERP - AUTOVYN-STARTUP ICM REGISTER 6-STEP AUTOMATION
echo ======================================================================
echo Target: AUTOVYN-STARTUP_atendra ^| Module Integration -^> Pre-Sales -^> ICM Register
echo User: admin ^| Pass: $ecure@0273 ^| RDP Pass: user@123
echo Engine: Native Windows Win32 API (Zero Python Required)
echo.
echo [FAIL-SAFE]: Press 'ESC' or move mouse to screen corner (0,0) to STOP.
echo ======================================================================
echo.

set ACTION=%~3
if "%ACTION%"=="" set ACTION=full

set SUBMIT_BTN=%~4
if "%SUBMIT_BTN%"=="" set SUBMIT_BTN=email

set SHORTCUT=%~5
if "%SHORTCUT%"=="" set SHORTCUT=Suwalka Motors Start-up

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0vynfinance_automation.ps1" -Username "admin" -Password "$ecure@0273" -RdpPassword "user@123" -DateFrom "%~1" -DateUpto "%~2" -Action "%ACTION%" -SubmitButton "%SUBMIT_BTN%" -Shortcut "%SHORTCUT%"

echo.
echo Automation finished.
exit /b
