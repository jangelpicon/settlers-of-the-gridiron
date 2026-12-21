#!/bin/bash
# Cron wrapper for tools/wire_pickup.js — automatic free-agent pickups (Jose 2026-12-13: "sunday morning checks and picks
# need to be early before anyone even has the chance to look. these should be automatic and not require my approval").
# OpenClaw COMMAND cron (no LLM): stdout is announced to #fantasy-football; "NO_REPLY" keeps it silent.
#
# Steps: wait out a running deploy (same lock as refresh_and_deploy.sh) → sync rosters + ESPN pool → refresh projections +
# injury status (ESPN/Sleeper, matchups skipped: 50 s → ~6 s) → run the pickup job with --execute → print its text.
# Any refresh failure is reported in the post, never swallowed; a stale snapshot is NOT acted on (the job needs fresh injury flags).
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export TZ="America/Chicago"
REPO="$(cd "$(dirname "$0")/.." && pwd)"; cd "$REPO" || exit 2
mkdir -p logs
LOCK="logs/.refresh_and_deploy.lock"
for i in $(seq 1 20); do [ -d "$LOCK" ] || break; sleep 15; done     # a deploy in progress: wait up to 5 min, then go anyway
# one pickup run at a time (two crons can land on the same minute): a second run exits silently
MYLOCK="logs/.wire_pickup.lock"
if ! mkdir "$MYLOCK" 2>/dev/null; then
  OLD="$(cat "$MYLOCK/pid" 2>/dev/null || true)"
  if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then echo "NO_REPLY"; exit 0; fi
  rm -rf "$MYLOCK"; mkdir "$MYLOCK"
fi
echo $$ > "$MYLOCK/pid"; trap 'rm -rf "$MYLOCK"' EXIT
STAMP="$(date '+%F %T %Z')"
# SACK OF WHEAT shut-off (Jose 2026-12-20: "ur done is still active with its current settings and SOW is shut off"). SOW is
# out of the playoffs; Week 15 is its last game, Monday Dec 21 (MNF) its last pickup window. From Tue Dec 22 00:00 CT this job
# runs for ur done only. The pending SOW waiver claim (Prescott for Higbee) is never touched: wire_pickup.js protects a
# pending claim's drop man anyway. FFL_FREEZE_AT overrides the date for testing.
FREEZE_AT="${FFL_FREEZE_AT:-2026-12-22 00:00:00}"
TEAM_ARGS=()
if [ "$(date +%s)" -ge "$(date -j -f '%Y-%m-%d %H:%M:%S' "$FREEZE_AT" +%s)" ]; then TEAM_ARGS=(--team "ur done"); fi
if ! python3 tools/sync_league.py >logs/wire_pickup.sync.out 2>&1; then
  echo "⚠️ Wire pickup $STAMP: ESPN roster sync failed, no moves made. $(tail -1 logs/wire_pickup.sync.out)"; exit 0
fi
if ! FFL_SKIP_MATCHUPS=1 python3 tools/refresh_projections.py >logs/wire_pickup.proj.out 2>&1; then
  echo "⚠️ Wire pickup $STAMP: projection/injury refresh failed, no moves made (stale injury flags are not acted on). $(tail -1 logs/wire_pickup.proj.out)"; exit 0
fi
: > logs/wire_pickup.err     # fresh stderr per run, so a crash report never quotes a previous run
# ${arr[@]+"${arr[@]}"}: macOS bash 3.2 + set -u treats an EMPTY array expansion as unbound (crashed 2026-12-20 11:47)
OUT="$(NODE_PATH=./node_modules node tools/wire_pickup.js --execute ${TEAM_ARGS[@]+"${TEAM_ARGS[@]}"} "$@" 2>logs/wire_pickup.err)"; RC=$?
echo "$STAMP rc=$RC $(printf '%s' "$OUT" | head -1)" >> logs/wire_pickup.runs.log
if [ "$RC" != 0 ]; then echo "⚠️ Wire pickup $STAMP crashed (rc=$RC): $(tail -1 logs/wire_pickup.err)"; exit 0; fi
printf '%s\n' "$OUT"
