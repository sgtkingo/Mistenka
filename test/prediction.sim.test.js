"use strict";
// Simulace citlivosti predikce na zarybnění (jen Node, přímo nad knihovnou – rychlé, bez API).
// Syntetický revír: úlovky na místenku λ = 0,5 + 2,5 × puls zarybnění (den nasazení a den po něm naplno,
// pak exponenciální pokles s poločasem 3 dny). Ověří se, že plánované zarybnění zítra zvedne předpověď
// úlovků i šance hned v den nasazení a že další dny klesá; multimodel po zarybnění neváží laťky.
//
//   node test/prediction.sim.test.js
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.MISTENKA_CONFIG = path.join(__dirname, "fixtures", "organization.test.json");
const src = path.join(__dirname, "..", "src", "node", "lib");
const { loadConfig } = require(path.join(src, "config"));
const { openDatabase } = require(path.join(src, "db"));
const time = require(path.join(src, "time"));
const { createReports } = require(path.join(src, "reports"));
const { createPrediction } = require(path.join(src, "prediction"));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mistenka-sim-"));
const db = openDatabase(dir);
after(() => { try { db.close(); } catch { /* už zavřená */ } fs.rmSync(dir, { recursive: true, force: true }); time.setClock(null); });

const config = loadConfig();
const revirId = config.reviry[0].id;
const STOCKINGS = ["2026-03-10", "2026-03-31", "2026-04-21", "2026-05-12", "2026-06-02", "2026-06-23", "2026-07-14", "2026-08-04", "2026-08-25"];
const LAST_DAY = "2026-09-20"; // poslední den s výsledky; predikce 21. 9., plánované zarybnění 22. 9.
const pulse = (age) => (age < 0 ? 0 : age < 2 ? 1 : 0.5 ** ((age - 1) / 3));
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

function seed() {
  let r = 11;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647);
  const poisson = (lambda) => { const l = Math.exp(-lambda); let k = 0; let p = 1; do { k += 1; p *= rnd(); } while (p > l); return k - 1; };
  const now = "2026-02-01T08:00:00.000Z";
  db.prepare("INSERT INTO seasons (revir_id, name, opens_on, closes_on, created_at, updated_at) VALUES (NULL, 'Sezona 2026', '2026-03-01', '2026-12-31', ?, ?)").run(now, now);
  const ticket = db.prepare(`INSERT INTO tickets (code, revir_id, fishing_date, member_id, first_name, last_name, birth_date, email, price_halere, amount_due_halere, status, created_at, paid_at, issued_at, returned_at, no_catch)
    VALUES (?, ?, ?, ?, 'X', 'Y', '1980-01-01', 'sim@example.cz', 20000, 20000, 'issued', ?, ?, ?, ?, ?)`);
  const fish = db.prepare("INSERT INTO catches (ticket_id, species, length_cm, weight_kg) VALUES (?, 'kapr obecný', ?, NULL)");
  let n = 0;
  for (let d = "2026-03-01"; d <= LAST_DAY; d = time.addDays(d, 1)) {
    const lambda = 0.5 + 2.5 * STOCKINGS.reduce((a, s) => a + pulse(dayDiff(s, d)), 0);
    const tickets = 4 + Math.floor(rnd() * 3);
    for (let i = 0; i < tickets; i += 1) {
      n += 1;
      const created = `${time.addDays(d, -1)}T10:00:00.000Z`;
      const k = poisson(lambda);
      const id = Number(ticket.run(`SIM${n}`, revirId, d, String(60000000 + n), created, created, created, `${d}T18:00:00.000Z`, k ? 0 : 1).lastInsertRowid);
      for (let j = 0; j < k; j += 1) fish.run(id, 40 + Math.floor(rnd() * 20));
    }
  }
  const stock = db.prepare("INSERT INTO stocking_events (revir_id, date, planned, species_id, species_name, age_class, kg, pieces, cost_halere, created_at, updated_at) VALUES (?, ?, ?, NULL, 'kapr obecný', '2', 150, 300, 0, ?, ?)");
  for (const s of STOCKINGS) stock.run(revirId, s, 0, now, now);
  return stock;
}

test("simulace: plánované zarybnění zvedne předpověď úlovků i šance hned v den nasazení a pak klesá; multimodel po zarybnění bez latěk", () => {
  const stock = seed();
  const reports = createReports({ db, config, appUrl: "http://localhost" });
  const prediction = createPrediction({ db, config, reports });
  time.setClock("2026-09-21T08:00:00Z");
  prediction.train({ mode: "full" });
  const without = prediction.forecast(revirId);
  stock.run(revirId, "2026-09-22", 1, "2026-09-21T08:00:00.000Z", "2026-09-21T08:00:00.000Z");
  const withStock = prediction.forecast(revirId);

  assert.deepEqual(withStock.days.map((d) => [d.date, d.fresh]), [["2026-09-22", true], ["2026-09-23", true], ["2026-09-24", true]]);
  assert.deepEqual(without.days.map((d) => d.fresh), [false, false, false]);
  assert.ok(withStock.days[0].stockPulse > 0 && without.days[0].stockPulse < 0.5, JSON.stringify([withStock.days[0], without.days[0]]));
  for (const t of ["pressure", "cpue", "length", "success"]) for (const w of withStock.weightsFresh[t]) for (const b of ["mean", "last", "ewma"]) assert.equal(w[b], 0, `${t} ${b}`);

  const cpue = (f, m) => f.forecasts[m].map((x) => x.cpue.value);
  const chance = (f, m) => f.forecasts[m].map((x) => x.successFused.value);
  const report = Object.keys(without.forecasts).map((m) => `${m}: úlovky ${cpue(without, m)} → ${cpue(withStock, m)}, šance ${chance(without, m)} → ${chance(withStock, m)}`).join("\n");
  // Skutečnost simulace: bez zarybnění λ ≈ 0,5, v den nasazení a den po něm 3,0, třetí den ≈ 2,5.
  const [c1, c2, c3] = cpue(withStock, "ensemble");
  assert.ok(cpue(without, "ensemble")[0] < 1.2, report);
  assert.ok(c1 >= 2.2 && c1 >= cpue(without, "ensemble")[0] + 1.5, `multimodel úlovky v den zarybnění\n${report}`);
  assert.ok(chance(withStock, "ensemble")[0] >= chance(without, "ensemble")[0] + 20, `multimodel šance v den zarybnění\n${report}`);
  assert.ok(c3 < Math.max(c1, c2), `pokles po dvou dnech\n${report}`);
  for (const m of ["lr1", "lr10", "tree", "gb", "lrtree", "lrgb"]) assert.ok(cpue(withStock, m)[0] > cpue(without, m)[0] + 0.5, `${m} reaguje na zarybnění\n${report}`);
});
