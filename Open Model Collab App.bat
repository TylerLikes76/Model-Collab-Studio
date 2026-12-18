@echo off
setlocal
title Model Collab Studio - Local Version
cd /d "%~dp0"

where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
  echo.
  echo Model Collab Studio requires Node.js 20 or newer.
  echo Please install Node.js LTS from https://nodejs.org and double-click this launcher again.
  echo.
  pause
  exit /b 1
)

echo Starting Model Collab Studio (Local Version) at http://localhost:3847 ...
node "%~dp0app\server.mjs"
if %ERRORLEVEL% NEQ 0 (
  echo.
  echo Model Collab Studio stopped with an error.
  pause
)
