@echo off
title Build Standalone iPhone App with Apple AlarmKit (No Mac Needed)
cd /d "%~dp0"
set "PATH=C:\Program Files\nodejs;%PATH%"
set "EAS_NO_VCS=1"

echo =================================================================
echo   Simple Alarm - Standalone iOS AlarmKit Cloud Builder
echo =================================================================
echo.
echo Step 1 of 3: Signing into your free Expo account (hitsky1989)...
call npx.cmd --yes eas-cli@latest whoami >nul 2>&1
if errorlevel 1 (
    call npx.cmd --yes eas-cli@latest login
)

echo.
echo Step 2 of 3: Registering your iPhone so Apple allows installing the app...
echo (Follow the prompts to sign into your Apple Developer account and scan the QR code on your iPhone)
call npx.cmd --yes eas-cli@latest device:create

echo.
echo Step 3 of 3: Building your native iOS AlarmKit app in Expo Cloud...
echo (Takes ~10-15 minutes in the cloud. A final QR code will appear to install the app!)
call npx.cmd --yes eas-cli@latest build --platform ios --profile preview
pause
