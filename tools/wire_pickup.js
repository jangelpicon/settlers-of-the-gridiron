#!/usr/bin/env node
// Automatic free-agent pickups for Jose's two teams — Jose 2026-12-13 (#fantasy-football):
//   "we missed two vital free agents that were upgraded sunday morning and i missed the picks by 20m"
//   "sunday morning checks and picks need to be early before anyone even has the chance to look. these should be
//    automatic and not require my approval. if needed, they would be done on Saturday"
//
// This is the dashboard's claim sheet, executed. Nothing here invents a verdict: every move comes from season.html's own
// functions (the Waivers tab's one claim sheet, the K/DST stream chain, the one-week rental math), run headlessly in jsdom
// against the data/ files the wrapper just refreshed. The dashboard is the source of truth (Jose 2026-10-20), so what this
// job does is exactly what the Waivers tab would have told him to do at that minute — it just does it first.
//
// What it executes, in priority order, per team:
//   1. Hole rows for THIS week whose cause is confirmed — "<starter> out" — add the row's best candidate, drop the row's drop
//      (or make the IR move the row says opens the spot). "If he sits" rows are NOT acted on: once ESPN marks him OUT at
//      inactives (~90 min before kickoff) the sheet turns the row into an out row and the next run takes it.
//   2. K/DST weekly stream: the chain's verdict is "fill" or "swap" (bar: STREAM_BAR for an elite unit, STREAM_TIE otherwise).
//   3. Season-long upgrades: claim-sheet rows whose verdict is "add" (FantasyPros ROS margin AND ESPN season projection agree),
//      primary rows only (never a "backup" row, never a chained alternative).
//   4. One-week rentals that crack this week's lineup AS-IS: a free agent whose this-week projection puts him in the optimal
//      lineup now (rentalImpact.now), judged net of the actual drop (swapGain) at the STREAM_BAR, drop from the ladder only.
//      This is the Monangai case (2026-12-13: Swift out → Monangai 17.5 proj, +4.4 to the lineup, posted at 8:16 AM as
//      "needs your yes" and never acted on).
//
// Hard guards, independent of the engine: the add must be an instant free agent (ESPN status FREEAGENT, not WAIVERS), have a
// projection > 0, not be on bye and not have kicked off; the drop must be on the roster right now, not locked (game kicked),
// never an IR-slot holder, never a hurt-keep (sidelined with an in-season return date), never someone this run added, and
// never a man whose drop would leave this or next week's lineup emptier (opensHole). At most MAX_MOVES moves per team per run
// and MAX_DAY per team per day. After every executed move the roster is re-synced from ESPN and the whole plan is recomputed,
// so no two moves ever spend the same man. After a pickup, the added player is put into the lineup (lock-aware diff, unlocked
// players only) — a rental on the bench is worth nothing. The lineup is only touched in a run that made a pickup.
//
// Auth: the espn_s2 + SWID cookies are read live from the managed OpenClaw Chrome profiles (`openclaw browser cookies`),
// default profile for "ur done" (teamId 8), profile "sack" for SACK OF WHEAT (teamId 2) — see memory sack-of-wheat-no-lineup-writes.
// Nothing is written to disk. Write path proven 2026-12-13 (409 TRAN_PLAYER_NOT_AVAILABLE on an impossible add = auth OK).
//
// Usage (repo root):  NODE_PATH=./node_modules node tools/wire_pickup.js [--execute] [--team "ur done"] [--heartbeat]
//                     [--pretend-unlocked] [--json]
//   default = dry run: prints the plan, writes nothing to ESPN.   --execute = do it.
//   --heartbeat: print a one-line "checked, nothing to do" instead of NO_REPLY when there is nothing (the weekly proof-of-life).
//   --pretend-unlocked: dev only — push every kickoff 24h out and reset game states, to see the plan on a locked afternoon.
// Output: plain Discord text (no markdown; blank lines between sections; one idea per line). "NO_REPLY" when nothing happened.
"use strict";
const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process"), { JSDOM } = require("jsdom");
const dir = path.join(__dirname, "..");
const DATA = process.env.FFL_DATA_DIR || path.join(dir, "data");   // FFL_DATA_DIR: replay a saved/edited data dir (dry runs only; execution always uses the live league read)
const J = f => JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8"));
const args = process.argv.slice(2);
const flag = k => args.includes(k);
const optv = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const EXECUTE = flag("--execute"), HEARTBEAT = flag("--heartbeat"), PRETEND = flag("--pretend-unlocked"), WANT_JSON = flag("--json");
// --lineup: pre-kick lineup gate, no pickups (Jose 2026-12-20 Kyren/Breece: "was there a gate that would have checked and changed
// Kyren for Breece? If not, fix it"). Re-reads the lock-aware optimal lineup and writes it ONLY when an unlocked starter is dead
// (OUT/doubtful/IR/bye/no game) or the swap is worth >= LINEUP_BAR points — late inactives, not 0.1-point churn. Runs LLM-free
// from cron ffl-lineup-gate at :50 each hour 10 AM-7 PM CT (ahead of the noon, 3:25, 7:15/7:20 kicks), quiet unless it moved someone.
const LINEUP = flag("--lineup"), LINEUP_BAR = 2.0;
const ONLY_TEAM = args.flatMap((a, i) => a === "--team" ? [args[i + 1]] : []);
const TEAMS = [{ name: "ur done", teamId: 8, profile: null }, { name: "SACK OF WHEAT", teamId: 2, profile: "sack" }].filter(t => !ONLY_TEAM.length || ONLY_TEAM.includes(t.name));
const MAX_MOVES = 2, MAX_DAY = 3;                 // per team: moves per run, moves per calendar day
const STATE = process.env.FFL_STATE || path.join(dir, "logs", "wire_pickup_state.json"), LOG = path.join(dir, "logs", "wire_pickup.log");
const LID = (() => { try { return J("league.json").leagueId; } catch (e) { return 882823976; } })();
const YR = (() => { try { return J("league.json").season || 2026; } catch (e) { return 2026; } })();
const READS = `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${YR}/segments/0/leagues/${LID}`;
const WRITES = `https://lm-api-writes.fantasy.espn.com/apis/v3/games/ffl/seasons/${YR}/segments/0/leagues/${LID}`;
const SLOT_ID = { QB: 0, RB: 2, WR: 4, TE: 6, DST: 16, K: 17, BN: 20, IR: 21, FLEX: 23 };
const SLOT_NAME = Object.fromEntries(Object.entries(SLOT_ID).map(([k, v]) => [v, k]));
const ESPN_TEAM = { 1: "ATL", 2: "BUF", 3: "CHI", 4: "CIN", 5: "CLE", 6: "DAL", 7: "DEN", 8: "DET", 9: "GB", 10: "TEN", 11: "IND", 12: "KC", 13: "LV", 14: "LAR", 15: "MIA", 16: "MIN", 17: "NE", 18: "NO", 19: "NYG", 20: "NYJ", 21: "PHI", 22: "ARI", 23: "PIT", 24: "LAC", 25: "SF", 26: "SEA", 27: "TB", 28: "WAS", 29: "CAR", 30: "JAX", 33: "BAL", 34: "HOU" };
const TEAM_NAME = { ATL: "Atlanta Falcons", BUF: "Buffalo Bills", CHI: "Chicago Bears", CIN: "Cincinnati Bengals", CLE: "Cleveland Browns", DAL: "Dallas Cowboys", DEN: "Denver Broncos", DET: "Detroit Lions", GB: "Green Bay Packers", TEN: "Tennessee Titans", IND: "Indianapolis Colts", KC: "Kansas City Chiefs", LV: "Las Vegas Raiders", LAR: "Los Angeles Rams", MIA: "Miami Dolphins", MIN: "Minnesota Vikings", NE: "New England Patriots", NO: "New Orleans Saints", NYG: "New York Giants", NYJ: "New York Jets", PHI: "Philadelphia Eagles", ARI: "Arizona Cardinals", PIT: "Pittsburgh Steelers", LAC: "Los Angeles Chargers", SF: "San Francisco 49ers", SEA: "Seattle Seahawks", TB: "Tampa Bay Buccaneers", WAS: "Washington Commanders", CAR: "Carolina Panthers", JAX: "Jacksonville Jaguars", BAL: "Baltimore Ravens", HOU: "Houston Texans" };
const ESPN_POS = { 1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "DST" };
// same normaliser as tools/sync_league.py / season.html norm()
const norm = s => (s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, "").replace(/\bd\/st\b/g, "").replace(/[^a-z]/g, "");
const nowCT = () => new Date().toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", hour: "numeric", minute: "2-digit" });
const todayCT = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const log = s => { try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${s}\n`); } catch (e) {} };
const r1 = x => x == null ? "–" : (Math.round(x * 10) / 10).toFixed(1);
// the claim sheet's strings are HTML (esc()'d names, <b> tags) — the post is plain text
const plain = s => String(s || "").replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const sgn = x => x == null ? "–" : (x >= 0 ? "+" : "") + r1(x);

// ---------------- state: today's moves per team (churn + daily cap) ----------------
function loadState() { try { const s = JSON.parse(fs.readFileSync(STATE, "utf8")); return s.date === todayCT() ? s : { date: todayCT(), teams: {} }; } catch (e) { return { date: todayCT(), teams: {} }; } }
function saveState(s) { try { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s, null, 1)); } catch (e) {} }
// Say a problem once a day (Jose 2027-01-02 "Why am I getting so many alerts": a logged-out browser plus one wanted move posted the same
// text every 15 minutes, 16 times by 10:47 AM). A run that changed nothing posts only if it has something not said yet today. The job
// keeps trying every run; a login problem is one topic shared by the pickup runs and the lineup gate.
const loginText = e => /no ESPN login/.test(e) ? "You're logged out of ESPN in the OpenClaw browser on the Mac" : "I couldn't read your ESPN login from the OpenClaw browser on the Mac";
function newToday(s, topics) { s.said = s.said || []; const fresh = topics.filter(t => !s.said.includes(t)); if (fresh.length) { s.said.push(...fresh); saveState(s); } return fresh.length > 0; }
const teamState = (s, name) => (s.teams[name] = s.teams[name] || { moves: 0, added: [], dropped: [] });

// ---------------- ESPN ----------------
const KONA = { "X-Fantasy-Source": "kona", "X-Fantasy-Platform": "kona-PROD-1dc40132dc2070ef47881dc95b633e62cebc9913", "Accept": "application/json", "Content-Type": "application/json" };
// ESPN's CDN now and then returns a 200 whose body is still gzip bytes (fetch did not decode it — seen 2026-12-13 as
// "Unexpected token '' ... is not valid JSON"). Decode by hand when the magic bytes say so, and retry a bad body like a 5xx.
const zlib = require("zlib");
function decodeBody(buf) {
  let b = Buffer.from(buf);
  for (let i = 0; i < 3 && b.length > 2 && b[0] === 0x1f && b[1] === 0x8b; i++) b = zlib.gunzipSync(b);
  return JSON.parse(b.toString("utf8"));
}
async function espnGet(url, extra) {
  for (let i = 0; i < 4; i++) {
    try { const r = await fetch(url, { headers: { Accept: "application/json", ...(extra || {}) } }); if (r.status >= 500 || r.status === 429) throw new Error("http " + r.status); if (!r.ok) throw Object.assign(new Error("http " + r.status), { final: true }); return decodeBody(await r.arrayBuffer()); }
    catch (e) { if (e.final || i === 3) throw e; await new Promise(r => setTimeout(r, 1500 * (i + 1))); }
  }
}
async function espnPost(url, cookie, body) {
  const r = await fetch(url, { method: "POST", headers: { ...KONA, Cookie: cookie }, body: JSON.stringify(body) });
  let j = null; try { j = decodeBody(await r.arrayBuffer()); } catch (e) {}
  return { status: r.status, body: j };
}
function cookiesFor(profile) {
  const out = execFileSync("openclaw", ["browser", "cookies", "--json"].concat(profile ? ["--browser-profile", profile] : []), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  const j = JSON.parse(out.slice(out.indexOf("{")));
  const c = {}; (j.cookies || []).forEach(x => { if ((x.name === "espn_s2" || x.name === "SWID") && /espn/.test(x.domain)) c[x.name] = x.value; });
  if (!c.espn_s2 || !c.SWID) throw new Error(`no ESPN login in browser profile ${profile || "default"} (espn_s2/SWID missing)`);
  return { header: `espn_s2=${c.espn_s2}; SWID=${c.SWID}`, swid: c.SWID };
}
// Pending waiver claims Jose filed himself (Jose 2026-12-20, Higbee: "do not cancel the waiver claim I made"). The drop side of
// a PENDING claim must stay on the roster or ESPN fails the claim on Wednesday, so this job never drops that man, and never
// adds the claim's target. Read with the team's own cookie (mPendingTransactions is owner-only). Keyed by teamId.
const PENDING = {};
async function pendingClaims(cookie, teamId) {
  const r = await fetch(READS + "?view=mPendingTransactions", { headers: { ...KONA, Cookie: cookie } });
  if (!r.ok) throw new Error("pending claims http " + r.status);
  const d = decodeBody(await r.arrayBuffer());
  if (!Array.isArray(d.pendingTransactions)) throw new Error("pending claims not visible with this login (owner-only view)");
  const drops = new Set(), adds = new Set(), rows = [];
  for (const x of (d.pendingTransactions || d.transactions || [])) {
    if (x.teamId !== teamId || x.status !== "PENDING") continue;
    rows.push(x.id); (x.items || []).forEach(i => { if (i.type === "DROP") drops.add(i.playerId); if (i.type === "ADD") adds.add(i.playerId); });
  }
  return { drops, adds, n: rows.length };
}
// league snapshot: rosters with slot ids + the league's player universe (ids, FREEAGENT / WAIVERS / ONTEAM)
async function leagueSnapshot() {
  const d = await espnGet(READS + "?view=mRoster&view=mTeam");
  const teams = {}; (d.teams || []).forEach(t => { const name = (t.name || ((t.location || "") + " " + (t.nickname || ""))).trim(); teams[name] = { id: t.id, entries: (t.roster || {}).entries || [] }; });
  const flt = JSON.stringify({ players: { filterSlotIds: { value: [0, 2, 4, 6, 17, 16] }, limit: 1500, sortPercOwned: { sortPriority: 1, sortAsc: false } } });
  const kp = await espnGet(READS + "?view=kona_player_info", { "x-fantasy-filter": flt });
  const byName = {};
  (kp.players || []).forEach(x => { const p = x.player || {}; const pos = ESPN_POS[p.defaultPositionId]; if (!pos) return; const tm = ESPN_TEAM[p.proTeamId]; const name = pos === "DST" ? (TEAM_NAME[tm] || p.fullName) : p.fullName;
    byName[norm(name)] = { id: x.id != null ? x.id : p.id, name, pos, team: tm, status: x.status, onTeamId: x.onTeamId || 0, injuryStatus: p.injuryStatus, eligibleSlots: p.eligibleSlots || [] }; });
  return { scoringPeriodId: d.scoringPeriodId || (d.status || {}).currentMatchupPeriod, teams, byName };
}
const entryName = e => { const p = (e.playerPoolEntry || {}).player || {}; const pos = ESPN_POS[p.defaultPositionId]; const tm = ESPN_TEAM[p.proTeamId]; return pos === "DST" ? (TEAM_NAME[tm] || p.fullName) : p.fullName; };
function rosterIndex(team) { const m = {}; team.entries.forEach(e => { m[norm(entryName(e))] = { id: e.playerId, slotId: e.lineupSlotId, slot: SLOT_NAME[e.lineupSlotId] || String(e.lineupSlotId), name: entryName(e) }; }); return m; }

// ---------------- the engine ----------------
let html = null;
async function engine(teamName) {
  html = html || fs.readFileSync(path.join(dir, "season.html"), "utf8");
  const season = J("season.json"), rosters = J("rosters.json"), exclusions = J("exclusions.json"), trades = J("trades.json"), proj = J("projections.json");
  if (!rosters.teams[teamName]) throw new Error("team not in rosters.json: " + teamName);
  rosters.me = teamName;
  if (PRETEND) { Object.values(proj.games || {}).forEach(g => { g.kick = new Date(Date.now() + 86400000).toISOString().replace(/\.\d+Z?$/, "Z"); g.state = "pre"; g.status = ""; g.score = null; }); Object.values(proj.players || {}).forEach(p => { if (p && typeof p === "object") p.actual = null; }); }
  let matchups = null, pool = null, history = null, settings = null;
  try { matchups = J("matchups.json"); } catch (e) {} try { pool = J("espn_pool.json"); } catch (e) {} try { history = J("league_history.json"); } catch (e) {} try { settings = J("settings.json"); } catch (e) {}
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "http://localhost/", beforeParse(w) { w.__seasonNoAutoLoad = true; } });
  await new Promise(r => setTimeout(r, 50));
  const w = dom.window, T = w.__seasonTest;
  if (settings && T.setSettings) T.setSettings(settings);
  T.inject(season, rosters, exclusions, trades, proj, pool, matchups, history);
  const me = T.getRosters().teams[teamName].map(T.info);
  return { T, me, proj, season, rosters, dom };
}

// ---------------- the plan ----------------
// Returns the single best move for this team right now (the plan is recomputed after every executed move), or null.
// move = { kind, add, drop, irMove, gain, why, src }
function planOne(E, st, snap, teamId) {
  const { T, me, proj } = E;
  if (!proj || !proj.players) return { skip: "no projections snapshot" };
  const fa = T.freeAgents().filter(p => !T.undraftable(p));
  const live = snap.byName, mine = rosterIndex(snap.teams[Object.keys(snap.teams).find(n => snap.teams[n].id === teamId)]);
  const addedToday = new Set(st.added.map(norm)), droppedToday = new Set(st.dropped.map(norm));
  const cur = T.currentOpponent ? T.currentOpponent() : null; const sits = !!(cur && cur.opp == null);
  const ladder = T.ladderBench(me);
  const isLocked = p => !!p.locked || !!T.liveState(p);
  const addable = (f, why) => {
    const L = live[f.n];
    if (!(PRETEND && !EXECUTE)) {   // replay dry runs judge the saved data dir; a real run always checks ESPN's live pool
      if (!L) return why("not in ESPN's league pool");
      if (L.onTeamId) return why("already rostered (team " + L.onTeamId + ")");
      if (L.status !== "FREEAGENT") return why("on waivers (" + (L.status || "?") + "), not an instant add");
      if (PENDING[teamId] && PENDING[teamId].adds.has(L.id)) return why("already the target of a pending waiver claim");
    }
    if (droppedToday.has(f.n)) return why("dropped by this job today (no churn)");
    if (f.onBye) return why("on bye");
    if (isLocked(f)) return why("his game already kicked off");
    return true;
  };
  const droppable = (p, f, bar, baseMe) => {
    if (!p) return "no one to drop";
    if (!mine[p.n]) return p.name + " is not on the ESPN roster right now";
    if (mine[p.n].slot === "IR" || p.ir || p.slot === "IR") return p.name + " holds the IR slot (frees no spot)";
    if (PENDING[teamId] && PENDING[teamId].drops.has(mine[p.n].id)) return p.name + " is the drop side of a pending waiver claim (left alone)";
    if (T.hurtKeep(p)) return p.name + " is hurt with a return date (keep)";
    if (addedToday.has(p.n)) return p.name + " was added by this job today";
    if (isLocked(p)) return p.name + "'s game already kicked off (locked)";
    if (T.opensHole(baseMe || me, p, f)) return "dropping " + p.name + " would open a lineup hole";
    if (bar != null) { const g = T.swapGain(baseMe || me, p, f); if (g != null && g < bar) return "net " + sgn(g) + " this week once " + p.name + " is dropped, under the " + r1(bar) + " bar"; }
    return true;
  };
  const skips = [];
  const why = s => { skips.push(s); return false; };
  // 1. confirmed out-starter hole rows (this week), sheet order (= priority order)
  const sheet = T.lastSheet() || { holeRows: [], sugg: [] };
  if (!sits) for (const r of sheet.holeRows) {
    if (r.when !== "this week" || /^if /.test(r.why)) continue;
    const spot = r.free ? (T.irMoves(me)[0] || null) : null;
    for (const c of r.cands) {
      const f = c.f; if (addable(f, s => why(f.name + ": " + s)) !== true) continue;
      if (r.free && spot) return { kind: "hole", add: f, drop: null, irMove: spot, gain: c.score, why: r.why + " · " + c.note.split(" · ")[0], src: "claim sheet" };
      const d = r.drop; const ok = droppable(d, f, r.minGain, r.base);
      if (ok !== true) { why(f.name + ": " + ok); continue; }
      return { kind: "hole", add: f, drop: d, gain: T.swapGain(r.base || me, d, f), why: r.why + " · " + c.note.split(" · ")[0], src: "claim sheet" };
    }
  }
  // 2. K/DST stream (fill / swap); chain order
  if (!sits) for (const s of T.weeklyStreamClaims()) {
    const cands = [s.add].concat((s.chain || []).filter(c => c.n !== s.add.n));
    for (const f of cands) {
      if (addable(f, m => why(f.name + ": " + m)) !== true) continue;
      if (s.drop) { const ok = droppable(s.drop, f, null); if (ok !== true) { why(f.name + ": " + ok); continue; } }
      else if (T.openSpots(me) === 0) { why(f.name + ": roster full and no " + s.pos + " to swap"); continue; }
      return { kind: "stream", add: f, drop: s.drop || null, gain: s.delta, why: s.pos + " " + s.verdict + ": " + plain(s.reason), src: "K/DST chain" };
    }
  }
  // 3. season-long "add" rows, primary only (no backups, no chained alternates)
  for (const s of sheet.sugg) {
    if (s.backup || s.qbBackupOf || s.qbOther) continue;
    const f = s.add; if (addable(f, m => why(f.name + ": " + m)) !== true) continue;
    if (s.free) { if (T.openSpots(me) === 0) { why(f.name + ": no open spot after all"); continue; } const spot = T.irMoves(me)[0] || null; return { kind: "season", add: f, drop: null, irMove: spot, gain: null, why: s.text, src: "claim sheet" }; }
    const d = s.later ? (s.drop || null) : s.drop; // two-step rows: the interim bench man goes now, the starter is Tuesday's business
    const ok = droppable(d, f, null); if (ok !== true) { why(f.name + ": " + ok); continue; }
    return { kind: "season", add: f, drop: d, gain: null, why: s.text, src: "claim sheet" };
  }
  // 4. one-week rentals that crack this week's lineup as-is, net of the drop, at the STREAM_BAR
  if (!sits) {
    const bar = T.STREAM_BAR;
    const rent = fa.filter(f => ["RB", "WR", "TE", "QB"].includes(f.pos) && f.mu != null && f.mu > 0 && f.pPlay > 0 && !f.onBye && !isLocked(f))
      .map(f => ({ f, imp: T.rentalImpact(me, f, "mu") })).filter(x => x.imp.now && x.imp.now.gain != null && x.imp.now.gain >= bar)
      .sort((a, b) => b.imp.now.gain - a.imp.now.gain).slice(0, 6);
    for (const x of rent) {
      const f = x.f; if (addable(f, m => why(f.name + ": " + m)) !== true) continue;
      const lad = ladder.filter(p => !isLocked(p) && droppable(p, f, bar) === true);
      const d = T.dropCandidate(lad, me, f, T.lineupImpact(me, f));
      if (!d || !lad.some(p => p.n === d.n)) { why(f.name + ": no ladder man can be dropped for a rental (" + (d ? d.name + " is this week's starter" : "nobody spendable") + ")"); continue; }
      const g = T.swapGain(me, d, f); if (g == null || g < bar) { why(f.name + ": net " + sgn(g) + " under the " + r1(bar) + " bar"); continue; }
      return { kind: "rental", add: f, drop: d, gain: g, why: "cracks this week's lineup now (" + x.imp.now.slot + (x.imp.now.displaced ? " over " + x.imp.now.displaced.name : "") + ")", src: "rental math" };
    }
  }
  return { none: true, skips, sits };
}

// ---------------- execution ----------------
async function execMove(team, cookie, snap, mv) {
  const mine = rosterIndex(snap.teams[team.name]);
  const items = [];
  const out = { ok: false, steps: [] };
  const live = snap.byName[mv.add.n];
  if (!live || !live.id) throw new Error("no ESPN id for " + mv.add.name);
  if (mv.irMove) {
    const ir = mine[mv.irMove.n]; if (!ir) throw new Error("IR move: " + mv.irMove.name + " not on roster");
    const r = await espnPost(WRITES + "/transactions/", cookie.header, { isLeagueManager: false, teamId: team.teamId, type: "ROSTER", memberId: cookie.swid, scoringPeriodId: snap.scoringPeriodId, executionType: "EXECUTE", items: [{ playerId: ir.id, type: "LINEUP", fromLineupSlotId: ir.slotId, toLineupSlotId: SLOT_ID.IR }] });
    out.steps.push({ step: "ir", status: r.status, result: (r.body || {}).status || ((r.body || {}).messages || []).join("; ") });
    if (r.status !== 200) return out;
  }
  items.push({ playerId: live.id, type: "ADD", toTeamId: team.teamId });
  if (mv.drop) { const d = mine[mv.drop.n]; if (!d) throw new Error("drop " + mv.drop.name + " not on roster"); items.push({ playerId: d.id, type: "DROP", fromTeamId: team.teamId }); }
  const r = await espnPost(WRITES + "/transactions/", cookie.header, { isLeagueManager: false, teamId: team.teamId, type: "FREEAGENT", memberId: cookie.swid, scoringPeriodId: snap.scoringPeriodId, executionType: "EXECUTE", items });
  out.steps.push({ step: "add/drop", status: r.status, result: (r.body || {}).status || ((r.body || {}).messages || []).join("; ") });
  if (r.status !== 200 || (r.body || {}).status !== "EXECUTED") { log("failed POST items " + JSON.stringify(items) + " → " + r.status + " " + JSON.stringify(r.body || {}).slice(0, 600)); return out; }
  // verify server-side (UI state is not proof): add on the roster, drop gone
  const fresh = await leagueSnapshot(); const idx = rosterIndex(fresh.teams[team.name]);
  out.ok = !!idx[mv.add.n] && (!mv.drop || !idx[mv.drop.n]);
  out.steps.push({ step: "verify", result: out.ok ? "roster shows the move" : "roster does NOT show the move" });
  out.snap = fresh;
  return out;
}
// Lock-aware lineup diff → one ROSTER POST with LINEUP items (unlocked players only). Returns the moves made.
async function syncLineup(team, cookie, E, snap, gate) {
  const { T, me } = E;
  const L = T.lockAwareLineup(me, "mu");
  const mine = rosterIndex(snap.teams[team.name]);
  const want = {}; L.slots.forEach(s => { if (s.p) want[s.p.n] = s.slot.replace(/\d$/, ""); });
  const items = [], moves = [];
  me.forEach(p => { const cur = mine[p.n]; if (!cur || cur.slot === "IR") return; if (p.locked || T.liveState(p)) return;
    const to = want[p.n] || "BN"; if (to === cur.slot) return; if (SLOT_ID[to] == null) return;
    items.push({ playerId: cur.id, type: "LINEUP", fromLineupSlotId: cur.slotId, toLineupSlotId: SLOT_ID[to] }); moves.push(p.name + " " + cur.slot + " → " + to); });
  if (!items.length) return { moves: [], status: "nothing to move" };
  if (gate) {
    // the gate: who comes out, is he dead, and what the whole diff is worth this week (unlocked men only, both sides of the swap)
    const dead = p => p.mu == null || p.mu <= 0 || p.onBye || p.noTeam || !p.game || (p.pPlay != null && p.pPlay <= 0.25);
    const isStart = s => s && s !== "BN" && s !== "IR";
    let gain = 0; const outs = [];
    me.forEach(p => { const cur = mine[p.n]; if (!cur || cur.slot === "IR" || p.locked || T.liveState(p)) return; const to = want[p.n] || "BN";
      if (isStart(cur.slot) && !isStart(to)) { gain -= p.mu || 0; outs.push(p); } else if (!isStart(cur.slot) && isStart(to)) gain += p.mu || 0; });
    const deadOut = outs.filter(dead);
    if (!deadOut.length && gain < LINEUP_BAR) return { moves: [], status: "held: " + sgn(gain) + " this week is under the " + LINEUP_BAR + "-point bar and nobody coming out is ruled out", held: true, gain };
    const why = deadOut.length ? deadOut.map(p => { const tag = p.injLive && p.injLive !== "ACT" ? p.injLive : null; return p.name + (tag ? " is " + ({ O: "OUT", D: "doubtful", IR: "on IR", Q: "questionable", SUSP: "suspended" }[tag] || tag) : p.onBye ? " is on bye" : !p.game ? " has no game" : " projects 0"); }).join(", ") : sgn(gain) + " this week";
    if (!EXECUTE) return { moves, status: "DRY RUN, not sent", why, gain };
    const r = await espnPost(WRITES + "/transactions/", cookie.header, { isLeagueManager: false, teamId: team.teamId, type: "ROSTER", memberId: cookie.swid, scoringPeriodId: snap.scoringPeriodId, executionType: "EXECUTE", items });
    return { moves, status: r.status === 200 ? "set" : "failed " + r.status + " " + (((r.body || {}).messages) || []).join("; "), why, gain };
  }
  const r = await espnPost(WRITES + "/transactions/", cookie.header, { isLeagueManager: false, teamId: team.teamId, type: "ROSTER", memberId: cookie.swid, scoringPeriodId: snap.scoringPeriodId, executionType: "EXECUTE", items });
  return { moves, status: r.status === 200 ? "set" : "failed " + r.status + " " + (((r.body || {}).messages) || []).join("; ") };
}
function resync() { try { execFileSync("python3", [path.join(dir, "tools", "sync_league.py")], { stdio: "ignore", timeout: 120000 }); } catch (e) { log("sync_league after move failed: " + e.message); } }

// ---------------- main ----------------
(async () => {
  const state = loadState();
  const report = [], acted = [], errors = [], topics = [];
  let snap; try { snap = await leagueSnapshot(); } catch (e) { console.log("⚠️ Wire pickup: ESPN league read failed (" + e.message + ")"); process.exit(0); }
  const weekTxt = "Week " + (snap.scoringPeriodId || "?");
  for (const team of TEAMS) {
    const st = teamState(state, team.name);
    const lines = [], plan = [];
    if (!snap.teams[team.name]) { errors.push(team.name + ": not found in ESPN league"); continue; }
    // Pending claims first (guard data). If the cookie/view is unreadable we still PLAN, but execute nothing: a quiet run
    // stays quiet (no 15-minute nagging while a browser is logged out), a wanted move is reported as not done.
    let cookie = null, pendErr = null;
    try { cookie = cookiesFor(team.profile); PENDING[team.teamId] = await pendingClaims(cookie.header, team.teamId); }
    catch (e) { pendErr = e.message; PENDING[team.teamId] = { drops: new Set(), adds: new Set(), n: 0 }; }
    if (process.env.FFL_DEBUG) console.error("PENDING", team.teamId, PENDING[team.teamId].n, [...PENDING[team.teamId].drops], [...PENDING[team.teamId].adds]);
    if (LINEUP) {
      // pre-kick lineup gate: no pickups. Logged-out browser → one warning per team per day (the 15-minute pickup runs stay quiet on purpose; a gate that cannot write must say so once).
      if (pendErr && EXECUTE) { lines.push("⚠️ " + loginText(pendErr) + ", so I can't fix your lineup or make pickups. Use the ESPN app until you sign in there again."); topics.push(team.name + ":login"); report.push({ team: team.name, lines, plan: [{ kind: "login" }] }); continue; }
      try {
        const E = await engine(team.name); const ls = await syncLineup(team, cookie, E, snap, true);
        if (ls.moves.length) { lines.push((EXECUTE ? "🔁 Lineup: " : "DRY RUN 🔁 Lineup: ") + ls.moves.join(", ") + " (" + ls.status + ")", "why: " + ls.why); plan.push({ kind: "lineup", moves: ls.moves, why: ls.why, gain: ls.gain }); if (EXECUTE && ls.status === "set") acted.push(team.name); log(team.name + " lineup-gate " + JSON.stringify(ls)); }
        else if (ls.held) log(team.name + " lineup-gate held " + JSON.stringify(ls));
      } catch (e) { lines.push("⚠️ Lineup gate: " + e.message); errors.push(team.name + ": lineup gate " + e.message); log(team.name + " lineup-gate error " + e.message); }
      report.push({ team: team.name, lines, plan }); continue;
    }
    if (PENDING[team.teamId].n) lines.push("Pending waiver claims: " + PENDING[team.teamId].n + " (their drop men are protected)");
    for (let i = 0; i < MAX_MOVES; i++) {
      if (st.moves >= MAX_DAY) { lines.push("Daily cap reached (" + MAX_DAY + " moves today), nothing more until tomorrow."); break; }
      let E; try { E = await engine(team.name); } catch (e) { errors.push(team.name + ": engine failed: " + e.message); break; }
      const mv = planOne(E, st, snap, team.teamId);
      if (mv.skip) { lines.push("Skipped: " + mv.skip); break; }
      if (mv.none) { if (i === 0) { lines.push(mv.sits ? "You sit this week, no this-week moves; no season-long add clears the bar." : "No move: nothing on the wire clears the bar."); if (WANT_JSON) plan.push({ skips: mv.skips }); } break; }
      plan.push(mv);
      const head = "➕ " + mv.add.name + " " + mv.add.pos + " " + (mv.add.team || "") + " · " + r1(mv.add.mu) + " proj" + (mv.gain != null ? " · " + sgn(mv.gain) + " this week" : "");
      const dropL = mv.irMove ? "🩹 " + mv.irMove.name + " to the IR slot first (opens the spot, no drop)" : mv.drop ? "➖ " + mv.drop.name + " " + mv.drop.pos + " · ROS #" + (mv.drop.ros != null ? mv.drop.ros : "–") : "open roster spot, no drop";
      if (!EXECUTE) { lines.push("DRY RUN " + head, dropL, "why: " + plain(mv.why)); if (pendErr) lines.push("(pending waiver claims not read: " + pendErr + ")"); break; }
      if (pendErr) { lines.push("Suggested: " + head, dropL, "⚠️ Not done. " + loginText(pendErr) + ", so I can't make pickups or fix your lineup. Use the ESPN app if you want this one."); topics.push(team.name + ":login", team.name + ":want:" + mv.add.name); break; }
      try {
        cookie = cookie || cookiesFor(team.profile);
        const res = await execMove(team, cookie, snap, mv);
        log(team.name + " " + mv.kind + " add " + mv.add.name + " drop " + (mv.drop ? mv.drop.name : "-") + " → " + JSON.stringify(res.steps));
        if (!res.ok) { const last = res.steps[res.steps.length - 1]; lines.push("⚠️ Tried " + head, dropL, "ESPN said: " + (last.result || last.status)); errors.push(team.name + ": " + mv.add.name + " failed"); topics.push(team.name + ":failed:" + mv.add.name); break; }
        st.moves++; st.added.push(mv.add.name); if (mv.drop) st.dropped.push(mv.drop.name); saveState(state);
        acted.push(team.name);
        lines.push(head, dropL, "why: " + plain(mv.why));
        snap = res.snap; resync();
      } catch (e) { errors.push(team.name + ": " + e.message); lines.push("⚠️ " + mv.add.name + ": " + e.message); log(team.name + " error " + e.message); break; }
    }
    // a pickup on the bench is worth nothing: set the lineup (lock-aware) only in a run that made a pickup
    if (EXECUTE && acted.includes(team.name)) {
      try { const E2 = await engine(team.name); const ls = await syncLineup(team, cookie || cookiesFor(team.profile), E2, snap); lines.push(ls.moves.length ? "Lineup: " + ls.moves.join(", ") + " (" + ls.status + ")" : "Lineup: already right."); log(team.name + " lineup " + JSON.stringify(ls)); }
      catch (e) { lines.push("⚠️ Lineup not set: " + e.message); errors.push(team.name + ": lineup " + e.message); }
    }
    report.push({ team: team.name, lines, plan });
  }
  if (WANT_JSON) { console.log(JSON.stringify({ when: nowCT(), week: snap.scoringPeriodId, execute: EXECUTE, report, errors }, null, 1)); return; }
  const nothing = !acted.length && !errors.length && report.every(r => !r.plan.length);
  if (nothing) { console.log(HEARTBEAT ? "🧲 Wire check · " + weekTxt + " · " + nowCT() + " · both teams checked, nothing on the wire clears the bar." : "NO_REPLY"); return; }
  const said = topics.concat(errors.map(e => "err:" + e.replace(/\d+/g, "#")));
  if (EXECUTE && !HEARTBEAT && !acted.length && !newToday(state, said)) { log("already said today, staying quiet: " + said.join(" | ")); console.log("NO_REPLY"); return; }
  const out = [(LINEUP ? "🔁 Lineup gate · " : "🧲 Wire pickup · ") + weekTxt + " · " + nowCT() + (EXECUTE ? "" : " · DRY RUN")];
  report.forEach(r => { if (r.lines.length) out.push("", r.team, ...r.lines); });   // a team with nothing to say gets no empty block (gate post 2026-12-21)
  if (errors.length) out.push("", "Needs a look: " + errors.join(" · "));
  console.log(out.join("\n"));
})().catch(e => { log("fatal " + (e.stack || e.message)); console.log("⚠️ Wire pickup crashed: " + e.message); });
