#!/usr/bin/env python3
"""Pull every roster in the ESPN league and write data/rosters.json + data/espn_pool.json
(+ data/league_history.json schedule/scores and data/settings.json season format for the title simulator).

No more hand-tracking: rosters come straight from ESPN (trades, waiver claims, drops by anyone in the
league). Run before every refresh (both weekly crons do) or any time by hand.

Config: data/league.json  {"leagueId": 12345678, "season": 2026, "public": true}
Private league? Either the commissioner sets League Settings -> Basic Settings -> "League Visibility" to
public (then the page can also read rosters live in the browser), or put the two ESPN cookies in
.espn_auth.json (git-ignored):  {"espn_s2": "...", "SWID": "{...}"}   (env ESPN_S2 / SWID also work).

Usage: python3 tools/sync_league.py [leagueId] [--dry-run]
"""
import json, math, os, re, sys, datetime, unicodedata, urllib.request
sys.path.insert(0, str(__import__('pathlib').Path(__file__).resolve().parent))
from net_retry import fetch  # noqa: E402
from pathlib import Path
HERE = Path(__file__).resolve().parent.parent
ESPN_TEAM = {1:"ATL",2:"BUF",3:"CHI",4:"CIN",5:"CLE",6:"DAL",7:"DEN",8:"DET",9:"GB",10:"TEN",11:"IND",12:"KC",13:"LV",14:"LAR",15:"MIA",16:"MIN",17:"NE",18:"NO",19:"NYG",20:"NYJ",21:"PHI",22:"ARI",23:"PIT",24:"LAC",25:"SF",26:"SEA",27:"TB",28:"WAS",29:"CAR",30:"JAX",33:"BAL",34:"HOU"}
TEAM_NAME = {"ATL":"Atlanta Falcons","BUF":"Buffalo Bills","CHI":"Chicago Bears","CIN":"Cincinnati Bengals","CLE":"Cleveland Browns","DAL":"Dallas Cowboys","DEN":"Denver Broncos","DET":"Detroit Lions","GB":"Green Bay Packers","TEN":"Tennessee Titans","IND":"Indianapolis Colts","KC":"Kansas City Chiefs","LV":"Las Vegas Raiders","LAR":"Los Angeles Rams","MIA":"Miami Dolphins","MIN":"Minnesota Vikings","NE":"New England Patriots","NO":"New Orleans Saints","NYG":"New York Giants","NYJ":"New York Jets","PHI":"Philadelphia Eagles","ARI":"Arizona Cardinals","PIT":"Pittsburgh Steelers","LAC":"Los Angeles Chargers","SF":"San Francisco 49ers","SEA":"Seattle Seahawks","TB":"Tampa Bay Buccaneers","WAS":"Washington Commanders","CAR":"Carolina Panthers","JAX":"Jacksonville Jaguars","BAL":"Baltimore Ravens","HOU":"Houston Texans"}
ESPN_POS = {1:"QB",2:"RB",3:"WR",4:"TE",5:"K",16:"DST"}
IR_SLOT = 21
# Current lineup slot (lineupSlotId) — lets the page mirror the ACTUAL ESPN lineup for players whose
# games already kicked instead of re-optimizing a locked week. Unknown ids are simply omitted.
ESPN_SLOT = {0:"QB",2:"RB",4:"WR",6:"TE",16:"DST",17:"K",23:"FLEX",20:"BN",21:"IR"}

def norm(name):
    n = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode().lower()
    n = re.sub(r"\b(jr|sr|ii|iii|iv|v)\b\.?", "", n); n = re.sub(r"\bd/st\b", "", n)
    return re.sub(r"[^a-z]", "", n)

def auth_headers():
    a = {}
    f = HERE / ".espn_auth.json"
    if f.exists():
        try: a = json.loads(f.read_text())
        except Exception: sys.exit(".espn_auth.json is not valid JSON")
    s2 = os.environ.get("ESPN_S2") or a.get("espn_s2"); swid = os.environ.get("SWID") or a.get("SWID")
    h = {"Accept": "application/json"}
    if s2 and swid: h["Cookie"] = f"espn_s2={s2}; SWID={swid}"
    return h

def get(url, headers):
    req = urllib.request.Request(url, headers=headers)
    try:
        return json.loads(fetch(req, timeout=45).decode("utf-8", "ignore"))  # retries resets/timeouts/5xx (tools/net_retry.py, 2026-12-05)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403): sys.exit(f"ESPN refused ({e.code}): the league is private. Ask the commissioner to make it public, or add espn_s2 + SWID to .espn_auth.json (see docstring).")
        if e.code == 404: sys.exit("ESPN 404: league id / season not found. Double-check the leagueId in data/league.json.")
        raise

def player_row(pp):
    p = pp.get("playerPoolEntry", pp).get("player", {}) if "playerPoolEntry" in pp or "player" in pp else pp
    pos = ESPN_POS.get(p.get("defaultPositionId")); tm = ESPN_TEAM.get(p.get("proTeamId"))
    if not pos: return None
    name = TEAM_NAME.get(tm, p.get("fullName")) if pos == "DST" else p.get("fullName")
    r = {"name": name, "pos": pos, "team": tm}
    if isinstance(p.get("eligibleSlots"), list): r["irOk"] = IR_SLOT in p["eligibleSlots"]  # may he sit in the IR slot (Waivers tab: out players as usable spots)
    return r

def team_name_of(t):
    return (t.get("name") or ((t.get("location") or "") + " " + (t.get("nickname") or ""))).strip()

def parse_league(d):
    """-> {team display name: [players]} plus meta. Works with both team name shapes ESPN has used."""
    out = {}
    for t in d.get("teams", []):
        rows = []
        for e in (t.get("roster") or {}).get("entries", []):
            r = player_row(e)
            if r:
                if e.get("lineupSlotId") == IR_SLOT: r["ir"] = True
                sl = ESPN_SLOT.get(e.get("lineupSlotId"))
                if sl: r["slot"] = sl
                rows.append(r)
        out[team_name_of(t)] = rows
    return out

def parse_schedule(d):
    """mMatchup -> [{w, home, away-or-None, hp, ap, winner}] by team display name. away None = that team
    sits that fantasy week (9-team league: one team has no matchup; ESPN still records its score)."""
    names = {t["id"]: team_name_of(t) for t in d.get("teams", []) if "id" in t}
    rows = []
    for m in d.get("schedule", []):
        wk = m.get("matchupPeriodId")
        h = m.get("home") or {}; a = m.get("away") or {}
        if wk is None or (h.get("teamId") is None and a.get("teamId") is None): continue
        row = {"w": wk, "home": names.get(h.get("teamId")), "away": names.get(a.get("teamId")),
               "hp": h.get("totalPoints"), "ap": a.get("totalPoints"), "winner": m.get("winner")}
        if row["home"] is None and row["away"] is not None:  # normalise: the team that plays goes first
            row["home"], row["away"], row["hp"], row["ap"] = row["away"], None, row["ap"], row["hp"]
        rows.append(row)
    return rows

def parse_standings(d):
    """mTeam -> {team display name: {wins, losses, pointsFor, waiverRank}} (all fields optional in ESPN's payload).
    pointsFor is ESPN's own total, which leaves out the score a team posts in the week it sits (9-team league);
    the page's PF/average/all-play follow the same rule (ruling 2026-10-18) and the test gate checks they agree."""
    out = {}
    for t in d.get("teams", []):
        rec = ((t.get("record") or {}).get("overall") or {})
        out[team_name_of(t)] = {"wins": rec.get("wins"), "losses": rec.get("losses"), "pointsFor": rec.get("pointsFor"), "waiverRank": t.get("waiverRank")}
    return out

def parse_settings(d):
    """mSettings -> the season-structure facts the championship simulator needs (data/settings.json).
    Everything comes from ESPN's scheduleSettings; nothing is assumed. Returns None if ESPN omitted the
    two load-bearing fields (regular-season length, playoff team count) so the page shows "no sim" instead
    of simulating a guessed format."""
    s = d.get("settings") or {}; sc = s.get("scheduleSettings") or {}
    reg, pt = sc.get("matchupPeriodCount"), sc.get("playoffTeamCount")
    if not reg or not pt: return None
    periods = {int(k): v for k, v in (sc.get("matchupPeriods") or {}).items()}
    playoff_periods = [periods[k] for k in sorted(periods) if k > reg]
    rounds = math.ceil(math.log2(pt)) if pt > 1 else 0
    base = sc.get("playoffMatchupPeriodLength") or 1
    by_round = sc.get("playoffMatchupPeriodLengthByRound") or {}
    variable = bool(sc.get("variablePlayoffMatchupPeriodLength"))
    lengths = [int(by_round.get(str(r + 1), base)) if variable else int(base) for r in range(rounds)]
    return {"name": s.get("name"), "size": s.get("size"), "regularSeasonWeeks": reg, "playoffTeamCount": pt,
            "playoffRounds": rounds, "playoffRoundLengths": lengths, "playoffScoringPeriods": playoff_periods,
            "playoffReseed": bool(sc.get("playoffReseed")), "playoffSeedingRule": sc.get("playoffSeedingRule"),
            "playoffSeedingRuleBy": sc.get("playoffSeedingRuleBy"),
            "divisions": [{"id": v.get("id"), "name": v.get("name"), "size": v.get("size")} for v in (sc.get("divisions") or [])]}

def write_settings(d, league, season, now):
    st = parse_settings(d)
    if st is None:
        print("settings: ESPN mSettings missing matchupPeriodCount/playoffTeamCount — data/settings.json NOT written"); return None
    st = {"note": "ESPN league settings (view=mSettings) for the championship simulator. Written by tools/sync_league.py — do not hand-edit.",
          "generated": now.strftime("%Y-%m-%d %I:%M %p %Z"), "leagueId": league, "season": season, **st}
    (HERE / "data" / "settings.json").write_text(json.dumps(st, indent=1))
    print(f"settings: {st['regularSeasonWeeks']}-week regular season, {st['playoffTeamCount']} playoff teams over {st['playoffRounds']} rounds {st['playoffRoundLengths']}, seeding tiebreak {st['playoffSeedingRule']}, reseed {st['playoffReseed']}")
    return st

def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]; dry = "--dry-run" in sys.argv
    cfgp = HERE / "data" / "league.json"
    cfg = json.loads(cfgp.read_text()) if cfgp.exists() else {}
    league = int(args[0]) if args else cfg.get("leagueId")
    season = int(cfg.get("season") or 2026)
    if not league: sys.exit("No league id. Put it in data/league.json as {\"leagueId\": 12345678, \"season\": 2026} or pass it as the first argument.")
    h = auth_headers()
    base = f"https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/{season}/segments/0/leagues/{league}"
    d = get(base + "?view=mTeam&view=mRoster&view=mSettings", h)
    teams = parse_league(d)
    if len(teams) < 2: sys.exit("league returned <2 teams — refusing")
    rp = HERE / "data" / "rosters.json"
    old = json.loads(rp.read_text()) if rp.exists() else {"me": None}
    me = cfg.get("myTeam") or old.get("me")
    if me not in teams:
        sys.exit(f"My team '{me}' is not among the league's team names: {sorted(teams)}. Set \"myTeam\" in data/league.json to the exact name.")
    # ESPN's player universe for THIS league (rostered + free agents + waivers) -> replaces the hand-kept exclusions list
    flt = json.dumps({"players": {"filterSlotIds": {"value": [0, 2, 4, 6, 17, 16]}, "limit": 1500, "sortPercOwned": {"sortPriority": 1, "sortAsc": False}}})
    kp = get(base + "?view=kona_player_info", {**h, "x-fantasy-filter": flt})
    pool, waivers = {}, {}
    for x in kp.get("players", []):
        r = player_row(x)
        if r:
            k = norm(r["name"]); pool[k] = {"onTeamId": x.get("onTeamId", 0), "status": x.get("status")}
            # Jose 2026-11-03: a dropped player sits on WAIVERS until ESPN's stated process time (this league: 24h hold,
            # daily runs); everyone else is an instant free-agent add. The claim sheet prints this per row and only
            # chains backups inside the same processing batch (ESPN priority orders claims that run together).
            if x.get("status") == "WAIVERS" and x.get("waiverProcessDate"):
                waivers[k] = {"status": "WAIVERS", "processAt": int(x["waiverProcessDate"])}
    if len(pool) < 300: sys.exit(f"league player pool too small ({len(pool)}) — refusing")
    now = datetime.datetime.now(datetime.timezone.utc).astimezone()
    rosters = {"me": me, "updated": datetime.date.today().isoformat(), "source": f"ESPN league {league} sync {now.strftime('%Y-%m-%d %H:%M %Z')}",
               "leagueName": (d.get("settings") or {}).get("name"), "teams": teams}
    changes = []
    for t, rows in teams.items():
        o = {norm(p["name"]) for p in (old.get("teams") or {}).get(t, [])}; n = {norm(p["name"]) for p in rows}
        if o != n: changes.append(f"{t}: +{[p['name'] for p in rows if norm(p['name']) not in o]} -{sorted(o - n)}")
    print(f"league {league} '{rosters['leagueName']}': {len(teams)} teams, {sum(len(v) for v in teams.values())} rostered, ESPN pool {len(pool)}; me = {me}")
    print("changes vs previous rosters.json:" if changes else "no roster changes vs previous rosters.json"); [print("  " + c) for c in changes]
    # League schedule + scores (mMatchup) -> data/league_history.json. The Matchup tab reads this as its
    # repo fallback; the page also fetches it live in the browser when the league is public.
    md = get(base + "?view=mMatchup", {**h})
    md["teams"] = d.get("teams", [])  # mMatchup's team objects can be bare; use the full ones for names
    sched = parse_schedule(md)
    cur = (md.get("status") or d.get("status") or {}).get("currentMatchupPeriod")
    hist = {"generated": now.strftime("%Y-%m-%d %I:%M %p %Z"), "generatedMs": int(now.timestamp()*1000),
            "leagueId": league, "currentWeek": cur, "standings": parse_standings(d), "schedule": sched}
    played = [r for r in sched if r["winner"] in ("HOME", "AWAY")]
    print(f"schedule: {len(sched)} matchup rows, {len(played)} decided, current fantasy week {cur}")
    if dry: return
    rp.write_text(json.dumps(rosters, indent=1))
    (HERE / "data" / "espn_pool.json").write_text(json.dumps({"note": "Players in ESPN's pool for this league (rostered, free agent or waivers). The page only treats FantasyPros-ranked players as free agents if they are in here and on no roster.",
        "leagueId": league, "updated": rosters["updated"], "players": sorted(pool), "waivers": waivers}, separators=(",", ":")))
    (HERE / "data" / "league_history.json").write_text(json.dumps(hist, separators=(",", ":")))
    write_settings(d, league, season, now)
    print("wrote data/rosters.json + data/espn_pool.json + data/league_history.json + data/settings.json")

if __name__ == "__main__":
    main()
