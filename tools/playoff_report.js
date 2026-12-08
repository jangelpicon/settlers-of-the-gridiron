#!/usr/bin/env node
// Playoff picture for #fantasy-football — Jose 2026-12-04: "start doing playoff projections, just like in NFL shows, with
// who's in / bubble, all of that. during season only. and then do a playoff one for when that section starts. do one for
// day before game days as well."
//
// 2026-12-05 pm: the numbers now come from season.html's own Playoffs tab (T.playoffPicture(): exact clinch/elimination,
// NFL-style clinching scenarios, per-game stakes, bracket mode) — this script only formats them as Discord text + the PNG.
// Jose: the dashboard is the source of truth, so the post and the tab can never disagree. What the picture carries:
//   * exact clinch / elimination math over every remaining regular-season outcome (win-only, ties at the cut-line
//     count AGAINST a clinch and FOR staying alive — the tiebreak is total points, which nobody can know yet)
//   * "clinches with N more wins" / "alive with N of M" per team
//   * seed + first-round-bye odds, title odds, and this week's games with the playoff odds riding on each result
//   * a rooting guide for Jose's two teams (ur done, SACK OF WHEAT)
//   * playoff mode once the regular season is over: bracket, this round's games, title odds, who is out
// Prints plain Discord text (no markdown tables — Jose reads on a phone). The cron is an OpenClaw command cron whose
// stdout is announced to the channel; "NO_REPLY" keeps it silent (season over). From the repo root:
//   node tools/playoff_report.js            # print the report
//   node tools/playoff_report.js --json     # machine-readable numbers too
//   node tools/playoff_report.js --fake-week 16   # dev: resolve the remaining regular season with the model to smoke-test playoff mode
"use strict";
const fs = require("fs"), path = require("path"), { JSDOM } = require("jsdom");
const dir = path.join(__dirname, "..");
const J = f => JSON.parse(fs.readFileSync(path.join(dir, "data", f), "utf8"));
const opt = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? (process.argv[i + 1] != null && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : true) : d; };
const N = parseInt(opt("--n", "40000"), 10), FAKE = opt("--fake-week", null), WANT_JSON = !!opt("--json", false), HTML = opt("--html", null);
const V = { mode: null, rows: [], games: [], mine: [], sitting: [], bracket: null };   // view model for the graphic (--html), filled alongside the text
const MINE = ["ur done", "SACK OF WHEAT"];               // Jose's teams (jose-manages-two-fantasy-teams)
const html = fs.readFileSync(path.join(dir, "season.html"), "utf8");
const season = J("season.json"), rosters = J("rosters.json"), exclusions = J("exclusions.json"), trades = J("trades.json");
let proj = null; try { proj = J("projections.json"); } catch (e) {}
let matchups = null; try { matchups = J("matchups.json"); } catch (e) {}
let pool = null; try { pool = J("espn_pool.json"); } catch (e) {}
const history = J("league_history.json"), settings = J("settings.json");

// ---- seeded normals: the report must print the same numbers twice in a row ----
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function normals(seed) { const u = rng(seed); let spare = null; return () => { if (spare != null) { const s = spare; spare = null; return s; } let a, b, r; do { a = u() * 2 - 1; b = u() * 2 - 1; r = a * a + b * b; } while (r >= 1 || r === 0); const m = Math.sqrt(-2 * Math.log(r) / r); spare = b * m; return a * m; }; }
const phi = z => { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z >= 0 ? 1 - p : p; };
const pct = p => p == null ? "–" : p >= 0.9995 ? "100%" : p > 0 && p < 0.0005 ? "<0.1%" : p >= 0.095 ? Math.round(p * 100) + "%" : (Math.round(p * 1000) / 10) + "%";
const pts = x => Math.round(x).toLocaleString("en-US");
const rec = (w, g) => { const ties = Math.round((w % 1) * 2); const W = Math.floor(w), L = g - W - ties; return ties ? `${W}-${L}-${ties}` : `${W}-${L}`; };
const star = t => MINE.includes(t) ? "★ " : "";

// ======================= the graphic (Jose 2026-12-05: "make a visual instead") =======================
// Fixed row heights so the headless-Chrome screenshot can be sized exactly: the total is written into a <!-- height:N --> comment.
// Dark surface, status colors carry an icon + label (never color alone), one sequential hue for the odds bars, text in text tokens.
const esc = x => String(x).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function renderHtml(V) {
  const W = 1080, PAD = 40;
  const STATE = { clinched: ["✓", "CLINCHED", "#0ca30c"], in: ["●", "IN TODAY", "#3987e5"], bubble: ["◐", "BUBBLE", "#fab219"], out: ["✕", "OUT", "#d03b3b"] };
  const P = p => p == null ? "–" : p >= 0.9995 ? "100%" : p > 0 && p < 0.0005 ? "<1%" : p >= 0.095 ? Math.round(p * 100) + "%" : (Math.round(p * 1000) / 10) + "%";
  const starName = (t, mine) => (mine ? '<span class="star">★</span> ' : "") + esc(t);
  let h = 0; const parts = [];
  const sec = (title, extra) => { h += 74; parts.push(`<div class="sec"><span>${esc(title)}</span>${extra ? `<small>${esc(extra)}</small>` : ""}</div>`); };
  h += 168; parts.push(`<div class="hdr"><div class="kicker">${esc(V.league)} · ${V.mode === "season" ? "PLAYOFF PICTURE" : "PLAYOFFS"}</div><div class="h1">${esc(V.title)}</div><div class="sub">${esc(V.sub)}</div></div>`);
  if (V.mode === "season") {
    sec("Standings", "playoff odds bar · title odds · status");
    const P0 = V.rows.filter(r => r.state !== "bubble" && r.state !== "out").length || 6;
    V.rows.forEach((r, k) => {
      const [ic, lab, col] = STATE[r.state];
      h += 92; parts.push(`<div class="row${r.mine ? " mine" : ""}"><div class="seed">${r.seed}</div><div class="who"><div class="name">${r.letters ? `<span class="lt${r.letters === "e" ? " e" : ""}">${r.letters}</span>` : ""}${r.lettersHold ? `<span class="lt proj${r.lettersHold === "e" ? " e" : ""}">${r.lettersHold}</span>` : ""}${starName(r.team, r.mine)}</div><div class="meta">${esc(r.rec)} · ${Math.round(r.pf).toLocaleString("en-US")} pts${r.note ? " · " + esc(r.note.replace(/^clinches with (\d+) more wins?$/, "$1 more to clinch").replace(/^needs (\d+) of (\d+) \+ help$/, "needs $1 of $2 + help")) : ""}</div></div>
        <div class="bar"><div class="fill" style="width:${Math.max(2, Math.round(r.poff * 100))}%"></div><div class="pct">${P(r.poff)}</div></div>
        <div class="title">${r.state === "out" ? "–" : P(r.title)}<small>title</small></div>
        <div class="chip" style="--c:${col}"><span>${ic}</span>${lab}</div></div>`);
      if (k === 5 && V.rows.length > 6) { h += 34; parts.push(`<div class="cut"><span>CUT LINE · ${P0} make it</span></div>`); }
    });
    if (V.today) {
      sec("If the playoffs started today", "higher seed hosts");
      const cells = V.today.byes.map(b => `<div class="bt"><span class="sd">${b.seed}</span>${starName(b.team, V.mine_names.includes(b.team))}<small>first-round bye</small></div>`)
        .concat(V.today.games.map(g => `<div class="bt"><span class="sd">${g.as}</span>${starName(g.away, V.mine_names.includes(g.away))}<small>at</small><span class="sd">${g.hs}</span>${starName(g.home, V.mine_names.includes(g.home))}</div>`));
      h += 56 * cells.length + 16; parts.push(`<div class="today">${cells.join("")}</div>`);
    }
    if (V.games.length) {
      sec("This week", "win odds from the lineup projections · playoff odds if win / if loss");
      V.games.forEach(g => {
        const wa = Math.round(g.pA * 100);
        h += 118; parts.push(`<div class="game"><div class="teams"><div class="t l">${starName(g.a, V.mine_names.includes(g.a))}<b>${wa}%</b></div><div class="t r"><b>${100 - wa}%</b>${starName(g.b, V.mine_names.includes(g.b))}</div></div>
          <div class="split"><div class="la" style="width:${wa}%"></div><div class="lb" style="width:${100 - wa}%"></div></div>
          <div class="stake">${g.projA != null ? `proj ${g.projA.toFixed(0)}–${g.projB.toFixed(0)} · ` : ""}${g.stakes.length ? g.stakes.map(esc).join(" · ") : "no playoff odds move"}</div></div>`);
      });
      if (V.sitting.length) { h += 40; parts.push(`<div class="note">Sitting out: ${V.sitting.map(esc).join(", ")}</div>`); }
    }
    if (V.scenarios && V.scenarios.length) {
      sec("Clinching scenarios", "this week · OR between options, + within one");
      V.scenarios.forEach(sc => sc.items.forEach(it => { const t = `${esc(sc.team)} ${it.bad ? "is <b class=\"bad\">eliminated</b> with" : "clinches <b>" + esc(it.goal) + "</b> with"}: ${it.opts.map(esc).join(' <i>OR</i> ')}`; const nl = Math.ceil(t.replace(/<[^>]+>/g, "").length / 78); h += 30 * nl + 14; parts.push(`<div class="scn" style="height:${30 * nl + 14}px">${t}</div>`); }));
    }
    if (V.mine.length) {
      sec("Jose's teams", "what they need · who to root for");
      V.mine.forEach(m => {
        h += 170; parts.push(`<div class="card"><div class="big"><div class="n">${P(m.poff)}</div><div class="l">playoffs</div></div><div class="big"><div class="n">${P(m.title)}</div><div class="l">title</div></div>
          <div class="txt"><div class="name"><span class="star">★</span> ${esc(m.team)}</div><div class="need">${esc(m.need)}${m.winOut != null && m.poff < 0.995 ? ` · win out → in ${P(m.winOut)}` : ""}</div><div class="root">${m.roots.length ? "Root for: " + m.roots.map(esc).join(" · ") : m.poff >= 0.995 || m.poff === 0 ? "" : "No other game this week moves its odds"}</div></div></div>`);
      });
    }
  } else {
    const B = V.bracket;
    sec("This round");
    B.games.forEach(g => { const wa = Math.round(g.pA * 100); h += 118; parts.push(`<div class="game"><div class="teams"><div class="t l"><span class="sd">${g.sa}</span>${starName(g.a, V.mine_names.includes(g.a))}<b>${wa}%</b></div><div class="t r"><b>${100 - wa}%</b>${starName(g.b, V.mine_names.includes(g.b))}<span class="sd">${g.sb}</span></div></div><div class="split"><div class="la" style="width:${wa}%"></div><div class="lb" style="width:${100 - wa}%"></div></div><div class="stake">${g.projA != null ? `proj ${g.projA.toFixed(0)}–${g.projB.toFixed(0)}` : "season model"}</div></div>`); });
    if (B.resting.length) { h += 40; parts.push(`<div class="note">Bye this round: ${B.resting.map(r => `(${r.seed}) ${esc(r.team)}`).join(", ")}</div>`); }
    sec("Title odds");
    B.title.forEach(t => { h += 64; parts.push(`<div class="trow"><div class="name"><span class="sd">${t.seed}</span>${starName(t.team, V.mine_names.includes(t.team))}</div><div class="bar"><div class="fill" style="width:${Math.max(2, Math.round(t.p * 100))}%"></div><div class="pct">${P(t.p)}</div></div></div>`); });
    if (B.out.length) { h += 90; parts.push(`<div class="note tall">Out: ${B.out.map(o => esc(o.team) + (o.lostR ? ` (lost R${o.lostR})` : "")).join(", ")}</div>`); }
  }
  h += 60; parts.push(`<div class="foot">${esc(V.stamp)} · dashboard season simulator · ★ Jose's teams</div>`);
  h += PAD * 2;
  return `<!doctype html><!-- height:${h} --><html><head><meta charset="utf-8"><meta name="viewport" content="width=${W}"><style>
  :root{color-scheme:dark;--s1:#1a1a19;--s2:#242422;--s3:#2f2f2c;--t1:#ffffff;--t2:#c3c2b7;--t3:#8f8e85;--blue:#3987e5;--blue2:#1c5cab;--star:#fab219}
  *{box-sizing:border-box;margin:0;padding:0} body{width:${W}px;background:var(--s1);color:var(--t1);font:28px/1.25 -apple-system,"SF Pro Text",Helvetica,Arial,sans-serif;padding:${PAD}px}
  .hdr{height:168px;padding-top:6px} .kicker{font-size:22px;letter-spacing:.12em;color:var(--t3);font-weight:700} .h1{font-size:60px;font-weight:800;line-height:1.1;margin-top:8px} .sub{font-size:24px;color:var(--t2);margin-top:10px}
  .sec{height:74px;display:flex;align-items:flex-end;gap:16px;padding-bottom:14px;border-bottom:2px solid var(--s3);margin-bottom:0} .sec span{font-size:30px;font-weight:800;letter-spacing:.02em} .sec small{font-size:21px;color:var(--t3);padding-bottom:4px}
  .row{height:92px;display:grid;grid-template-columns:52px 1fr 240px 100px 200px;align-items:center;gap:16px;border-bottom:1px solid var(--s2)} .row>*{min-width:0} .row.mine{background:linear-gradient(90deg,#26261f,transparent 70%)}
  .seed{font-size:34px;font-weight:800;color:var(--t2);text-align:center} .name{font-size:29px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} .meta{font-size:21px;color:var(--t3);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .star{color:var(--star)} .bar{position:relative;height:30px;background:var(--s3);border-radius:4px;overflow:hidden} .fill{height:100%;background:var(--blue);border-radius:4px} .pct{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:21px;font-weight:700;text-shadow:0 0 6px rgba(0,0,0,.8)}
  .title{font-size:28px;font-weight:700;text-align:right;line-height:1} .title small{display:block;font-size:17px;color:var(--t3);font-weight:500;margin-top:4px}
  .chip{justify-self:end;white-space:nowrap;display:inline-flex;align-items:center;gap:8px;height:40px;padding:0 12px;border-radius:20px;font-size:17px;font-weight:800;letter-spacing:.04em;color:var(--c);border:2px solid var(--c)} .chip span{font-size:17px}
  .cut{height:34px;display:flex;align-items:center;gap:12px;color:var(--t3);font-size:17px;font-weight:800;letter-spacing:.1em} .cut:before,.cut:after{content:"";flex:1;border-top:3px dashed #d03b3b}
  .game{height:118px;padding-top:14px;border-bottom:1px solid var(--s2)} .teams{display:flex;justify-content:space-between;font-size:26px;font-weight:700} .t{display:flex;align-items:center;gap:12px;white-space:nowrap} .t b{color:var(--t1);font-size:30px} .t.l b{margin-left:4px} .t.r b{margin-right:4px}
  .split{display:flex;height:14px;margin:10px 0 8px;gap:2px} .la{background:var(--blue);border-radius:4px 0 0 4px} .lb{background:var(--blue2);border-radius:0 4px 4px 0} .stake{font-size:20px;color:var(--t2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .note{height:40px;display:flex;align-items:center;font-size:21px;color:var(--t3)} .note.tall{height:90px;line-height:1.3}
  .card{height:170px;display:grid;grid-template-columns:150px 150px 1fr;align-items:center;gap:20px;border-bottom:1px solid var(--s2)} .big .n{font-size:52px;font-weight:800;line-height:1} .big .l{font-size:19px;color:var(--t3);margin-top:4px;letter-spacing:.08em}
  .txt .name{font-size:30px} .need{font-size:22px;color:var(--t2);margin-top:6px} .root{font-size:21px;color:var(--t3);margin-top:6px;line-height:1.2;max-height:52px;overflow:hidden}
  .sd{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:50%;background:var(--s3);font-size:19px;font-weight:800;margin:0 10px;color:var(--t2)} .t.l .sd{margin-left:0} .t.r .sd{margin-right:0}
  .trow{height:64px;display:grid;grid-template-columns:1fr 420px;align-items:center;gap:16px;border-bottom:1px solid var(--s2)} .trow .name{font-size:27px}
  .lt{display:inline-block;font-weight:800;color:var(--star);margin-right:6px} .lt.e{color:#d03b3b} .lt.proj{font-weight:700;border:2px dashed #b08a3a;padding:0 6px;border-radius:6px}
  .today{padding-top:8px} .bt{height:56px;display:flex;align-items:center;gap:10px;font-size:26px;font-weight:700;border-bottom:1px solid var(--s2);white-space:nowrap;overflow:hidden} .bt small{font-size:19px;color:var(--t3);font-weight:500;margin:0 8px} .bt .sd{margin:0}
  .scn{font-size:22px;color:var(--t2);line-height:30px;padding-top:7px;border-bottom:1px solid var(--s2);overflow:hidden} .scn b{color:var(--t1)} .scn b.bad{color:#d03b3b} .scn i{font-style:normal;color:var(--t3);font-weight:800;font-size:17px;margin:0 6px}
  .foot{height:60px;display:flex;align-items:flex-end;font-size:19px;color:var(--t3)}
  </style></head><body>${parts.join("\n")}</body></html>`;
}

(async () => {
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "http://localhost/", beforeParse(w) { w.__seasonNoAutoLoad = true; } });
  await new Promise(r => setTimeout(r, 50));
  const w = dom.window, T = w.__seasonTest;
  T.setSettings(settings);
  const reg = settings.regularSeasonWeeks, P0 = settings.playoffTeamCount, rounds = settings.playoffRounds != null ? settings.playoffRounds : Math.ceil(Math.log2(P0));
  const poWeeks = (settings.playoffScoringPeriods || []).map(a => Array.isArray(a) ? a[0] : a);
  let hist = history;
  if (FAKE) {   // dev fixture: finish the regular season (and the playoff rounds before the fake week) with each team's observed mean
    const fw = parseInt(FAKE, 10); const AS0 = {}; hist = JSON.parse(JSON.stringify(history));
    hist.schedule.forEach(r => { if (r.winner !== "UNDECIDED" && r.home && r.away) { (AS0[r.home] = AS0[r.home] || []).push(r.hp); (AS0[r.away] = AS0[r.away] || []).push(r.ap); } });
    const mean = t => (AS0[t] || [100]).reduce((s, x) => s + x, 0) / ((AS0[t] || [1]).length);
    const u = rng(7);
    hist.schedule.forEach(r => { if (r.w < fw && r.winner === "UNDECIDED") { if (r.home && r.away) { r.hp = +(mean(r.home) + (u() - .5) * 30).toFixed(1); r.ap = +(mean(r.away) + (u() - .5) * 30).toFixed(1); r.winner = r.hp > r.ap ? "HOME" : "AWAY"; } else { r.hp = +mean(r.home).toFixed(1); r.winner = "HOME"; } } });
    const W = {}, Gp = {}, PF = {}; hist.schedule.forEach(r => { if (r.w <= reg && r.home && r.away && r.winner !== "UNDECIDED") { [r.home, r.away].forEach(t => { W[t] = W[t] || 0; Gp[t] = (Gp[t] || 0) + 1; PF[t] = (PF[t] || 0); }); PF[r.home] += r.hp; PF[r.away] += r.ap; W[r.winner === "HOME" ? r.home : r.away]++; } });
    const ord = Object.keys(W).sort((a, b) => (W[b] / Gp[b] - W[a] / Gp[a]) || (PF[b] - PF[a])), sd = ord.slice(0, P0), bo = T.simBracketOrder(rounds);
    let br = bo.map(x => x <= P0 ? sd[x - 1] : null);
    for (let r = 0; r < rounds; r++) { const wk = poWeeks[r] != null ? poWeeks[r] : reg + 1 + r; if (wk >= fw) break; const nx = []; for (let k = 0; k < br.length; k += 2) { const a = br[k], b = br[k + 1]; if (a == null || b == null) { nx.push(a != null ? a : b); continue; } const hp = +(mean(a) + (u() - .5) * 30).toFixed(1), ap = +(mean(b) + (u() - .5) * 30).toFixed(1); hist.schedule.push({ w: wk, home: a, away: b, hp, ap, winner: hp > ap ? "HOME" : "AWAY" }); nx.push(hp > ap ? a : b); } br = nx; }
    hist.currentWeek = fw;
  }
  T.inject(season, rosters, exclusions, trades, proj, pool, matchups, hist);
  const PP = T.playoffPicture();
  if (!PP || PP.mode === "over") { console.log("NO_REPLY"); return; }
  const lines = [], cw = PP.week;
  const P = p => pct(p);
  if (PP.mode === "season") {
    V.mode = "season"; V.title = `Week ${cw} of ${PP.reg}`; V.sub = `${PP.P0} of ${PP.teams} make it · top ${PP.byes} get a first-round bye · seeds by record, then total points`;
    const weeksLeft = PP.reg - cw + 1;
    lines.push(`🏈 Playoff picture · Week ${cw} of ${PP.reg} · ${PP.P0} of ${PP.teams} make it · top ${PP.byes} get a first-round bye`);
    lines.push(`Seeds: record, then total points. ${weeksLeft} week${weeksLeft === 1 ? "" : "s"} left incl. this one. x clinched · z bye · * #1 seed · e eliminated.`);
    lines.push("");
    const chip = r => r.state === "clinched" ? "✅ clinched" : r.state === "out" ? "❌ eliminated" : r.state === "in" ? "🟢 in today" : "🟡 in the hunt";
    PP.rows.forEach(r => {
      const bits = [r.rec, `${pts(r.pf)} pts`, `in ${P(r.poff)}`];
      if (r.state !== "out") { if (PP.byes && r.bye >= 0.005) bits.push(`bye ${P(r.bye)}`); bits.push(`title ${P(r.title)}`); }
      lines.push(`${r.seed}. ${star(r.team)}${r.letters ? r.letters + "-" : ""}${r.lettersHold ? "(" + r.lettersHold + ")" : ""}${r.team} · ${bits.join(" · ")} · ${chip(r)}${r.need ? " · " + r.need : ""}`);
      V.rows.push({ seed: r.seed, team: r.team, mine: MINE.includes(r.team), rec: r.rec, pf: r.pf, poff: r.poff, bye: r.bye, title: r.title, state: r.state === "hunt" ? "bubble" : r.state, note: r.need, letters: r.letters, lettersHold: r.lettersHold });
    });
    if (PP.rows.some(r => r.lettersHold)) lines.push("(letter) = if today's numbers hold; a plain letter is clinched/eliminated over finished games");
    if (PP.today) { lines.push(""); lines.push(`If the playoffs started today: ${PP.today.byes.map(b => `(${b.seed}) ${b.team} bye`).concat(PP.today.games.map(g => `(${g.as}) ${g.away} at (${g.hs}) ${g.home}`)).join(" · ")}`); V.today = PP.today; }
    if (PP.games.length) {
      lines.push(""); lines.push(`This week (W${cw})${PP.games.some(g => g.projHome != null) ? ", win odds from the lineup projections" : ""}:`);
      PP.games.forEach(g => {
        const s = g.stakes.map(x => `${x.team} in ${P(x.ifWin)} W / ${P(x.ifLoss)} L`);
        lines.push(`• ${star(g.home)}${g.home} ${P(g.pHome)} – ${star(g.away)}${g.away} ${P(1 - g.pHome)}${g.projHome != null ? ` (proj ${g.projHome.toFixed(0)}–${g.projAway.toFixed(0)})` : ""}${s.length ? ". Stakes: " + s.join(" · ") : ". No playoff odds move."}`);
        V.games.push({ a: g.home, b: g.away, pA: g.pHome, projA: g.projHome, projB: g.projAway, stakes: s });
      });
      if (PP.sitting.length) { lines.push(`• sitting out: ${PP.sitting.join(", ")}`); V.sitting = PP.sitting; }
    }
    if (PP.scenarios.length) {
      lines.push(""); lines.push("Clinching scenarios this week:");
      PP.scenarios.forEach(sc => sc.items.forEach(it => { lines.push(`• ${star(sc.team)}${sc.team} ${it.bad ? "is eliminated with" : "clinches " + it.goal + " with"}: ${it.opts.join(" OR ")}`); }));
      V.scenarios = PP.scenarios;
    }
    MINE.filter(t => PP.rows.some(r => r.team === t)).forEach(t => {
      const r = PP.rows.find(x => x.team === t), roots = PP.rootFor(t);
      lines.push("");
      if (r.state === "clinched") { lines.push(`★ ${t}: clinched${r.letters === "*" ? " the #1 seed" : r.letters === "z" ? " a first-round bye" : ""} · bye ${P(r.bye)} · title ${P(r.title)}`); V.mine.push({ team: t, poff: r.poff, title: r.title, need: "Clinched" + (r.letters === "*" ? " the #1 seed" : r.letters === "z" ? " a first-round bye" : "") + " · bye " + P(r.bye), roots: [] }); return; }
      if (r.state === "out") { lines.push(`★ ${t}: eliminated from the playoffs.`); V.mine.push({ team: t, poff: 0, title: 0, need: "Eliminated", roots: [] }); return; }
      const need = r.need || "";
      lines.push(`★ ${t}: in ${P(r.poff)}${r.winOut != null ? ` · win out → in ${P(r.winOut)}` : ""}${need ? " · " + need : ""}`);
      const rs = roots.map(x => `${x.who} over ${x.over} (+${Math.round(x.d * 100)} pp)`);
      if (rs.length) lines.push(`  root for: ${rs.join(" · ")}`); else if (PP.games.length) lines.push("  no other game this week moves its odds by a point");
      V.mine.push({ team: t, poff: r.poff, title: r.title, winOut: r.winOut, need, roots: rs });
    });
  } else {
    const B = PP.bracket;
    if (B.champion) {
      const stf = path.join(dir, "logs", "playoff_report_state.json"); let st = {}; try { st = JSON.parse(fs.readFileSync(stf, "utf8")); } catch (e) {}
      if (st.championAnnounced === `${settings.season}:${B.champion.team}` && !FAKE) { console.log("NO_REPLY"); return; }
      if (!FAKE) { try { fs.mkdirSync(path.dirname(stf), { recursive: true }); fs.writeFileSync(stf, JSON.stringify({ championAnnounced: `${settings.season}:${B.champion.team}` })); } catch (e) {} }
      console.log(`🏆 ${star(B.champion.team)}${B.champion.team} wins the ${settings.name || "league"} title (${B.champion.seed} seed).`); return;
    }
    V.mode = "playoff"; V.title = `${B.roundName} · Week ${B.week}`; V.sub = `${B.title.length} teams left · title odds from 20k simulated brackets`;
    V.bracket = { games: B.games.map(g => ({ a: g.home, b: g.away, sa: g.hs, sb: g.as, pA: g.pHome, projA: g.projHome, projB: g.projAway })), resting: B.resting, title: B.title, out: B.out };
    lines.push(`🏆 Playoffs · ${B.roundName} (W${B.week}) · ${B.title.length} teams left`);
    lines.push(`Title odds from the dashboard's simulator${B.games.some(g => g.projHome != null) ? ", this round from the lineup projections" : ""}.`);
    lines.push("");
    B.games.forEach(g => lines.push(`• (${g.hs}) ${star(g.home)}${g.home} ${P(g.pHome)} vs (${g.as}) ${star(g.away)}${g.away} ${P(1 - g.pHome)}${g.projHome != null ? ` (proj ${g.projHome.toFixed(0)}–${g.projAway.toFixed(0)})` : ""}`));
    if (B.resting.length) lines.push(`• bye this round: ${B.resting.map(r => `(${r.seed}) ${r.team}`).join(", ")}`);
    lines.push("");
    lines.push("Title odds: " + B.title.map(t => `${star(t.team)}${t.team} ${P(t.p)}`).join(" · "));
    if (B.out.length) lines.push("Out: " + B.out.map(o => `${star(o.team)}${o.team}${o.lostR ? ` (lost R${o.lostR})` : ""}`).join(", "));
  }
  console.log(lines.join("\n"));
  if (WANT_JSON) console.log("\n" + JSON.stringify(PP, (k, v) => typeof v === "function" ? undefined : v, 1));
  if (HTML) { V.stamp = new Date().toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " CT"; V.league = settings.name || "league"; V.mine_names = MINE; fs.writeFileSync(HTML, renderHtml(V)); }
})().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
