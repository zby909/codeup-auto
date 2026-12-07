@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul 2>&1
if "%PORT%"=="" set PORT=4318
title Codeup Auto Workbench (http://127.0.0.1:%PORT%)
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js 22.13+ or 24 LTS: https://nodejs.org/
  pause
  exit /b 1
)
node scripts\start.mjs
if errorlevel 1 (
  echo.
  pause
)
