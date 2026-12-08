@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul 2>&1
if "%PORT%"=="" set PORT=4318
title Codeup Auto Workbench (http://127.0.0.1:%PORT%)
set "NODE_BIN="
if exist "%~dp0.runtime\node\node.exe" (
  set "NODE_BIN=%~dp0.runtime\node\node.exe"
  set "PATH=%~dp0.runtime\node;%PATH%"
) else (
  where node >nul 2>&1
  if not errorlevel 1 set "NODE_BIN=node"
)
if "%NODE_BIN%"=="" (
  echo [ERROR] Node.js not found. Please download the portable release ^(with built-in Node.js^) or install Node.js 22.13+ / 24 LTS: https://nodejs.org/
  pause
  exit /b 1
)
"%NODE_BIN%" scripts\start.mjs %*
if errorlevel 1 (
  echo.
  pause
)
