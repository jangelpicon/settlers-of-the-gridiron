#!/bin/bash
# Cron wrapper for tools/playoff_report.js — OpenClaw command cron for #fantasy-football.
# Jose 2026-12-04: playoff picture the day before game days (Wed before TNF, Sat before the Sunday slate); season mode
# through Week 15, playoff mode W16–18, silent once the title is announced.
# Jose 2026-12-05 "make a visual instead": the post is a PNG (build/playoff.html → headless Chrome → outbox/playoff_picture.png)
# sent through the Discord REST API with the sheldon bot token, one caption line. stdout is then NO_REPLY so the cron's
# announce stays silent; if the image path fails the text report is printed and announced instead (never a silent miss).
set -uo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
export TZ="America/Chicago"
REPO="$(cd "$(dirname "$0")/.." && pwd)"; cd "$REPO" || exit 2
mkdir -p logs build outbox
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
CHANNEL="${PLAYOFF_CHANNEL:-1545227486042783857}"
HTML="$REPO/build/playoff.html"; PNG="$REPO/outbox/playoff_picture.png"
rm -f "$HTML" "$PNG"
TEXT="$(node tools/playoff_report.js --html "$HTML" "$@" 2>logs/playoff_report.err)"; RC=$?
echo "$(date '+%F %T %Z') rc=$RC chars=${#TEXT}" >> logs/playoff_report.log
if [ "$RC" != 0 ]; then echo "⚠️ Playoff picture failed (rc=$RC): $(tail -1 logs/playoff_report.err)"; exit 0; fi
if [ "$TEXT" = "NO_REPLY" ] || [ ! -s "$HTML" ]; then echo "$TEXT"; exit 0; fi   # season over (or no graphic) → the text decides
H="$(grep -o 'height:[0-9]*' "$HTML" | head -1 | cut -d: -f2)"
"$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 --window-size="1080,${H:-2200}" --screenshot="$PNG" "file://$HTML" >/dev/null 2>&1
# caption: the headline + Jose's teams' lines, so the phone notification already says what matters
CAPTION="$(printf '%s\n' "$TEXT" | awk 'NR==1{print; next} /^★ /{print}' | sed 's/^★ //' | head -3)"
if [ -s "$PNG" ] && python3 - "$PNG" "$CHANNEL" "$CAPTION" <<'PY' >> logs/playoff_report.log 2>&1
import json, sys, uuid, urllib.request, os
png, channel, caption = sys.argv[1], sys.argv[2], sys.argv[3]
tok = json.load(open(os.path.expanduser("~/.openclaw/openclaw.json")))["channels"]["discord"]["accounts"]["sheldon"]["token"]
payload = {"content": caption, "allowed_mentions": {"parse": []}, "attachments": [{"id": 0, "filename": "playoff_picture.png"}]}
b = "----pp" + uuid.uuid4().hex; body = bytearray()
body += f'--{b}\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: application/json\r\n\r\n{json.dumps(payload)}\r\n'.encode()
body += f'--{b}\r\nContent-Disposition: form-data; name="files[0]"; filename="playoff_picture.png"\r\nContent-Type: image/png\r\n\r\n'.encode()
body += open(png, "rb").read() + b"\r\n" + f"--{b}--\r\n".encode()
req = urllib.request.Request(f"https://discord.com/api/v10/channels/{channel}/messages", data=bytes(body), method="POST",
    headers={"Authorization": "Bot " + tok, "Content-Type": f"multipart/form-data; boundary={b}", "User-Agent": "DiscordBot (openclaw-playoff-picture, 1)"})
with urllib.request.urlopen(req, timeout=60) as r: print("posted", json.loads(r.read()).get("id"))
PY
then echo "NO_REPLY"; else echo "$TEXT"; fi
