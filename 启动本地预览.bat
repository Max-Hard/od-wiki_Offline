@echo off
cd /d "%~dp0"
echo Starting ODWiki preview server at http://localhost:8099/
echo (Press Ctrl+C to stop the server.)
node "%~dp0preview-server.js"
pause
