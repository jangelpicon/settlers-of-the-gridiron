#!/usr/bin/env python3
"""Render the pending-claims confirmation card (phone width) from a claims report JSON → PNG via headless Chrome.
Usage: render_claims_card.py <report.json> <out.png> [title]"""
import json, sys, subprocess, http.server, threading, socketserver, os, datetime, html
rep = json.load(open(sys.argv[1])); out = sys.argv[2]; title = sys.argv[3] if len(sys.argv) > 3 else "ESPN pending waiver claims"
CT = datetime.timezone(datetime.timedelta(hours=-6))
def ct(ms): return datetime.datetime.fromtimestamp(ms/1000, CT).strftime("%a %-m/%-d %-I:%M %p") if ms else "?"
when = datetime.datetime.now(CT).strftime("%a %b %-d, %-I:%M %p CT")
rows = []
for t in rep["teams"]:
    rows.append(f"<h2>{html.escape(t['name'])}<span>team {t['teamId']} · {len(t['afterNamed'])} pending</span></h2>")
    if not t["afterNamed"]: rows.append("<div class='none'>no pending claims</div>")
    # plan order = the sheet's priority order; match by add+drop names (rows already pending from an earlier run carry no post id)
    order = [(r["add"], r["drop"]) for r in t.get("rows", [])]
    listed = sorted(t["afterNamed"], key=lambda c: order.index((c["add"], c["drop"])) if (c["add"], c["drop"]) in order else 999)
    for i, c in enumerate(listed, 1):
        ok = c["status"] == "PENDING"
        rows.append(f"<div class='row {'ok' if ok else 'bad'}'><div class='n'>{i}</div><div class='b'><div class='l'><b>＋ {html.escape(c['add'])}</b></div><div class='l'>－ {html.escape(c['drop'])}</div><div class='m'>{html.escape(c['status'])} · processes {ct(c['processDate'])}</div></div></div>")
    extra = t.get("checkNote")
    if extra: rows.append(f"<div class='note'>{html.escape(extra)}</div>")
page = f"""<!doctype html><meta charset=utf-8><meta name=viewport content="width=1080"><style>
body{{margin:0;background:#0f1115;color:#e8eaf0;font:32px -apple-system,Helvetica,Arial,sans-serif}} .wrap{{width:1080px;padding:40px 44px;box-sizing:border-box}}
h1{{font-size:46px;margin:0 0 6px}} .sub{{color:#9aa3b2;font-size:28px;margin-bottom:28px}} h2{{font-size:36px;margin:30px 0 14px;display:flex;justify-content:space-between;align-items:baseline}} h2 span{{color:#9aa3b2;font-size:26px;font-weight:400}}
.row{{display:flex;gap:18px;padding:16px 18px;margin:10px 0;border-radius:16px;background:#171a21;border-left:10px solid #3fb950}} .row.bad{{border-left-color:#f85149}} .n{{color:#9aa3b2;min-width:44px;font-size:30px;padding-top:4px}} .l{{line-height:1.3}} .m{{color:#9aa3b2;font-size:25px;margin-top:4px}} .none{{color:#9aa3b2}} .note{{color:#e3b341;font-size:26px;margin-top:8px}}
.foot{{color:#6e7681;font-size:24px;margin-top:30px}}</style><div class=wrap><h1>{html.escape(title)}</h1><div class=sub>read from ESPN · {when} · league I got sheep FF</div>{''.join(rows)}<div class=foot>Source: ESPN mPendingTransactions (the league's own pending list), not the dashboard. Same-drop rows are backups: once one lands, the rest fail on purpose.</div></div>"""
os.makedirs("build", exist_ok=True); open("build/claims_card.html", "w").write(page)
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def __init__(self, *a, **k): super().__init__(*a, directory="build", **k)
socketserver.TCPServer.allow_reuse_address = True
srv = socketserver.TCPServer(("127.0.0.1", 8897), Q); threading.Thread(target=srv.serve_forever, daemon=True).start()
chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
n = sum(len(t["afterNamed"]) or 1 for t in rep["teams"]); h = 260 + 110 * len(rep["teams"]) + 150 * n + 120
subprocess.run([chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2", f"--window-size=1080,{h}", f"--screenshot={out}", "http://127.0.0.1:8897/claims_card.html"], check=True, capture_output=True, timeout=90)
srv.shutdown(); print("wrote", out, "height", h)
