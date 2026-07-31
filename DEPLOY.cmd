@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\deploy-from-clone.ps1" %*
set "deployExitCode=%ERRORLEVEL%"
echo.
pause
exit /b %deployExitCode%
