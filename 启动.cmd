@echo off
setlocal
set "STUDIO_FOLDER=%~f1"
cd /d "%~dp0"
set "CODEX_STUDIO_PROJECT=%CD%"
if not exist "artifacts\better-cli.exe" (
  pwsh -NoProfile -File "scripts\windows.ps1" build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
if defined STUDIO_FOLDER (
  start "" "artifacts\better-cli.exe" --project "%STUDIO_FOLDER%"
) else (
  start "" "artifacts\better-cli.exe"
)
