@echo off
setlocal
title FanDaiGemini Server
cd /d "%~dp0"

rem 所有缓存 / 临时文件都留在 D 盘项目目录
set "TEMP=%~dp0_tmp"
set "TMP=%~dp0_tmp"
if not exist "%TEMP%" mkdir "%TEMP%"
set "NPM_CONFIG_CACHE=%~dp0_tmp\npm-cache"
set "NODE_COMPILE_CACHE=%~dp0_tmp\node-compile-cache"

set "NODE_BIN=D:\node\node.exe"
if not exist "%NODE_BIN%" set "NODE_BIN=node"

if /i "%~1"=="mock" (
  set "FANDAI_MOCK=1"
  echo [FanDaiGemini] 离线自检模式（mock 引擎，不访问 Gemini）
)

echo [FanDaiGemini] 正在启动本地桥：http://127.0.0.1:8787
echo [FanDaiGemini] 本机控制台：http://127.0.0.1:8787/  （关闭本窗口即停止服务）
echo.
chcp 65001 >nul
"%NODE_BIN%" "%~dp0server\server.mjs"
chcp 936 >nul
echo.
echo [FanDaiGemini] 服务已退出。
pause
