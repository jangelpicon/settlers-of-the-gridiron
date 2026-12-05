#!/usr/bin/env node
// Playoff picture for #fantasy-football — Jose 2026-12-04: "start doing playoff projections, just like in NFL shows, with
// who's in / bubble, all of that. during season only. and then do a playoff one for when that section starts. do one for
// day before game days as well."
//
// Runs the real dashboard simulator headlessly (season.html's leagueSim: talent + this season's scores → one normal
// scoring model per team), then layers on what the TV graphics need:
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
      h += 92; parts.push(`<div class="row${r.mine ? " mine" : ""}"><div class="seed">${r.seed}</div><div class="who"><div class="name">${starName(r.team, r.mine)}</div><div class="meta">${esc(r.rec)} · ${Math.round(r.pf).toLocaleString("en-US")} pts${r.note ? " · " + esc(r.note) : ""}</div></div>
        <div class="bar"><div class="fill" style="width:${Math.max(2, Math.round(r.poff * 100))}%"></div><div class="pct">${P(r.poff)}</div></div>
        <div class="title">${r.state === "out" ? "–" : P(r.title)}<small>title</small></div>
        <div class="chip" style="--c:${col}"><span>${ic}</span>${lab}</div></div>`);
      if (k === 5 && V.rows.length > 6) { h += 34; parts.push(`<div class="cut"><span>CUT LINE · ${P0} make it</span></div>`); }
    });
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
  .foot{height:60px;display:flex;align-items:flex-end;font-size:19px;color:var(--t3)}
  </style></head><body>${parts.join("\n")}</body></html>`;
}

(async () => {
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "http://localhost/", beforeParse(w) { w.__seasonNoAutoLoad = true; } });
  await new Promise(r => setTimeout(r, 50));
  const w = dom.window, T = w.__seasonTest;
  T.setSettings(settings);
  const reg = settings.regularSeasonWeeks, P0 = settings.playoffTeamCount, rounds = settings.playoffRounds != null ? settings.playoffRounds : Math.ceil(Math.log2(P0));
  const roundLens = settings.playoffRoundLengths || [], reseed = !!settings.playoffReseed;
  const poWeeks = (settings.playoffScoringPeriods || []).map(a => Array.isArray(a) ? a[0] : a);   // NFL week that opens each round
  const lastWeek = poWeeks.length ? Math.max(...[].concat(...(settings.playoffScoringPeriods || []))) : reg + rounds;

  let hist = history;
  if (FAKE) {   // dev fixture: finish the regular season with each team's observed mean — playoff mode gets real-looking input
    const fw = parseInt(FAKE, 10); const AS0 = {}; hist = JSON.parse(JSON.stringify(history));
    hist.schedule.forEach(r => { if (r.winner !== "UNDECIDED" && r.home && r.away) { (AS0[r.home] = AS0[r.home] || []).push(r.hp); (AS0[r.away] = AS0[r.away] || []).push(r.ap); } });
    const mean = t => (AS0[t] || [100]).reduce((s, x) => s + x, 0) / ((AS0[t] || [1]).length);
    const u = rng(7);
    hist.schedule.forEach(r => { if (r.w < fw && r.winner === "UNDECIDED") { if (r.home && r.away) { r.hp = +(mean(r.home) + (u() - .5) * 30).toFixed(1); r.ap = +(mean(r.away) + (u() - .5) * 30).toFixed(1); r.winner = r.hp > r.ap ? "HOME" : "AWAY"; } else { r.hp = +mean(r.home).toFixed(1); r.winner = "HOME"; } } });
    // and the playoff rounds already behind the fake week, so the bracket walk has rows to read (ESPN adds these rows live)
    const W = {}, Gp = {}, PF = {}; hist.schedule.forEach(r => { if (r.w <= reg && r.home && r.away && r.winner !== "UNDECIDED") { [r.home, r.away].forEach(t => { W[t] = W[t] || 0; Gp[t] = (Gp[t] || 0) + 1; PF[t] = (PF[t] || 0); }); PF[r.home] += r.hp; PF[r.away] += r.ap; W[r.winner === "HOME" ? r.home : r.away]++; } });
    const ord = Object.keys(W).sort((a, b) => (W[b] / Gp[b] - W[a] / Gp[a]) || (PF[b] - PF[a])), sd = ord.slice(0, P0), bo = T.simBracketOrder(rounds);
    let br = bo.map(x => x <= P0 ? sd[x - 1] : null);
    for (let r = 0; r < rounds; r++) { const wk = poWeeks[r] != null ? poWeeks[r] : reg + 1 + r; if (wk >= fw) break; const nx = []; for (let k = 0; k < br.length; k += 2) { const a = br[k], b = br[k + 1]; if (a == null || b == null) { nx.push(a != null ? a : b); continue; } const hp = +(mean(a) + (u() - .5) * 30).toFixed(1), ap = +(mean(b) + (u() - .5) * 30).toFixed(1); hist.schedule.push({ w: wk, home: a, away: b, hp, ap, winner: hp > ap ? "HOME" : "AWAY" }); nx.push(hp > ap ? a : b); } br = nx; }
    hist.currentWeek = fw;
  }
  T.inject(season, rosters, exclusions, trades, proj, pool, matchups, hist);
  const cw = hist.currentWeek;
  if (cw == null || cw > lastWeek) { console.log("NO_REPLY"); return; }   // season over → silent cron
  const L = T.leagueSim();
  if (!L) { console.error("no simulator (settings/schedule missing)"); console.log("NO_REPLY"); process.exitCode = 2; return; }
  const teams = L.spec.teams, TN = teams.length, ix = {}; teams.forEach((t, i) => { ix[t] = i; });
  const mu = L.spec.mu, muSd = L.spec.muSd, sigma = L.spec.sigma;
  const byes = (1 << rounds) - P0;   // seeds that skip round 1 in a non-reseeded bracket (6 teams, 3 rounds → 2)

  // This week's lineup projections (lock-aware, same as the Matchup tab) — sharper than the season model for the games on deck
  const cwp = T.currentWeekProj && T.currentWeekProj();
  const projFor = t => cwp && cwp.week === cw && typeof cwp.scores[t] === "number" ? cwp.scores[t] : null;
  const gameMean = (t, wk) => wk === cw && projFor(t) != null ? projFor(t) : null;   // null → use the sampled team rate

  // ======================= Monte Carlo over what is left (regular season + bracket) =======================
  // Mirrors season.html's simRun (theta ~ N(mu, muSd) per run, each game N(theta, sigma), seed order wins% then PF), with
  // two additions: this week's games use the lineup projections as their mean, and every game's result is tracked so
  // the playoff odds conditional on each result ("in with a win / with a loss", rooting guide) come from the same runs.
  function mc(spec, nrm, track) {
    const G = spec.games.length, poff = new Float64Array(TN), champ = new Float64Array(TN), seedC = teams.map(() => new Float64Array(TN + 1)), byeC = new Float64Array(TN);
    const cond = track ? spec.games.map(() => ({ hw: 0, aw: 0, poffH: new Float64Array(TN), poffA: new Float64Array(TN) })) : null;
    const winOut = new Float64Array(TN), winOutN = new Float64Array(TN);
    const theta = new Float64Array(TN), wins = new Float64Array(TN), gp = new Float64Array(TN), pf = new Float64Array(TN), gw = new Int8Array(TN), res = new Int8Array(G);
    for (let s = 0; s < N; s++) {
      for (let i = 0; i < TN; i++) { theta[i] = mu[i] + muSd[i] * nrm(); wins[i] = spec.w0[i]; gp[i] = spec.g0[i]; pf[i] = spec.pf0[i]; gw[i] = 1; }
      for (let g = 0; g < G; g++) {
        const [a, b, wk] = spec.games[g];
        const ma = gameMean(teams[a], wk), mb = gameMean(teams[b], wk);
        const sa = (ma != null ? ma : theta[a]) + sigma[a] * nrm(), sb = (mb != null ? mb : theta[b]) + sigma[b] * nrm();
        pf[a] += sa; pf[b] += sb; gp[a]++; gp[b]++;
        if (sa > sb) { wins[a]++; gw[b] = 0; res[g] = 1; } else { wins[b]++; gw[a] = 0; res[g] = 0; }
      }
      const order = T.simSeedOrder(TN, Array.from(wins), Array.from(gp), Array.from(pf));
      const seeds = order.slice(0, Math.min(P0, TN));
      for (let k = 0; k < TN; k++) seedC[order[k]][k + 1]++;
      seeds.forEach((t, k) => { poff[t]++; if (k < byes) byeC[t]++; });
      const c = spec.fixedSeeds ? spec.playoff(theta, nrm) : T.simPlayoffs(seeds, rounds, reseed, (t, r) => { const Lr = roundLens[r] || 1; return Lr * theta[t] + Math.sqrt(Lr) * sigma[t] * nrm(); });
      if (c >= 0) champ[c]++;
      if (cond) for (let g = 0; g < G; g++) { const c2 = cond[g]; if (res[g]) { c2.hw++; seeds.forEach(t => { c2.poffH[t]++; }); } else { c2.aw++; seeds.forEach(t => { c2.poffA[t]++; }); } }
      for (let i = 0; i < TN; i++) if (gw[i]) { winOutN[i]++; if (seeds.includes(i)) winOut[i]++; }
    }
    return { poff: Array.from(poff, v => v / N), champ: Array.from(champ, v => v / N), bye: Array.from(byeC, v => v / N), seed: seedC.map(a => Array.from(a, v => v / N)),
      winOut: Array.from(winOut, (v, i) => winOutN[i] ? v / winOutN[i] : null),
      cond: cond && cond.map(c => ({ pHome: c.hw / N, poffIfHome: Array.from(c.poffH, v => c.hw ? v / c.hw : null), poffIfAway: Array.from(c.poffA, v => c.aw ? v / c.aw : null) })) };
  }

  // ======================= exact clinch / elimination over the remaining regular-season games =======================
  function exact(spec) {
    const G = spec.games.length; if (G > 18) return null;   // 2^18 = 262k outcomes is the ceiling for a cron tick
    const safeAll = teams.map(() => true), deadAll = teams.map(() => true), clinchK = teams.map(() => new Map()), aliveK = teams.map(() => new Set());
    const wins = new Float64Array(TN), own = new Int8Array(TN);
    for (let m = 0; m < (1 << G); m++) {
      for (let i = 0; i < TN; i++) { wins[i] = spec.w0[i]; own[i] = 0; }
      for (let g = 0; g < G; g++) { const [a, b] = spec.games[g]; if (m >> g & 1) { wins[a]++; own[a]++; } else { wins[b]++; own[b]++; } }
      for (let i = 0; i < TN; i++) {
        let above = 0, tied = 0; for (let j = 0; j < TN; j++) { if (j === i) continue; if (wins[j] > wins[i]) above++; else if (wins[j] === wins[i]) tied++; }
        const safe = above + tied < P0, dead = above >= P0;   // safe: in even losing every tiebreak · dead: out even winning every tiebreak
        if (!safe) safeAll[i] = false; if (!dead) deadAll[i] = false;
        const k = own[i]; const cm = clinchK[i]; cm.set(k, (cm.has(k) ? cm.get(k) : true) && safe);
        if (!dead) aliveK[i].add(k);
      }
    }
    return teams.map((t, i) => {
      const left = spec.games.filter(g => g[0] === i || g[1] === i).length;
      let cw = null; for (let k = 0; k <= left; k++) { if ([...clinchK[i].entries()].filter(([kk]) => kk >= k).every(([, v]) => v)) { cw = k; break; } }   // k more wins = in, whatever else happens
      const alive = [...aliveK[i]]; const need = alive.length ? Math.min(...alive) : null;   // fewest wins that leave a live path
      return { clinched: safeAll[i], eliminated: deadAll[i], left, clinchWins: cw, needWins: need };
    });
  }

  const out = { week: cw, regularSeasonWeeks: reg, playoffTeams: P0, teams: {} };
  const lines = [];
  const seasonMode = cw <= reg;

  if (seasonMode) {
    const spec = L.spec;
    const sim = mc(spec, normals(20261205), true), ex = exact(spec);
    const order = T.simSeedOrder(TN, spec.w0, spec.g0, spec.pf0);
    const weeksLeft = reg - cw + 1;
    V.mode = "season"; V.title = `Week ${cw} of ${reg}`; V.sub = `${P0} of ${TN} make it · top ${byes} get a first-round bye · seeds by record, then total points`;
    lines.push(`🏈 Playoff picture · Week ${cw} of ${reg} · ${P0} of ${TN} make it · top ${byes} get a first-round bye`);
    lines.push(`Seeds: record, then total points. ${weeksLeft} week${weeksLeft === 1 ? "" : "s"} left incl. this one. Odds: dashboard simulator, ${(N / 1000).toFixed(0)}k runs.`);
    lines.push("");
    const status = (i, k) => { const e = ex && ex[i]; if (e && e.clinched) return "✅ clinched"; if (e && e.eliminated) return "❌ eliminated"; const inNow = k < P0; let s = inNow ? "🟢 in today" : "🟡 bubble"; if (e) { if (e.clinchWins != null) s += e.clinchWins === 0 ? "" : ` · clinches with ${e.clinchWins} more win${e.clinchWins === 1 ? "" : "s"}`; else if (e.needWins != null && e.left) s += ` · needs ${e.needWins} of ${e.left} + help`; } return s; };
    order.forEach((i, k) => {
      const t = teams[i], e = ex && ex[i], left = spec.games.filter(g => g[0] === i || g[1] === i).length;
      const bits = [rec(spec.w0[i], spec.g0[i]), `${pts(spec.pf0[i])} pts`, `in ${pct(sim.poff[i])}`];
      if (!(e && e.eliminated)) { if (byes && sim.bye[i] >= 0.005) bits.push(`bye ${pct(sim.bye[i])}`); bits.push(`title ${pct(sim.champ[i])}`); }
      lines.push(`${k + 1}. ${star(t)}${t} · ${bits.join(" · ")} · ${status(i, k)}`);
      V.rows.push({ seed: k + 1, team: t, mine: MINE.includes(t), rec: rec(spec.w0[i], spec.g0[i]), pf: spec.pf0[i], poff: sim.poff[i], bye: sim.bye[i], title: sim.champ[i],
        state: e && e.clinched ? "clinched" : e && e.eliminated ? "out" : k < P0 ? "in" : "bubble", note: status(i, k).replace(/^[^·]*·\s*/, "").replace(/^(✅ clinched|❌ eliminated|🟢 in today|🟡 bubble)$/, "") });
      out.teams[t] = { seedNow: k + 1, wins: spec.w0[i], games: spec.g0[i], pf: spec.pf0[i], left, playoff: sim.poff[i], bye: sim.bye[i], title: sim.champ[i], seedOdds: sim.seed[i].slice(1), winOut: sim.winOut[i], ...(e || {}) };
    });
    // this week's games with the playoff odds riding on them
    const thisWeek = spec.games.map((g, gi) => ({ g, gi })).filter(x => x.g[2] === cw);
    if (thisWeek.length) {
      lines.push(""); lines.push(`This week (W${cw})${cwp && cwp.week === cw ? ", win odds from the lineup projections" : ""}:`);
      thisWeek.forEach(({ g, gi }) => {
        const [a, b] = g, c = sim.cond[gi];
        const ma = projFor(teams[a]), mb = projFor(teams[b]);
        const pA = ma != null && mb != null ? phi((ma - mb) / Math.sqrt(sigma[a] ** 2 + sigma[b] ** 2)) : c.pHome;
        const stake = (i, isHome) => { const e = ex && ex[i]; if (e && (e.clinched || e.eliminated)) return null; const w1 = isHome ? c.poffIfHome[i] : c.poffIfAway[i], l1 = isHome ? c.poffIfAway[i] : c.poffIfHome[i]; if (w1 == null || l1 == null || Math.abs(w1 - l1) < 0.01) return null; return `${teams[i]} in ${pct(w1)} W / ${pct(l1)} L`; };
        const s = [stake(a, true), stake(b, false)].filter(Boolean);
        lines.push(`• ${star(teams[a])}${teams[a]} ${pct(pA)} – ${star(teams[b])}${teams[b]} ${pct(1 - pA)}${ma != null && mb != null ? ` (proj ${ma.toFixed(0)}–${mb.toFixed(0)})` : ""}${s.length ? ". Stakes: " + s.join(" · ") : ". No playoff odds move."}`);
        V.games.push({ a: teams[a], b: teams[b], pA, projA: ma, projB: mb, stakes: s });
      });
      const sitting = teams.filter((t, i) => !thisWeek.some(x => x.g[0] === i || x.g[1] === i));
      if (sitting.length) lines.push(`• sitting out: ${sitting.join(", ")}`);
      V.sitting = sitting;
    }
    // Jose's teams: what they need + who to root for
    MINE.filter(t => ix[t] != null).forEach(t => {
      const i = ix[t], e = ex && ex[i], left = spec.games.filter(g => g[0] === i || g[1] === i).length;
      lines.push(""); 
      if (e && e.clinched) { lines.push(`★ ${t}: clinched. Seed odds: ${sim.seed[i].slice(1, P0 + 1).map((p, k) => p >= 0.005 ? `#${k + 1} ${pct(p)}` : null).filter(Boolean).join(", ")}. Bye ${pct(sim.bye[i])}.`); V.mine.push({ team: t, poff: 1, title: sim.champ[i], need: "Clinched · bye " + pct(sim.bye[i]), roots: [] }); return; }
      if (e && e.eliminated) { lines.push(`★ ${t}: eliminated from the playoffs.`); V.mine.push({ team: t, poff: 0, title: 0, need: "Eliminated", roots: [] }); return; }
      const need = e ? (e.clinchWins != null ? `clinches with ${e.clinchWins} more win${e.clinchWins === 1 ? "" : "s"} (${left} left)` : `cannot clinch alone — needs ${e.needWins} of ${left} and help`) : "";
      lines.push(`★ ${t}: in ${pct(sim.poff[i])} · win out → in ${pct(sim.winOut[i])} · ${need}`);
      const roots = thisWeek.filter(x => x.g[0] !== i && x.g[1] !== i).map(({ g, gi }) => { const c = sim.cond[gi]; const d = c.poffIfHome[i] - c.poffIfAway[i]; return { d, who: d >= 0 ? teams[g[0]] : teams[g[1]], over: d >= 0 ? teams[g[1]] : teams[g[0]] }; }).filter(r => Math.abs(r.d) >= 0.01).sort((p, q) => Math.abs(q.d) - Math.abs(p.d));
      if (roots.length) lines.push(`  root for: ${roots.map(r => `${r.who} over ${r.over} (+${Math.round(Math.abs(r.d) * 100)} pp)`).join(" · ")}`);
      else if (thisWeek.length) lines.push("  no other game this week moves its odds by a point");
      V.mine.push({ team: t, poff: sim.poff[i], title: sim.champ[i], winOut: sim.winOut[i], need, roots: roots.map(r => `${r.who} over ${r.over} (+${Math.round(Math.abs(r.d) * 100)} pp)`) });
    });
  } else {
    // ======================= playoff mode: bracket from the final standings + ESPN's playoff results =======================
    const spec = L.spec;   // all regular-season games are done → w0/g0/pf0 are final
    const order = T.simSeedOrder(TN, spec.w0, spec.g0, spec.pf0), seeds = order.slice(0, P0);
    const seedOf = {}; seeds.forEach((i, k) => { seedOf[i] = k + 1; });
    const done = r => r.winner === "HOME" || r.winner === "AWAY" || r.winner === "TIE";
    const po = hist.schedule.filter(r => r.w > reg && r.home && r.away && seedOf[ix[r.home]] && seedOf[ix[r.away]]);
    // walk the bracket round by round, taking real results where ESPN has them
    let cur = T.simBracketOrder(rounds).map(s => s <= P0 ? seeds[s - 1] : null), roundNow = null, games = [];
    const outAt = {};   // team index → round it lost in
    for (let r = 0; r < rounds; r++) {
      const wk = poWeeks[r] != null ? poWeeks[r] : reg + 1 + r, nx = [], pend = [];
      for (let k = 0; k < cur.length; k += 2) {
        const a = cur[k], b = cur[k + 1];
        if (a == null && b == null) { nx.push(null); continue; }
        if (a == null || b == null) { nx.push(a != null ? a : b); continue; }
        const row = po.find(x => x.w === wk && ((ix[x.home] === a && ix[x.away] === b) || (ix[x.home] === b && ix[x.away] === a)));
        if (row && done(row)) { const hw = row.winner === "HOME" || (row.winner === "TIE" ? seedOf[ix[row.home]] < seedOf[ix[row.away]] : row.hp > row.ap); const win = hw ? ix[row.home] : ix[row.away]; outAt[hw ? ix[row.away] : ix[row.home]] = r; nx.push(win); }
        else { nx.push({ pending: [a, b], r }); pend.push([a, b]); }
      }
      if (pend.length && roundNow == null) { roundNow = r; games = pend.map(([a, b]) => [a, b, wk]); }
      if (nx.some(x => x && x.pending)) { cur = nx; break; }
      cur = nx;
    }
    const champion = roundNow == null && cur.length === 1 && typeof cur[0] === "number" ? cur[0] : null;
    if (champion != null) {
      const stf = path.join(dir, "logs", "playoff_report_state.json"); let st = {}; try { st = JSON.parse(fs.readFileSync(stf, "utf8")); } catch (e) {}
      if (st.championAnnounced === `${settings.season}:${teams[champion]}` && !FAKE) { console.log("NO_REPLY"); return; }   // said it once; the cron stays quiet after
      lines.push(`🏆 ${star(teams[champion])}${teams[champion]} wins the ${settings.name || "league"} title (${seedOf[champion]} seed).`);
      if (!FAKE) { try { fs.mkdirSync(path.dirname(stf), { recursive: true }); fs.writeFileSync(stf, JSON.stringify({ championAnnounced: `${settings.season}:${teams[champion]}` })); } catch (e) {} }
      console.log(lines.join("\n")); return;
    }
    const alive = teams.map((t, i) => seedOf[i] && outAt[i] == null).map((v, i) => v ? i : -1).filter(i => i >= 0);
    // title odds: simulate the rest of the bracket from where it stands
    const bracketSim = (theta, nrm) => {
      const score = (t, r) => { const Lr = roundLens[r] || 1; const m = gameMean(teams[t], poWeeks[r] != null ? poWeeks[r] : reg + 1 + r); return Lr * (m != null ? m : theta[t]) + Math.sqrt(Lr) * sigma[t] * nrm(); };
      const resolve = x => x == null || typeof x === "number" ? x : (() => { const [p, q] = x.pending, r = Math.min(x.r, rounds - 1); const sp = score(p, r), sq = score(q, r); return sp > sq || (sp === sq && seedOf[p] < seedOf[q]) ? p : q; })();
      let c = cur.map(x => x && x.pending ? { pending: x.pending, r: x.r } : x), r = roundNow;
      for (;;) {
        c = c.map(resolve);                                  // play every game of this round
        if (c.length === 1) return c[0] == null ? -1 : c[0];
        const nx = []; for (let k = 0; k < c.length; k += 2) { const A = c[k], B = c[k + 1]; nx.push(A == null && B == null ? null : A == null || B == null ? (A != null ? A : B) : { pending: [A, B], r: r + 1 }); }
        c = nx; r++;
      }
    };
    const specPO = { ...spec, games: [], fixedSeeds: true, playoff: bracketSim };
    const sim = mc(specPO, normals(20261205), false);
    const wk = poWeeks[roundNow] != null ? poWeeks[roundNow] : reg + 1 + roundNow;
    const rname = roundNow === rounds - 1 ? "Championship" : roundNow === rounds - 2 ? "Semifinals" : `Round ${roundNow + 1}`;
    V.mode = "playoff"; V.title = `${rname} · Week ${wk}`; V.sub = `${alive.length} teams left · title odds from ${(N / 1000).toFixed(0)}k simulated brackets`;
    V.bracket = { games: games.map(([a, b]) => { const ma = projFor(teams[a]), mb = projFor(teams[b]); const pA = ma != null && mb != null ? phi((ma - mb) / Math.sqrt(sigma[a] ** 2 + sigma[b] ** 2)) : phi((mu[a] - mu[b]) / Math.sqrt(sigma[a] ** 2 + sigma[b] ** 2 + muSd[a] ** 2 + muSd[b] ** 2)); return { a: teams[a], b: teams[b], sa: seedOf[a], sb: seedOf[b], pA, projA: ma, projB: mb }; }),
      resting: alive.filter(i => !games.some(g => g[0] === i || g[1] === i)).map(i => ({ team: teams[i], seed: seedOf[i] })),
      title: alive.slice().sort((p, q) => sim.champ[q] - sim.champ[p]).map(i => ({ team: teams[i], seed: seedOf[i], p: sim.champ[i] })),
      out: teams.map((t, i) => i).filter(i => !alive.includes(i)).map(i => ({ team: teams[i], seed: seedOf[i] || null, lostR: outAt[i] != null ? outAt[i] + 1 : null })) };
    lines.push(`🏆 Playoffs · ${rname} (W${wk}) · ${alive.length} teams left`);
    lines.push(`Title odds: the dashboard's season simulator, ${N.toLocaleString("en-US")} runs${cwp && cwp.week === cw ? ", this round from the lineup projections" : ""}.`);
    lines.push("");
    games.forEach(([a, b, w]) => {
      const ma = projFor(teams[a]), mb = projFor(teams[b]);
      const pA = ma != null && mb != null ? phi((ma - mb) / Math.sqrt(sigma[a] ** 2 + sigma[b] ** 2)) : phi((mu[a] - mu[b]) / Math.sqrt(sigma[a] ** 2 + sigma[b] ** 2 + muSd[a] ** 2 + muSd[b] ** 2));
      lines.push(`• (${seedOf[a]}) ${star(teams[a])}${teams[a]} ${pct(pA)} vs (${seedOf[b]}) ${star(teams[b])}${teams[b]} ${pct(1 - pA)}${ma != null && mb != null ? ` (proj ${ma.toFixed(0)}–${mb.toFixed(0)})` : ""}`);
    });
    const resting = alive.filter(i => !games.some(g => g[0] === i || g[1] === i));
    if (resting.length) lines.push(`• bye this round: ${resting.map(i => `(${seedOf[i]}) ${teams[i]}`).join(", ")}`);
    lines.push("");
    lines.push("Title odds: " + alive.slice().sort((p, q) => sim.champ[q] - sim.champ[p]).map(i => `${star(teams[i])}${teams[i]} ${pct(sim.champ[i])}`).join(" · "));
    const gone = teams.map((t, i) => i).filter(i => !alive.includes(i));
    if (gone.length) lines.push("Out: " + gone.map(i => `${star(teams[i])}${teams[i]}${seedOf[i] ? ` (lost R${outAt[i] + 1})` : ""}`).join(", "));
    teams.forEach((t, i) => { out.teams[t] = { seed: seedOf[i] || null, alive: alive.includes(i), title: sim.champ[i] }; });
  }
  console.log(lines.join("\n"));
  if (WANT_JSON) console.log("\n" + JSON.stringify(out, null, 1));
  if (HTML) { V.stamp = new Date().toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " CT"; V.league = settings.name || "league"; V.mine_names = MINE; fs.writeFileSync(HTML, renderHtml(V)); }
})().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
