#!/bin/bash
# tools/season_shutdown.sh [--moves-only] [--dry-run]
# Jose 2026-12-20 (#fantasy-football): "after this week, stop any further roster moves, when season is over, stop activity.
# do not cancel the waiver claim i made with higbee."
#   --moves-only : disable the three ffl-wire-pickup-* crons (automatic adds/drops) and the Tuesday waivers/trades report.
#                  NOT scheduled (Jose 2026-12-20 clarified: ur done keeps all its automation through the playoffs; only
#                  SACK OF WHEAT stops, handled by the date guard in wire_pickup.sh). Kept as a manual lever.
#   (default)    : season over. Disable every ffl-*/fantasy-* OpenClaw cron and stop the two launchd agents
#                  (com.jose.fantasy-refresh-deploy, com.jose.fantasy-winprob-log). Scheduled once: Tue 2027-01-12 10:00 CT,
#                  after Week 18 (the league's championship week) stamps final (cron ffl-season-shutdown).
# Nothing is deleted: crons are disabled (re-enable for next season), launchd agents are bootout + disabled via launchd's
# own override db, so the plist files and their manifest hashes are untouched (no tripwire drift). The pending ESPN waiver
# claim is never touched by this script: it only talks to OpenClaw cron and launchd, never to ESPN.
# OpenClaw COMMAND cron: stdout is announced to #fantasy-football.
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export TZ="America/Chicago"
MODE=all; DRY=0
for a in "$@"; do case "$a" in --moves-only) MODE=moves;; --dry-run) DRY=1;; esac; done
if [ "$MODE" = moves ]; then RE='^(ffl-wire-pickup-|fantasy-weekly-tuesday-waivers-trades$)'; TITLE="Roster moves frozen"; else RE='^(ffl-|fantasy-)'; TITLE="Fantasy season shutdown"; fi
STAMP="$(date '+%a %b %-d %-I:%M %p %Z')"
run() { if [ "$DRY" = 1 ]; then echo "    would: $*"; return 0; fi; "$@"; }
out=()
# 1. OpenClaw crons
LIST="$(openclaw cron list --agent sheldon --json 2>/dev/null)" || { echo "⚠️ $TITLE $STAMP: could not list OpenClaw crons, nothing changed."; exit 0; }
MATCH="$(printf '%s' "$LIST" | python3 -I -c '
import json,sys,re
d=json.load(sys.stdin); jobs=d if isinstance(d,list) else d.get("jobs",d); re_=re.compile(sys.argv[1])
for j in jobs:
    n=j.get("name","")
    if re_.search(n) and n not in ("ffl-moves-freeze","ffl-season-shutdown"): print(("on " if j.get("enabled") else "off ")+j["id"]+" "+n)
' "$RE")"
done_=0; skipped=0; failed=0
while IFS= read -r line; do
  [ -z "$line" ] && continue
  st="${line%% *}"; rest="${line#* }"; id="${rest%% *}"; name="${rest#* }"
  if [ "$st" = off ]; then skipped=$((skipped+1)); out+=("  · $name: already off"); continue; fi
  if run openclaw cron edit "$id" --disable >/dev/null 2>&1; then done_=$((done_+1)); out+=("  · $name: off"); else failed=$((failed+1)); out+=("  · $name: ⚠️ disable failed"); fi
done <<< "$MATCH"
# 2. launchd agents (season end only)
if [ "$MODE" = all ]; then
  UIDN="$(id -u)"
  for l in com.jose.fantasy-refresh-deploy com.jose.fantasy-winprob-log; do
    run launchctl bootout "gui/$UIDN/$l" >/dev/null 2>&1
    if run launchctl disable "gui/$UIDN/$l"; then out+=("  · launchd $l: stopped + disabled (plist kept)"); else out+=("  · launchd $l: ⚠️ disable failed"); fi
  done
  AUD="$HOME/.hermes/cron/jobs.audit.jsonl"; TS="$(date +%Y%m%d_%H%M%S)"
  if [ "$DRY" = 0 ] && [ -f "$AUD" ]; then
    cp "$AUD" "$AUD.bak.fantasy-season-shutdown-$TS"; cp "$HOME/.hermes/cron/jobs.manifest.json" "$HOME/.hermes/cron/jobs.manifest.json.bak.fantasy-season-shutdown-$TS" 2>/dev/null
    python3 -I - "$AUD" <<'PY'
import json,sys,datetime
ts=datetime.datetime.now().astimezone().isoformat(timespec="seconds")
e={"event":"attribution","actor":"sheldon (fantasy season shutdown cron, Jose instruction 2026-12-20)","ts":ts,
   "action":"season over: launchctl bootout + disable com.jose.fantasy-refresh-deploy and com.jose.fantasy-winprob-log; plist files and manifest hashes untouched; all ffl-*/fantasy-* OpenClaw crons disabled (not deleted). Re-enable for the 2027 season.",
   "findings":{}}
open(sys.argv[1],"a").write(json.dumps(e)+"\n")
PY
    out+=("  · audit: attribution appended, manifest hashes unchanged")
  fi
fi
echo "🏁 $TITLE · $STAMP"
echo
echo "Crons turned off: $done_ (already off: $skipped, failed: $failed)"
printf '%s\n' "${out[@]}"
echo
if [ "$MODE" = moves ]; then
  echo "No more automatic adds or drops from here. Lineup setting, the Sunday lineup post, the playoff picture and the site refresh keep running until the season ends."
  echo "Your pending Higbee claim was not touched (this script never talks to ESPN)."
else
  echo "Season over: all fantasy automation is stopped. Nothing was deleted; say the word next season and it all comes back."
fi
[ "$DRY" = 1 ] && echo "(dry run, nothing changed)"
exit 0
