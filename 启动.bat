@echo off
cd /d %~dp0
title 局域网视频播放器
echo 正在启动局域网视频播放器...
echo.
echo 启动后请查看下方输出的实际访问地址。
echo 关闭此窗口即停止服务。
echo.
node.exe bundle.js
pause