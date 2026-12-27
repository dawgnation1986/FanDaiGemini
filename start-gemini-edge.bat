@echo off
setlocal
title FanDaiGemini Edge
cd /d "%~dp0"

rem 专用 Edge 窗口：配置目录放在 D 盘项目内，并关闭 Google 的设备绑定会话（DBSC），
rem 否则 Google 会拒绝把登录态交给本机 Node 服务使用。
set "TEMP=%~dp0_tmp"
set "TMP=%~dp0_tmp"
if not exist "%TEMP%" mkdir "%TEMP%"

set "EDGE_BIN="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "EDGE_BIN=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE_BIN if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "EDGE_BIN=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE_BIN if exist "D:\Microsoft\Edge\Application\msedge.exe" set "EDGE_BIN=D:\Microsoft\Edge\Application\msedge.exe"
if not defined EDGE_BIN (
  echo [FanDaiGemini] 没有找到 Microsoft Edge，请确认已安装 Edge。
  pause
  exit /b 1
)

echo [FanDaiGemini] 正在用专用配置目录启动 Edge：%~dp0_edge-profile
echo   - 这是一个独立的 Edge 窗口，不影响你平时用的 Edge 配置
echo   - 第一次使用需要在这个窗口里：
echo     1^) 地址栏输入 edge://extensions 回车，打开“开发人员模式”
echo     2^) 点“加载解压缩的扩展”，选择 %~dp0extension
echo     3^) 打开 https://gemini.google.com/image 并登录 Google 账号
echo     4^) 登录后点工具栏的 FanDaiGemini 扩展图标，看到“已同步 / 已就绪”即可
echo   - 平时用 Gemini 生图/同步登录态就保持这个窗口开着
echo.
start "" "%EDGE_BIN%" --user-data-dir="%~dp0_edge-profile" --disable-features=EnableBoundSessionCredentials,DeviceBoundSessions --no-first-run --no-default-browser-check --window-size=1360,900 "https://gemini.google.com/image"
timeout /t 6 >nul
echo [FanDaiGemini] Edge 已启动。
pause
