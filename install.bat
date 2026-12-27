@echo off
setlocal
title FanDaiGemini Install
cd /d "%~dp0"

rem 所有缓存 / 临时文件都留在 D 盘项目目录
set "TEMP=%~dp0_tmp"
set "TMP=%~dp0_tmp"
if not exist "%TEMP%" mkdir "%TEMP%"
set "NPM_CONFIG_CACHE=%~dp0_tmp\npm-cache"
set "NPM_CONFIG_UPDATE_NOTIFIER=false"
set "NPM_CONFIG_FUND=false"

set "NPM_CMD=D:\node\npm.cmd"
if not exist "%NPM_CMD%" set "NPM_CMD=npm.cmd"

echo [FanDaiGemini] 正在安装服务端依赖（缓存目录：%NPM_CONFIG_CACHE%）...
echo.
cd /d "%~dp0server"
call "%NPM_CMD%" install --no-audit --no-fund
if errorlevel 1 (
  echo.
  echo [FanDaiGemini] 依赖安装失败，请查看上面的 npm 报错信息。
  pause
  exit /b 1
)
echo.
echo [FanDaiGemini] 依赖已就绪。接下来：
echo   1. 双击 start-server.bat 启动本地桥，保持窗口不要关闭
echo   2. 打开 Edge，地址栏输入 edge://extensions 回车，打开“开发人员模式”
echo   3. 点“加载解压缩的扩展”，选择本项目的 extension 文件夹：
echo      %~dp0extension
echo   4. 在同一浏览器打开 https://gemini.google.com/image 并登录 Google 账号
echo   5. 点工具栏的 FanDaiGemini 扩展图标，显示“已同步 / 已就绪”即可使用
echo.
pause
