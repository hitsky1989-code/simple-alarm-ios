@echo off
title Upload Simple Alarm to Free GitHub Mac Builder (Generates SimpleAlarm.ipa)
cd /d "%~dp0"
set "PATH=C:\Program Files\Git\cmd;C:\Program Files\nodejs;%PATH%"

echo =====================================================================
echo   Free iPhone .IPA Builder (No Paid Apple Account & No Mac Needed!)
echo =====================================================================
echo.
echo 1. Open https://github.com/new in your browser (sign up free if needed).
echo 2. Name the repository: simple-alarm-ios
echo 3. Keep it set to PUBLIC (Public repos get FREE unlimited Mac builds).
echo 4. Click "Create repository" and copy the URL ending in .git
echo    (Example: https://github.com/yourname/simple-alarm-ios.git)
echo.
set /p REPO_URL="Paste your GitHub repository URL here and press Enter: "

if "%REPO_URL%"=="" (
    echo No URL entered. Exiting.
    pause
    exit /b 1
)

git init -b main >nul 2>&1
git config user.email "builder@simplealarm.local"
git config user.name "SimpleAlarm Builder"
git add -A
git commit -m "Build SimpleAlarm iOS IPA with AlarmKit" >nul 2>&1
git branch -M main
git remote remove origin >nul 2>&1
git remote add origin "%REPO_URL%"

echo.
echo Uploading project to GitHub (a GitHub sign-in window may pop up)...
git push -u origin main --force

echo.
echo =====================================================================
echo   DONE! Now open your GitHub repository in your browser, click the
echo   "Actions" tab at the top, wait ~8-10 minutes for the green checkmark,
echo   and click "SimpleAlarm-iOS-IPA" at the bottom to download your .ipa!
echo =====================================================================
pause
