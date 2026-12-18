@echo off
rem Muse multi-account shell v1.1.0 - assemble Windows portable package.
rem Downloads Electron runtime + Xray core (built-in VLESS support),
rem assembles portable folder, sets exe icon, zips it.
setlocal
set ELECTRON_VERSION=38.2.0
set XRAY_VERSION=25.3.6
set RCEDIT_VERSION=2.0.0
set ROOT=%~dp0
set BUILD=%ROOT%.build-win
set APPDIR=%BUILD%\muse-multi-shell

echo ============================================
echo  Muse Multi-Account Shell v1.1.0 - building
echo ============================================
if exist "%BUILD%" rmdir /s /q "%BUILD%"
mkdir "%APPDIR%\resources\app"
mkdir "%APPDIR%\resources\xray"

echo [1/6] Downloading Electron v%ELECTRON_VERSION% (about 120MB, please wait)...
curl -L --retry 2 -o "%BUILD%\electron.zip" "https://github.com/electron/electron/releases/download/v%ELECTRON_VERSION%/electron-v%ELECTRON_VERSION%-win32-x64.zip"
if errorlevel 1 goto :download_failed

echo [2/6] Downloading Xray core v%XRAY_VERSION% (built-in VLESS node support)...
curl -L --retry 2 -o "%BUILD%\xray.zip" "https://github.com/XTLS/Xray-core/releases/download/v%XRAY_VERSION%/Xray-windows-64.zip"
if errorlevel 1 goto :download_failed

echo [3/6] Extracting Electron...
powershell -Command "Expand-Archive -Path '%BUILD%\electron.zip' -DestinationPath '%APPDIR%' -Force"
if errorlevel 1 goto :failed
if exist "%APPDIR%\resources\default_app.asar" del "%APPDIR%\resources\default_app.asar"

echo [4/6] Extracting Xray and copying app files...
powershell -Command "Expand-Archive -Path '%BUILD%\xray.zip' -DestinationPath '%BUILD%\xray-unzip' -Force"
if errorlevel 1 goto :failed
copy /y "%BUILD%\xray-unzip\xray.exe" "%APPDIR%\resources\xray\xray.exe" >nul
if not exist "%APPDIR%\resources\xray\xray.exe" goto :failed
xcopy /e /i /y "%ROOT%src" "%APPDIR%\resources\app" >nul
copy /y "%ROOT%README-*.md" "%APPDIR%\" >nul
ren "%APPDIR%\electron.exe" MuseMultiShell.exe

echo [5/6] Setting exe icon (optional, failure is OK)...
curl -sL --retry 2 -o "%BUILD%\rcedit-x64.exe" "https://github.com/electron/rcedit/releases/download/v%RCEDIT_VERSION%/rcedit-x64.exe"
if errorlevel 1 (
  echo WARNING: rcedit download failed, exe keeps default icon. App still works.
) else (
  "%BUILD%\rcedit-x64.exe" "%APPDIR%\MuseMultiShell.exe" --set-icon "%ROOT%src\assets\icon.ico"
  if errorlevel 1 echo WARNING: icon set failed, exe keeps default icon. App still works.
)

echo [6/6] Zipping portable package...
powershell -Command "Compress-Archive -Path '%APPDIR%' -DestinationPath '%ROOT%muse-multi-shell-windows-portable.zip' -Force"
if errorlevel 1 goto :failed

echo.
echo DONE. Unzip muse-multi-shell-windows-portable.zip and double-click MuseMultiShell.exe
pause
exit /b 0

:download_failed
echo.
echo DOWNLOAD FAILED. GitHub may be unreachable - turn on your proxy/VPN and run again.
pause
exit /b 1

:failed
echo.
echo BUILD FAILED. See the error above, fix it and run again.
pause
exit /b 1
