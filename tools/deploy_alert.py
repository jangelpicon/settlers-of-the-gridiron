#!/usr/bin/env python3
"""LLM-free watchdog for the fantasy dashboard deploy (tools/refresh_and_deploy.sh).

Runs as an OpenClaw *command* cron (no model, no subscription) after the 2:00 AM launchd refresh.
Reads logs/last_run.json and prints ONE of:
  * an alert  - the latest run failed (announced once per run), or no run has started in STALE_HOURS
  * a recovery line - the first successful run after an announced failure
  * NO_REPLY  - nothing new (OpenClaw stays silent)
State lives in logs/deploy_alert_state.json so the same failure is never posted twice.

Why: on 2026-10-13 the refresh held the push twice (bye-week test gate) and GitHub Pages quietly served
Week 5 until Jose noticed. The gate doing its job must never be silent.

Env overrides (tests): DEPLOY_ALERT_STATUS, DEPLOY_ALERT_STATE, DEPLOY_ALERT_OUT, DEPLOY_ALERT_NOW (ISO).
"""
import datetime as dt
import json
import os
import re
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATUS = os.environ.get("DEPLOY_ALERT_STATUS", os.path.join(REPO, "logs", "last_run.json"))
STATE = os.environ.get("DEPLOY_ALERT_STATE", os.path.join(REPO, "logs", "deploy_alert_state.json"))
OUT = os.environ.get("DEPLOY_ALERT_OUT", os.path.join(REPO, "logs", "refresh_and_deploy.out"))
STALE_HOURS = 26
LIVE = "https://jangelpicon.github.io/settlers-of-the-gridiron/season.html"


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, path)


def parse_ts(s):
    if not s:
        return None
    s = re.sub(r"([+-]\d{2})(\d{2})$", r"\1:\2", s.strip())  # -0500 -> -05:00 (older fromisoformat needs the colon)
    try:
        t = dt.datetime.fromisoformat(s)
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=dt.datetime.now().astimezone().tzinfo)


def failing_checks(limit=6):
    """Lines like '  FAIL - ...' after the LAST test_gate marker in the deploy .out log."""
    try:
        with open(OUT, errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return []
    start = 0
    for i, ln in enumerate(lines):
        if ln.startswith("=====") and "test_gate" in ln:
            start = i
    fails = [re.sub(r"^(HARD )?FAIL - ", "", ln.strip()) for ln in lines[start:] if re.match(r"^\s*(HARD )?FAIL - ", ln)]
    seen, uniq = set(), []
    for f_ in fails:
        if f_ not in seen:
            seen.add(f_)
            uniq.append(f_)
    return uniq[:limit]


def fmt(ts):
    t = parse_ts(ts)
    return t.strftime("%a %b %-d %-I:%M %p CT") if t else (ts or "unknown time")


# Jose 2026-12-08: "if we ever get a yellow, proactively fix it". The fix is an isolated Sheldon agent turn (cron job
# fantasy-yellow-autofix, kept DISABLED so it never fires on its own); this LLM-free watchdog force-runs it only on a yellow,
# so green days cost no model tokens. `openclaw cron run` returns as soon as the run is queued.
AUTOFIX_JOB = os.environ.get("DEPLOY_ALERT_AUTOFIX_JOB", "1da7e937-3f17-4d8c-8a0f-9d27114ff001")
OPENCLAW = "/opt/homebrew/bin/openclaw"
ERR_LOG = os.path.join(os.path.dirname(STATE), "deploy_alert.err")


def kick_autofix():
    if os.environ.get("DEPLOY_ALERT_NO_AUTOFIX"):
        return False
    env = dict(os.environ, PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    try:
        r = subprocess.run([OPENCLAW, "cron", "run", AUTOFIX_JOB], capture_output=True, text=True, timeout=60, env=env)
        ok = r.returncode == 0 and ("enqueued" in (r.stdout or "") or "runId" in (r.stdout or ""))
        if not ok:
            with open(ERR_LOG, "a") as f:
                f.write(f"{dt.datetime.now().astimezone().isoformat(timespec='seconds')} cron run rc={r.returncode}\n{r.stdout}\n{r.stderr}\n")
        return ok
    except Exception as e:  # never let the auto-fix hook kill the alert itself
        with open(ERR_LOG, "a") as f:
            f.write(f"{dt.datetime.now().astimezone().isoformat(timespec='seconds')} cron run exception {e!r}\n")
        return False


def main():
    now = parse_ts(os.environ.get("DEPLOY_ALERT_NOW")) or dt.datetime.now().astimezone()
    run = load(STATUS, None)
    state = load(STATE, {})
    if not run:
        key = "missing"
        if state.get("last_alert") != key:
            state["last_alert"] = key
            save(STATE, state)
            print("⚠️ Fantasy dashboard watchdog: logs/last_run.json is missing, so I can't tell whether the overnight refresh ran. Check launchd com.jose.fantasy-refresh-deploy.")
        else:
            print("NO_REPLY")
        return

    started = run.get("started") or ""
    st = parse_ts(started)
    if st and (now - st) > dt.timedelta(hours=STALE_HOURS):
        key = "stale:" + started
        if state.get("last_alert") != key:
            state["last_alert"] = key
            save(STATE, state)
            print(f"⚠️ No fantasy dashboard refresh has run since {fmt(started)} (launchd com.jose.fantasy-refresh-deploy should fire daily at 2:00 AM CT). The live page may be stale: <{LIVE}>")
        else:
            print("NO_REPLY")
        return

    if run.get("result") == "ok":
        out = []
        last = state.get("last_alert")
        if last and not last.startswith("ok:") and state.get("recovered_for") != last:
            state["recovered_for"] = last
            state["last_alert"] = "ok:" + started
            sha = (run.get("commit") or "")[:7]
            out.append(f"✅ Fantasy dashboard refresh recovered: data stamped {run.get('stamp') or fmt(started)} is live{(' (commit ' + sha + ')') if sha else ''}. <{LIVE}>")
        # Soft gate (2026-11-20): the page DID deploy, but some live-data oracle checks failed. Post them once per run so the
        # test gets fixed the same day instead of silently rotting; the page itself is fresh.
        soft = int(run.get("soft") or 0)
        if soft and state.get("soft_alert") != "soft:" + started:
            state["soft_alert"] = "soft:" + started
            fails = failing_checks()
            kicked = kick_autofix()
            msg = [f"🟡 Fantasy dashboard updated (data {run.get('stamp') or fmt(started)} is live), but {soft} test check{'s' if soft != 1 else ''} failed softly — these are checks over live data, not a page outage. "
                   + ("Sheldon's auto-fix is running now; a 🟢 follow-up lands here when the checks are green." if kicked else "Auto-fix could not be started (see logs/deploy_alert.err); Sheldon to triage by hand.")]
            if fails:
                msg += ["• " + f_ for f_ in fails]
            out.append("\n".join(msg))
        if out:
            save(STATE, state)
            print("\n".join(out))
        else:
            print("NO_REPLY")
        return

    key = "fail:" + started
    if state.get("last_alert") == key:
        print("NO_REPLY")
        return
    state["last_alert"] = key
    state.pop("recovered_for", None)
    save(STATE, state)
    stage = run.get("stage") or "unknown step"
    note = run.get("note") or ""
    msg = [f"⚠️ **Fantasy dashboard did NOT update.** The refresh that started {fmt(started)} failed at step `{stage}` (exit {run.get('exit')}){(': ' + note) if note else ''}. The live page still shows the last good data: <{LIVE}>"]
    if stage == "test_gate":
        # 2026-12-15: a red (must-check failure or suite crash, page NOT deployed) now kicks the same auto-fix as a yellow.
        # Until today only yellows did, so the W15 red sat unfixed for 6 hours ("why wasn't this proactively fixed").
        fails = failing_checks()
        kicked = kick_autofix()
        msg.append("Sheldon's auto-fix is running now; a 🟢 follow-up lands here once the gate is green and the page is redeployed." if kicked
                   else "Auto-fix could not be started (see logs/deploy_alert.err); Sheldon to triage by hand.")
        if fails:
            msg.append("Failing checks:")
            msg += ["• " + f_ for f_ in fails]
    msg.append("Log: settlers-of-the-gridiron/logs/refresh_and_deploy.out · rerun with tools/refresh_and_deploy.sh after the fix.")
    print("\n".join(msg))


if __name__ == "__main__":
    main()
