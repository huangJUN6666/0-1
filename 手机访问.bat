@echo off
chcp 65001 >nul
title 0-1 · 手机访问模式
cd /d "%~dp0"

rem 手机（iPhone / 安卓浏览器）要连进来，服务就不能只绑 127.0.0.1。
rem 这个窗口会把「手机该打开哪个地址」直接打在屏幕上，照着输进 Safari 就行。
rem 关掉这个窗口 = 手机立刻连不上，这是有意的。

set ALPHA_LAN=1

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   没找到 node。这台机器上装过 Node 才能用这个脚本；
  echo   或者直接用 dist\0-1.exe（那一版默认只绑本机，手机连不上）。
  echo.
  pause
  exit /b 1
)

node server.js --lan
pause
