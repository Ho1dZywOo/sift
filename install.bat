@echo off
setlocal enabledelayedexpansion
echo === Sift Install ===
echo.

REM --- 1. Install sift CLI ---
echo [1/2] Installing sift...
pip install -e . -q
echo   sift installed

REM --- 2. Verify ---
REM sift syncs the sift-guide skill into the Claude Code / opencode skills directories every time it starts
echo.
echo [2/2] Verifying...
sift --version >nul 2>&1
if !errorlevel! equ 0 (
    echo   CLI:     OK
) else (
    echo   CLI:     FAILED
)
python3 --version >nul 2>&1 || python --version >nul 2>&1
where claude >nul 2>&1 && echo   Claude:  available || echo   Claude:  (not installed)

echo.
echo === Done ===
echo.
echo Quick start:
echo   sift vet   path\to\skill\
echo   sift eval  path\to\skill\
echo   sift report output\ --open
pause
