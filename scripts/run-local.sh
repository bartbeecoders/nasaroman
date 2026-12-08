#!/bin/bash
set -euo pipefail

#===============================================================================
# Roman Image Explorer - run it on this computer
#===============================================================================
# Starts the Node server, which checks NASA, downloads the images into data/
# and serves the site. There is nothing to install: Node 20+ is all it needs.
#
# Usage:
#   scripts/run-local.sh [start|open|sync|status|clean]
#
#   start    run the server in this terminal (default; Ctrl+C stops it)
#   open     start it and open the site in your browser
#   sync     ask a running server to check NASA right now
#   status   show what a running server has
#   clean    delete the downloaded images and the catalogue (data/)
#
# Settings (environment variables):
#   PORT=8130              port to listen on
#   SYNC_INTERVAL_MIN=30   how often NASA is checked
#   CACHE_MAX_MB=2560      disk space the downloaded images may use
#   DATA_DIR=./data        where the catalogue and the images are kept
#===============================================================================

HOME_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HOME_DIR"

COMMAND="${1:-start}"
export PORT="${PORT:-8130}"
export DATA_DIR="${DATA_DIR:-$HOME_DIR/data}"
URL="http://localhost:$PORT/"

check_node() {
  command -v node >/dev/null 2>&1 || { echo "node not found: install Node.js 20 or newer"; exit 1; }
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [[ "$major" -ge 20 ]] || { echo "Node.js 20 or newer is needed (found $(node --version))"; exit 1; }
}

port_busy() {
  node -e 'const s=require("net").connect(+process.argv[1],"127.0.0.1");s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1))' "$PORT"
}

open_browser() {
  # Wait until the server answers, then open the default browser.
  (
    for _ in $(seq 1 50); do
      if port_busy; then
        if command -v xdg-open >/dev/null 2>&1; then xdg-open "$URL" >/dev/null 2>&1
        elif command -v open >/dev/null 2>&1; then open "$URL"
        else echo "Open $URL in your browser"; fi
        exit 0
      fi
      sleep 0.2
    done
  ) &
}

start() {
  check_node
  if port_busy; then
    echo "Port $PORT is already in use. Is the site already running?  $URL"
    echo "Use another port with:  PORT=8140 $0"
    exit 1
  fi
  echo "==> Roman Image Explorer on $URL   (Ctrl+C stops)"
  echo "    images and catalogue: $DATA_DIR"
  exec node server/server.js
}

# Prints the response body; explains itself on stderr when that fails.
api() {
  command -v curl >/dev/null 2>&1 || { echo "curl not found" >&2; exit 1; }
  local body status
  body="$(curl -sS -w '\n%{http_code}' "$@" 2>/dev/null)" || { echo "No server answering on $URL - start it with: $0" >&2; exit 1; }
  status="${body##*$'\n'}"
  body="${body%$'\n'*}"
  if [[ "$status" != 2* ]]; then
    # The server explains refusals (for example the once-a-minute limit) as {"error": "..."}.
    echo "$body" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.error(JSON.parse(s).error)}catch{console.error("The server answered with an error.")}})' >&2
    exit 1
  fi
  printf '%s\n' "$body"
}

main() {
  case "$COMMAND" in
    start)  start ;;
    open)   check_node; open_browser; start ;;
    sync)
      check_node
      api -X POST "${URL}api/sync" | node -e '
        let s = "";
        process.stdin.on("data", (d) => { s += d; }).on("end", () => {
          if (!s.trim()) return;                    // api() already explained the failure
          const d = JSON.parse(s);
          console.log(`${d.items.length} images; ` + d.sync.sources.map((x) => `${x.name}: ${x.ok ? x.count : "FAILED (" + x.error + ")"}`).join(", "));
        });' ;;
    status) check_node; api "${URL}api/health" ;;
    clean)
      if port_busy; then echo "Stop the server first (it is using $DATA_DIR)."; exit 1; fi
      [[ -d "$DATA_DIR" ]] || { echo "Nothing to clean."; exit 0; }
      read -r -p "Delete $DATA_DIR ($(du -sh "$DATA_DIR" | cut -f1))? [y/N] " answer
      if [[ "$answer" =~ ^[Yy]$ ]]; then rm -rf -- "$DATA_DIR"; echo "Deleted."; else echo "Kept."; fi ;;
    *)
      echo "Unknown command: $COMMAND"
      echo "Usage: $0 [start|open|sync|status|clean]"
      exit 1 ;;
  esac
}

main "$@"
