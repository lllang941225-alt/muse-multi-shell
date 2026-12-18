@echo off
rem Muse multi-account shell - assemble Windows portable package.
rem Downloads Electron runtime + Xray core (built-in VLESS support),
rem assembles portable folder, sets exe icon, zips it.
rem Downloads are cached in .build-cache with resume, so re-running
rem after a slow/interrupted download does not start from zero.
setlocal
set ELECTRON_VERSION=38.2.0
set XRAY_VERSION=25.3.6
set RCEDIT_VERSION=2.0.0
set ROOT=%~dp0
set BUILD=%ROOT%.build-win
set CACHE=%ROOT%.build-cache
set APPDIR=%BUILD%\muse-multi-shell

rem Read shell version from src\package.json for the banner.
set SHELL_VERSION=unknown
for /f "tokens=2 delims=:," %%v in ('findstr /c:"\"version\"" "%ROOT%src\package.json"') do set SHELL_VERSION=%%~v
set SHELL_VERSION=%SHELL_VERSION: =%
set SHELL_VERSION=%SHELL_VERSION:"=%

echo ============================================
echo  Muse Multi-Account Shell v%SHELL_VERSION% - building
echo ============================================

rem Warn loudly on non-ASCII (e.g. Chinese) paths: Expand-Archive and
rem some tools silently fail there, producing a broken package.
powershell -NoProfile -Command "if ('%ROOT%' -match '[^\x00-\x7F]') { exit 3 } else { exit 0 }"
if errorlevel 3 (
  echo.
  echo WARNING: This folder path contains non-English characters:
  echo   %ROOT%
  echo Packaging tools often fail silently on such paths.
  echo STRONGLY recommended: move this whole folder to a plain
  echo English path like D:\muse-shell and run build-v3.bat there.
  echo.
  choice /C YN /M "Continue anyway"
  if errorlevel 2 exit /b 1
)

if exist "%BUILD%" rmdir /s /q "%BUILD%"
if not exist "%CACHE%" mkdir "%CACHE%"
mkdir "%APPDIR%\resources\app"
mkdir "%APPDIR%\resources\xray"

echo [1/6] Electron v%ELECTRON_VERSION% (about 120MB)...
call :fetch "https://github.com/electron/electron/releases/download/v%ELECTRON_VERSION%/electron-v%ELECTRON_VERSION%-win32-x64.zip" "%CACHE%\electron.zip" 100000000
if errorlevel 1 goto :download_failed

echo [2/6] Xray core v%XRAY_VERSION% (built-in VLESS node support)...
call :fetch "https://github.com/XTLS/Xray-core/releases/download/v%XRAY_VERSION%/Xray-windows-64.zip" "%CACHE%\xray.zip" 5000000
if errorlevel 1 goto :download_failed

echo [3/6] Extracting Electron...
powershell -NoProfile -Command "Expand-Archive -Path '%CACHE%\electron.zip' -DestinationPath '%APPDIR%' -Force"
if errorlevel 1 goto :failed
if not exist "%APPDIR%\electron.exe" (
  echo.
  echo BUILD FAILED: electron.exe missing after extraction.
  echo The cached download may be incomplete/corrupt, or the path
  echo contains non-English characters. Delete .build-cache and
  echo retry from a plain English path like D:\muse-shell
  pause
  exit /b 1
)
if exist "%APPDIR%\resources\default_app.asar" del "%APPDIR%\resources\default_app.asar"

echo [4/6] Extracting Xray and copying app files...
powershell -NoProfile -Command "Expand-Archive -Path '%CACHE%\xray.zip' -DestinationPath '%BUILD%\xray-unzip' -Force"
if errorlevel 1 goto :failed
copy /y "%BUILD%\xray-unzip\xray.exe" "%APPDIR%\resources\xray\xray.exe" >nul
if not exist "%APPDIR%\resources\xray\xray.exe" goto :failed
xcopy /e /i /y "%ROOT%src" "%APPDIR%\resources\app" >nul
copy /y "%ROOT%README-*.md" "%APPDIR%\" >nul
ren "%APPDIR%\electron.exe" MuseMultiShell.exe
if not exist "%APPDIR%\MuseMultiShell.exe" goto :failed

echo [5/6] Setting exe icon (optional, failure is OK)...
call :fetch "https://github.com/electron/rcedit/releases/download/v%RCEDIT_VERSION%/rcedit-x64.exe" "%CACHE%\rcedit-x64.exe" 100000
if errorlevel 1 (
  echo WARNING: rcedit download failed, exe keeps default icon. App still works.
) else (
  "%CACHE%\rcedit-x64.exe" "%APPDIR%\MuseMultiShell.exe" --set-icon "%ROOT%src\assets\icon.ico"
  if errorlevel 1 echo WARNING: icon set failed, exe keeps default icon. App still works.
)

echo [6/6] Zipping portable package...
powershell -NoProfile -Command "Compress-Archive -Path '%APPDIR%' -DestinationPath '%ROOT%muse-multi-shell-windows-portable.zip' -Force"
if errorlevel 1 goto :failed
if not exist "%ROOT%muse-multi-shell-windows-portable.zip" goto :failed

echo.
echo DONE. Unzip muse-multi-shell-windows-portable.zip and double-click MuseMultiShell.exe
pause
exit /b 0

rem :fetch URL DEST MINSIZE - use cache when big enough, else download
rem with resume (-C -) so a slow link keeps its progress.
:fetch
set FETCH_SIZE=0
if exist "%~2" for %%f in ("%~2") do set FETCH_SIZE=%%~zf
if %FETCH_SIZE% GEQ %~3 (
  echo   Using cached %~nx2 (%FETCH_SIZE% bytes), skipping download.
  exit /b 0
)
echo   Downloading %~nx2 (resume supported, slow links keep progress)...
curl -L --retry 3 -C - -o "%~2" "%~1"
if errorlevel 1 exit /b 1
set FETCH_SIZE=0
for %%f in ("%~2") do set FETCH_SIZE=%%~zf
if %FETCH_SIZE% LSS %~3 (
  echo   Downloaded file too small (%FETCH_SIZE% bytes), likely incomplete.
  exit /b 1
)
exit /b 0

:download_failed
echo.
echo DOWNLOAD FAILED. GitHub may be unreachable or too slow - turn on
echo your proxy/VPN (TUN) with a fast node and run again. Partial
echo downloads in .build-cache are kept and resumed automatically.
pause
exit /b 1

:failed
echo.
echo BUILD FAILED. See the error above, fix it and run again.
pause
exit /b 1
