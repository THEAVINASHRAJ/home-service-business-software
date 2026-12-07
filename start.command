#!/bin/bash
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Node.js is not installed. Get it from https://nodejs.org (LTS), then run this again."; read -n 1; exit 1; }
PORT=$(grep -E '^PORT=' .env 2>/dev/null | cut -d= -f2); (sleep 2; open "http://localhost:${PORT:-3000}") &
node server.js
