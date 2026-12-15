#!/bin/bash
# Post-deploy check: are the dashboard pages actually served with a body, per encoding, from our Fastly edge?
#
# Why (Alex, 2026-12-13): from ~5:21 to 5:37 PM CT the IAH edge served season.html AND index.html as a 0-byte body to any
# request with Accept-Encoding: gzip (br / plain were fine, 394,888 bytes), so every browser showed a white page. Source
# and Pages build 4cbe709 were fine; the next deploy (d3eacd4) cleared it. With win-prob pushes every ~15 min on game
# days it can recur, and verify_live only reads data/*.json, which never notices a blank HTML page.
#
# Usage: tools/check_pages_html.sh [SHA]
#   SHA given → first wait (≤ PAGES_WAIT_S) until GitHub's latest Pages build is that commit and "built", so we probe the
#   new build and not the old cached one. No SHA → probe now (refresh_and_deploy.sh calls it after verify_live passed).
# Probes the REAL urls (no cache-buster: the bad object sits under the plain URL a phone requests) with gzip, br and
# identity, raw bytes (no --compressed). A probe fails on non-200, a 0-byte body, or a gzip body that doesn't inflate to
# something ending in </html>. On failure: ask GitHub for a Pages rebuild (a fresh deploy is what cleared it on 12/13),
# wait, re-probe, up to PAGES_KICKS times. Fixed by a kick → logged only. Still blank → one line to #fantasy-football.
# Exit 0 ok (or recovered) / 41 still blank / 42 build never reached SHA (logged, not alerted: verify_live owns staleness).
# Log: logs/pages_check.log.  Test knobs: PAGES_BASE, PAGES_NO_KICK=1, PAGES_DRY=1 (print alert, don't post), PAGES_GAP_S.
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export TZ="America/Chicago"
REPO="$(cd "$(dirname "$0")/.." && pwd)"; cd "$REPO" || exit 2
mkdir -p logs; LOG="logs/pages_check.log"
log(){ echo "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"; }
GH_REPO="jangelpicon/settlers-of-the-gridiron"
BASE="${PAGES_BASE:-https://jangelpicon.github.io/settlers-of-the-gridiron}"
PAGES="index.html season.html"
CHANNEL="${PAGES_CHANNEL:-1545227486042783857}"   # #fantasy-football
WAIT_S="${PAGES_WAIT_S:-300}"; KICKS="${PAGES_KICKS:-2}"; GAP_S="${PAGES_GAP_S:-90}"
SHA="${1:-}"

if [ -n "$SHA" ]; then
  short="${SHA:0:7}"; t=0; got=""
  while [ "$t" -lt "$WAIT_S" ]; do
    got="$(gh api "repos/$GH_REPO/pages/builds/latest" --jq '"\(.commit[0:7]) \(.status)"' 2>/dev/null || true)"
    [ "$got" = "$short built" ] && break
    sleep 15; t=$((t + 15))
  done
  if [ "$got" != "$short built" ]; then log "build for $short not live after ${WAIT_S}s (latest: '${got:-?}'), skipped"; exit 42; fi
  sleep 10   # let the purge settle before the first probe repopulates the edge
fi

# one pass over every page × encoding; prints the failures ("" = all good)
probe(){
  local bad="" p enc out code size edge tmp
  tmp="$(mktemp)"
  for p in $PAGES; do
    for enc in gzip br identity; do
      out="$(curl -sS -o "$tmp" -D - -H "Accept-Encoding: $enc" -w '\n__%{http_code} %{size_download}' "$BASE/$p" 2>/dev/null)"
      code="$(printf '%s' "$out" | tail -1 | sed 's/^__//' | cut -d' ' -f1)"
      size="$(printf '%s' "$out" | tail -1 | cut -d' ' -f2)"
      edge="$(printf '%s' "$out" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-served-by"{print $2}' | tail -1)"
      if [ "$code" != 200 ] || [ "${size:-0}" = 0 ]; then
        bad="$bad $p[$enc]=${code:-ERR}/${size:-0}B@${edge:-?}"
      elif [ "$enc" = gzip ] && ! gzip -dc < "$tmp" 2>/dev/null | tail -c 64 | grep -qi '</html>'; then
        bad="$bad $p[gzip]=${size}B-not-inflating@${edge:-?}"
      fi
    done
  done
  rm -f "$tmp"
  printf '%s' "$bad"
}

BAD="$(probe)"
if [ -z "$BAD" ]; then log "ok ${SHA:0:7}"; exit 0; fi
log "BLANK:$BAD"
FIRST="$BAD"
for k in $(seq 1 "$KICKS"); do
  if [ "${PAGES_NO_KICK:-0}" != 1 ]; then
    if gh api -X POST "repos/$GH_REPO/pages/builds" >/dev/null 2>>"$LOG"; then log "kick $k: Pages rebuild requested"
    else log "kick $k: rebuild request FAILED"; fi
  fi
  sleep "$GAP_S"
  BAD="$(probe)"
  if [ -z "$BAD" ]; then log "recovered after kick $k"; exit 0; fi
  log "still blank after kick $k:$BAD"
done

MSG="⚠️ Dashboard is serving a blank page from GitHub's cache ($(date '+%-I:%M %p')):$FIRST. The source is fine; I asked for $KICKS rebuilds and it's still blank. It usually clears on the next deploy; a manual tools/refresh_and_deploy.sh forces one."
if [ "${PAGES_DRY:-0}" = 1 ]; then echo "$MSG"; log "DRY alert printed"; exit 41; fi
python3 - "$CHANNEL" "$MSG" <<'PY' >> "$LOG" 2>&1 || log "alert post FAILED"
import json, sys, os, urllib.request
channel, msg = sys.argv[1], sys.argv[2]
tok = json.load(open(os.path.expanduser("~/.openclaw/openclaw.json")))["channels"]["discord"]["accounts"]["sheldon"]["token"]
req = urllib.request.Request(f"https://discord.com/api/v10/channels/{channel}/messages", method="POST",
    data=json.dumps({"content": msg, "allowed_mentions": {"parse": []}}).encode(),
    headers={"Authorization": "Bot " + tok, "Content-Type": "application/json", "User-Agent": "DiscordBot (openclaw-pages-check, 1)"})
with urllib.request.urlopen(req, timeout=30) as r: print("alert posted", json.loads(r.read()).get("id"))
PY
exit 41
