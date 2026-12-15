#!/usr/bin/env node
// Submit the dashboard's waiver claim sheet to ESPN as pending WAIVER claims (priority-based league, processed Wed 2:00 AM CT).
// Jose 2026-12-15: "submit all waiver picks for both teams". ESPN processes every pending claim whose add is still available and
// whose drop is still on the roster — there is NO "only if the row above failed" semantics — so a backup row is only safe when it
// shares the primary's drop (it then fails PLAYERALREADYDROPPED). Backups that walk to a different drop are NOT submitted
// (they would land as extra pickups); the plan file lists exactly what is sent, top to bottom, per team.
// Usage: node tools/submit_claims.js <plan.json> [--execute]    (dry run resolves ids + ESPN status + existing pending claims)
const fs = require("fs"), path = require("path"), zlib = require("zlib"), { execFileSync } = require("child_process");
const dir = path.join(__dirname, ".."); const DATA = path.join(dir, "data");
const J = f => JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8"));
const args = process.argv.slice(2); const EXECUTE = args.includes("--execute"); const planFile = args.find(a => !a.startsWith("--"));
if (!planFile) { console.error("usage: submit_claims.js <plan.json> [--execute]"); process.exit(2); }
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const LID = (() => { try { return J("league.json").leagueId; } catch (e) { return 882823976; } })();
const YR = (() => { try { return J("league.json").season || 2026; } catch (e) { return 2026; } })();
const READS = `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${YR}/segments/0/leagues/${LID}`;
const WRITES = `https://lm-api-writes.fantasy.espn.com/apis/v3/games/ffl/seasons/${YR}/segments/0/leagues/${LID}`;
const ESPN_TEAM = { 1: "ATL", 2: "BUF", 3: "CHI", 4: "CIN", 5: "CLE", 6: "DAL", 7: "DEN", 8: "DET", 9: "GB", 10: "TEN", 11: "IND", 12: "KC", 13: "LV", 14: "LAR", 15: "MIA", 16: "MIN", 17: "NE", 18: "NO", 19: "NYG", 20: "NYJ", 21: "PHI", 22: "ARI", 23: "PIT", 24: "LAC", 25: "SF", 26: "SEA", 27: "TB", 28: "WAS", 29: "CAR", 30: "JAX", 33: "BAL", 34: "HOU" };
const TEAM_NAME = { ATL: "Atlanta Falcons", BUF: "Buffalo Bills", CHI: "Chicago Bears", CIN: "Cincinnati Bengals", CLE: "Cleveland Browns", DAL: "Dallas Cowboys", DEN: "Denver Broncos", DET: "Detroit Lions", GB: "Green Bay Packers", TEN: "Tennessee Titans", IND: "Indianapolis Colts", KC: "Kansas City Chiefs", LV: "Las Vegas Raiders", LAR: "Los Angeles Rams", MIA: "Miami Dolphins", MIN: "Minnesota Vikings", NE: "New England Patriots", NO: "New Orleans Saints", NYG: "New York Giants", NYJ: "New York Jets", PHI: "Philadelphia Eagles", ARI: "Arizona Cardinals", PIT: "Pittsburgh Steelers", LAC: "Los Angeles Chargers", SF: "San Francisco 49ers", SEA: "Seattle Seahawks", TB: "Tampa Bay Buccaneers", WAS: "Washington Commanders", CAR: "Carolina Panthers", JAX: "Jacksonville Jaguars", BAL: "Baltimore Ravens", HOU: "Houston Texans" };
const ESPN_POS = { 1: "QB", 2: "RB", 3: "WR", 4: "TE", 5: "K", 16: "DST" };
const norm = s => (s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, "").replace(/\bd\/st\b/g, "").replace(/[^a-z]/g, "");
const KONA = { "X-Fantasy-Source": "kona", "X-Fantasy-Platform": "kona-PROD-1dc40132dc2070ef47881dc95b633e62cebc9913", "Accept": "application/json", "Content-Type": "application/json" };
function decodeBody(buf) { let b = Buffer.from(buf); for (let i = 0; i < 3 && b.length > 2 && b[0] === 0x1f && b[1] === 0x8b; i++) b = zlib.gunzipSync(b); return JSON.parse(b.toString("utf8")); }
async function espnGet(url, extra) { for (let i = 0; i < 4; i++) { try { const r = await fetch(url, { headers: { Accept: "application/json", ...(extra || {}) } }); if (r.status >= 500 || r.status === 429) throw new Error("http " + r.status); if (!r.ok) throw Object.assign(new Error("http " + r.status), { final: true }); return decodeBody(await r.arrayBuffer()); } catch (e) { if (e.final || i === 3) throw e; await new Promise(r => setTimeout(r, 1500 * (i + 1))); } } }
async function espnPost(url, cookie, body) { const r = await fetch(url, { method: "POST", headers: { ...KONA, Cookie: cookie }, body: JSON.stringify(body) }); let j = null; try { j = decodeBody(await r.arrayBuffer()); } catch (e) {} return { status: r.status, body: j }; }
function cookiesFor(profile) {
  const out = execFileSync("openclaw", ["browser", "cookies", "--json"].concat(profile ? ["--browser-profile", profile] : []), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  const j = JSON.parse(out.slice(out.indexOf("{"))); const c = {}; (j.cookies || []).forEach(x => { if ((x.name === "espn_s2" || x.name === "SWID") && /espn/.test(x.domain)) c[x.name] = x.value; });
  if (!c.espn_s2 || !c.SWID) throw new Error(`no ESPN login in browser profile ${profile || "default"}`); return { header: `espn_s2=${c.espn_s2}; SWID=${c.SWID}`, swid: c.SWID };
}
async function snapshot() {
  const d = await espnGet(READS + "?view=mRoster&view=mTeam");
  const teams = {}; (d.teams || []).forEach(t => { const name = (t.name || ((t.location || "") + " " + (t.nickname || ""))).trim(); const idx = {}; ((t.roster || {}).entries || []).forEach(e => { const p = (e.playerPoolEntry || {}).player || {}; const pos = ESPN_POS[p.defaultPositionId]; const tm = ESPN_TEAM[p.proTeamId]; const nm = pos === "DST" ? (TEAM_NAME[tm] || p.fullName) : p.fullName; idx[norm(nm)] = { id: e.playerId, name: nm, pos, slotId: e.lineupSlotId }; }); teams[name] = { id: t.id, roster: idx, waiverRank: t.waiverRank }; });
  const flt = JSON.stringify({ players: { filterSlotIds: { value: [0, 2, 4, 6, 17, 16] }, limit: 1500, sortPercOwned: { sortPriority: 1, sortAsc: false } } });
  const kp = await espnGet(READS + "?view=kona_player_info", { "x-fantasy-filter": flt });
  const byName = {}; (kp.players || []).forEach(x => { const p = x.player || {}; const pos = ESPN_POS[p.defaultPositionId]; if (!pos) return; const tm = ESPN_TEAM[p.proTeamId]; const name = pos === "DST" ? (TEAM_NAME[tm] || p.fullName) : p.fullName; byName[norm(name)] = { id: x.id != null ? x.id : p.id, name, pos, team: tm, status: x.status, onTeamId: x.onTeamId || 0 }; });
  return { scoringPeriodId: d.scoringPeriodId || (d.status || {}).currentMatchupPeriod, teams, byName };
}
async function pending(cookie, teamId) {
  const r = await fetch(READS + "?view=mPendingTransactions", { headers: { ...KONA, Cookie: cookie.header } }); const d = decodeBody(await r.arrayBuffer());
  return (d.pendingTransactions || []).filter(t => t.teamId === teamId).map(t => ({ id: t.id, type: t.type, status: t.status, processDate: t.processDate, items: (t.items || []).map(i => ({ playerId: i.playerId, type: i.type })) }));
}
(async () => {
  const snap = await snapshot(); const idName = {}; Object.values(snap.byName).forEach(p => idName[p.id] = p.name); Object.values(snap.teams).forEach(t => Object.values(t.roster).forEach(p => idName[p.id] = p.name));
  const report = { at: new Date().toISOString(), executed: EXECUTE, scoringPeriodId: snap.scoringPeriodId, teams: [] };
  for (const team of plan.teams) {
    const cookie = cookiesFor(team.profile || null); const tid = snap.teams[team.name] && snap.teams[team.name].id;
    if (!tid) throw new Error("team not in league read: " + team.name);
    const roster = snap.teams[team.name].roster; const before = await pending(cookie, tid);
    console.log(`\n=== ${team.name} (teamId ${tid}, waiver rank ${snap.teams[team.name].waiverRank}) — ${before.length} pending claim(s) already ===`);
    before.forEach(t => console.log("   pending " + t.id + " " + t.type + " " + t.status + " " + t.items.map(i => i.type + " " + (idName[i.playerId] || i.playerId)).join(", ") + " · processes " + (t.processDate ? new Date(t.processDate).toLocaleString("en-US", { timeZone: "America/Chicago" }) : "?")));
    const out = { name: team.name, teamId: tid, before, rows: [] };
    for (const row of team.rows) {
      const add = snap.byName[norm(row.add)], drop = roster[norm(row.drop)];
      const r = { add: row.add, drop: row.drop, addId: add && add.id, addStatus: add && add.status, addOnTeam: add && add.onTeamId, dropId: drop && drop.id, dropOnRoster: !!drop };
      const dup = before.find(t => t.items.some(i => i.type === "ADD" && i.playerId === r.addId) && t.items.some(i => i.type === "DROP" && i.playerId === r.dropId));
      let ok = !!(add && drop) && (add.status === "WAIVERS" || add.status === "FREEAGENT") && !dup;
      r.note = !add ? "add not in ESPN pool" : !drop ? "drop not on roster" : dup ? "already pending (" + dup.id + ")" : add.status !== "WAIVERS" && add.status !== "FREEAGENT" ? "add status " + add.status + (add.onTeamId ? " (team " + add.onTeamId + ")" : "") : add.status;
      console.log(`   ${ok ? "✔" : "✖"} ADD ${row.add} [${r.addId} ${r.addStatus}]  DROP ${row.drop} [${r.dropId}]  ${r.note}`);
      if (ok && EXECUTE) {
        const body = { isLeagueManager: false, teamId: tid, type: add.status === "FREEAGENT" ? "FREEAGENT" : "WAIVER", memberId: cookie.swid, scoringPeriodId: snap.scoringPeriodId, executionType: "EXECUTE", items: [{ playerId: add.id, type: "ADD", toTeamId: tid }, { playerId: drop.id, type: "DROP", fromTeamId: tid }] };
        const resp = await espnPost(WRITES + "/transactions/", cookie.header, body);
        r.post = { status: resp.status, result: (resp.body || {}).status || ((resp.body || {}).messages || []).join("; "), id: (resp.body || {}).id, isPending: (resp.body || {}).isPending };
        console.log(`      → POST ${resp.status} ${r.post.result} ${r.post.id || ""}${r.post.isPending ? " (pending)" : ""}`);
        if (resp.status !== 200) console.log("      body: " + JSON.stringify(resp.body || {}).slice(0, 400));
      }
      out.rows.push(r);
    }
    out.after = EXECUTE ? await pending(cookie, tid) : before;
    if (EXECUTE) { console.log(`   now pending: ${out.after.length}`); out.after.forEach((t, i) => console.log(`   ${i + 1}. ${t.type} ${t.status} ${t.items.map(x => x.type + " " + (idName[x.playerId] || x.playerId)).join(" / ")} · processes ${t.processDate ? new Date(t.processDate).toLocaleString("en-US", { timeZone: "America/Chicago" }) : "?"}`)); }
    out.afterNamed = out.after.map(t => ({ id: t.id, status: t.status, processDate: t.processDate, add: t.items.filter(i => i.type === "ADD").map(i => idName[i.playerId] || i.playerId).join("+"), drop: t.items.filter(i => i.type === "DROP").map(i => idName[i.playerId] || i.playerId).join("+") }));
    report.teams.push(out);
  }
  const outF = path.join(dir, "logs", "claims_" + new Date().toISOString().slice(0, 10) + (EXECUTE ? "" : "_dry") + ".json"); fs.writeFileSync(outF, JSON.stringify(report, null, 1)); console.log("\nwrote " + outF);
})().catch(e => { console.error("crash", e); process.exit(1); });
