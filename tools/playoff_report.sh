#!/bin/bash
# Cron wrapper for tools/playoff_report.js — OpenClaw command cron, stdout is announced to #fantasy-football.
# Jose 2026-12-04: playoff picture the day before game days (Wed before TNF, Sat before the Sunday slate); season mode
# through Week 15, playoff mode W16–18, silent (NO_REPLY) once the title is announced. Node resolves jsdom from the repo.
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export TZ="America/Chicago"
REPO="$(cd "$(dirname "$0")/.." && pwd)"; cd "$REPO" || exit 2
mkdir -p logs
OUT="$(node tools/playoff_report.js "$@" 2>logs/playoff_report.err)"; RC=$?
echo "$(date '+%F %T %Z') rc=$RC chars=${#OUT}" >> logs/playoff_report.log
if [ "$RC" != 0 ]; then echo "⚠️ Playoff picture failed (rc=$RC): $(tail -1 logs/playoff_report.err)"; exit 0; fi
echo "$OUT"
