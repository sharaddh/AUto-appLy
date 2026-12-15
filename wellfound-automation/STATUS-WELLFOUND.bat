@echo off
title Wellfound Automation - Status
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\status-all.ps1" %*
echo.
pause
