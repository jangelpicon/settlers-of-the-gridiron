#!/usr/bin/env node
// Re-read ESPN's pending claims for both teams and compare with a submitted claims report (logs/claims_<date>.json).
// Prints a plain-text summary (for Discord) and writes a fresh report of the same shape for render_claims_card.py.
// Usage: node tools/verify_claims.js logs/claims_2026-12-15.json [out.json]
const fs = require("fs"), path = require("path"), zlib = require("zlib"), { execFileSync } = require("child_process");
const dir = path.join(__dirname, ".."); const repF = process.argv[2]; const outF = process.argv[3] || path.join(dir, "logs", "claims_check_" + new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16) + ".json");
if (!repF) { console.error("usage: verify_claims.js <claims report.json> [out.json]"); process.exit(2); }
const rep = JSON.parse(fs.readFileSync(repF, "utf8"));
const KONA = { "X-Fantasy-Source": "kona", "X-Fantasy-Platform": "kona-PROD-1dc40132dc2070ef47881dc95b633e62cebc9913", "Accept": "application/json" };
const PROFILE = { "ur done": null, "SACK OF WHEAT": "sack" };
function cookiesFor(profile) { const out = execFileSync("openclaw", ["browser", "cookies", "--json"].concat(profile ? ["--browser-profile", profile] : []), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60000, maxBuffer: 64 * 1024 * 1024 }); const j = JSON.parse(out.slice(out.indexOf("{"))); const c = {}; (j.cookies || []).forEach(x => { if ((x.name === "espn_s2" || x.name === "SWID") && /espn/.test(x.domain)) c[x.name] = x.value; }); if (!c.espn_s2 || !c.SWID) throw new Error("no ESPN login in profile " + (profile || "default")); return `espn_s2=${c.espn_s2}; SWID=${c.SWID}`; }
async function pending(cookie, teamId) { const r = await fetch("https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/2026/segments/0/leagues/882823976?view=mPendingTransactions", { headers: { ...KONA, Cookie: cookie } }); let b = Buffer.from(await r.arrayBuffer()); for (let i = 0; i < 3 && b[0] === 0x1f && b[1] === 0x8b; i++) b = zlib.gunzipSync(b); const d = JSON.parse(b.toString("utf8")); return (d.pendingTransactions || []).filter(t => t.teamId === teamId); }
(async () => {
  const out = { at: new Date().toISOString(), verifiedAgainst: repF, teams: [] }; const lines = []; let allGood = true;
  for (const t of rep.teams) {
    const cookie = cookiesFor(PROFILE[t.name] || null); const now = await pending(cookie, t.teamId);
    const nameOf = {}; t.afterNamed.forEach(c => { nameOf[c.id] = c; }); t.rows.forEach(r => { if (r.post && r.post.id) nameOf[r.post.id] = nameOf[r.post.id] || { id: r.post.id, add: r.add, drop: r.drop }; });
    const expected = t.rows.filter(r => r.post && r.post.status === 200).map(r => r.post.id);
    const nowIds = new Set(now.map(x => x.id));
    const missing = expected.filter(id => !nowIds.has(id)), extra = now.filter(x => !expected.includes(x.id)), notPending = now.filter(x => expected.includes(x.id) && x.status !== "PENDING");
    const good = !missing.length && !extra.length && !notPending.length; allGood = allGood && good;
    const afterNamed = now.map(x => ({ id: x.id, status: x.status, processDate: x.processDate, add: (nameOf[x.id] || {}).add || x.items.filter(i => i.type === "ADD").map(i => i.playerId).join("+"), drop: (nameOf[x.id] || {}).drop || x.items.filter(i => i.type === "DROP").map(i => i.playerId).join("+") }));
    const note = good ? `all ${expected.length} claims still pending, unchanged` : [missing.length ? `${missing.length} gone: ${missing.map(id => (nameOf[id] || {}).add || id).join(", ")}` : "", notPending.length ? `${notPending.length} not pending: ${notPending.map(x => (nameOf[x.id] || {}).add + " " + x.status).join(", ")}` : "", extra.length ? `${extra.length} unexpected claim(s) on the list` : ""].filter(Boolean).join(" · ");
    lines.push(`${good ? "✅" : "⚠️"} ${t.name}: ${note}`);
    out.teams.push({ name: t.name, teamId: t.teamId, rows: t.rows, afterNamed, checkNote: good ? "" : note, good });
  }
  fs.writeFileSync(outF, JSON.stringify(out, null, 1));
  console.log(lines.join("\n")); console.log("REPORT " + outF); console.log(allGood ? "ALL_GOOD" : "ATTENTION");
})().catch(e => { console.error("crash", e); process.exit(1); });
