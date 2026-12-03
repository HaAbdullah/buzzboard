@echo off
rem Buzzboard launcher - double-click to start.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18 or newer is needed. Get it from nodejs.org, then run this again.
  pause
  exit /b 1
)
if "%PORT%"=="" set PORT=3000
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process ('http://localhost:' + $env:PORT)"
node server.js
pause
