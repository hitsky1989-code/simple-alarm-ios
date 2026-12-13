@echo off
title Simple Alarm App (Expo + Gemini + YouTube + Location)
cd /d "%~dp0"
set "PATH=C:\Program Files\nodejs;%PATH%"

if not exist "node_modules\react-native" (
    echo Installing app packages...
    call npm.cmd install
    call npx.cmd expo install react react-native expo-status-bar expo-notifications expo-audio expo-linking expo-location expo-speech react-native-webview
)

if not exist "node_modules\expo-location" (
    echo Installing location, speech, and YouTube webview packages...
    call npx.cmd expo install expo-audio expo-linking expo-location expo-speech react-native-webview
)

if not exist "node_modules\@expo\ngrok" (
    echo Installing tunnel helper...
    call npm.cmd install --save-dev @expo/ngrok@^4.1.0
)

echo.
echo ===================================================
echo   Starting Simple Alarm App Server...
echo   Wait for the QR code, then scan it with your
echo   iPhone CAMERA app and tap "Open in Expo Go"!
echo ===================================================
call npx.cmd expo whoami >nul 2>&1
if errorlevel 1 (
    call npx.cmd expo start --tunnel ngrok
) else (
    call npx.cmd expo start --tunnel
)
pause
