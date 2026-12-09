#!/usr/bin/env sh
# Runs the browser E2E suites against a locally running Unifia.
#
# Requirements: Node 22+ (global WebSocket), Chrome/Chromium, a running
# `unifia` server with real OpenCode/dsh data, and the session ids the suites
# expect (override with E2E_SESSION per suite or edit the defaults).
set -e
cd "$(dirname "$0")"

NODE="${NODE_BIN:-node}"
CHROME="${CHROME_BIN:-/usr/bin/google-chrome-stable}"
BASE="${UNIFIA_BASE:-http://127.0.0.1:3000}"

command -v "$NODE" >/dev/null 2>&1 || { echo "node not found (set NODE_BIN)"; exit 1; }
[ -x "$CHROME" ] || { echo "chrome not found at $CHROME (set CHROME_BIN)"; exit 1; }
TOKEN="${UNIFIA_TOKEN:-$(cat "$HOME/.local/state/unifia/token" 2>/dev/null || true)}"
PROBE="$BASE/"
[ -n "$TOKEN" ] && PROBE="$BASE/?token=$TOKEN"
curl -fsS -o /dev/null "$PROBE" || { echo "Unifia is not reachable at $BASE (token?)"; exit 1; }

mkdir -p /tmp/unifia-e2e
status=0
for suite in ui-dock-test ui-goal-test ui-image-test ui-effort-test ui-oc-goal-test ui-extras-test ui-nodes-test ui-gestures-test ui-pwa-test; do
  echo "=== $suite"
  UNIFIA_BASE="$BASE" CHROME_BIN="$CHROME" "$NODE" "$suite.mjs" || status=1
done
exit $status
