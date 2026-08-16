#!/usr/bin/env bash
# ODWiki local preview launcher (macOS / Linux)
# Usage: bash 启动本地预览.sh [port]     (or: chmod +x 启动本地预览.sh && ./启动本地预览.sh)
cd "$(dirname "$0")"
echo "Starting ODWiki preview server at http://localhost:8099/"
echo "(Press Ctrl+C to stop the server.)"
node preview-server.js "$@"
