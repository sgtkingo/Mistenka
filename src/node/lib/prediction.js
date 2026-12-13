"use strict";
// Predikce na 1–3 dny dopředu (PHP: includes/Prediction.php). Cíle po dnech a revírech:
//   pressure – rybářský tlak vůči obvyklému (lib/pressure.js), cpue – úlovky na odevzdanou místenku,
//   length – průměrná délka úlovku (cm), success – % odevzdaných místenek s úlovkem.
// Úspěšnost se navíc fúzuje s odhadem z předpovězených úlovků (Poisson: 1 − e^(−úlovky na místenku)); váhy obou
// odhadů podle jejich chyby v backtestu. Modely jsou malé, aby trénink běžel i ve WordPressu: průměr, poslední den,
// EWMA, ridge regrese (λ 1 a 10), regresní strom (hloubka 2), boosting pařezů a kombinace nad regresí (LR + strom
// reziduí, LR + boosting) a multimodel = vážený průměr všech podle chyby v backtestu.
// Data: denní řady revírů (reports.timeline, okno Den) + zarybnění (skutečná, u budoucích dnů plánovaná) + místenky
// předprodané k danému dni + počasí cílového dne (u budoucích dnů předpověď Open-Meteo z lib/weather.js).
// Revíry se učí společně. Backtest = rolling origin: v každém dni predikce se modely učí jen ze dnů, které už měly
// výsledek (posledních MAX_FOLDS dnů predikce). Uložený model: meta prediction_model (JSON).
// Nastavení (meta prediction_settings): enabled = predikce zapnutá (vypnutá nic nepočítá ani nedoučuje, model zůstane),
// period = automatické doučení: manual (jen ručně), week (7 dní), month (30 dní), season (při otevření nové sezony).
// Úloha „prediction“ podle periody model doučí (stejný začátek rozsahu, data do včerejška).
const time = require("./time");
const { ApiError } = require("./validate");

const HORIZONS = 3;
const MIN_DAYS = 5; // nejméně dní s výsledkem na trénink
const MIN_TRAIN = 4; // backtest: nejméně dní s výsledkem před dnem predikce
const MAX_FOLDS = 24; // backtest: posledních 24 dnů predikce
const MAX_TRAIN = 720; // backtest: trénink z nejnovějších vzorků (≈ 240 dní × 3 horizonty), ať trénink stačí i PHP
const PERIODS = { manual: null, week: 7, month: 30, season: null }; // dny mezi automatickými doučeními
const DEFAULT_SETTINGS = { enabled: true, period: "week" };
const MIN_RETURNED = 0.75; // den má výsledek, když je odevzdaná aspoň tato část místenek
const HISTORY_DAYS = 21;
const LOOKBACK_DAYS = 60; // řada pro predikci: lagy z posledních dní
const MIN_LEAF = 3;
// Puls zarybnění: den nasazení a den po něm naplno, pak exponenciální pokles (poločas 3 dny).
const PULSE_FULL_DAYS = 2;
const PULSE_HALF_LIFE = 3;
const pulseWeight = (age) => (age < 0 ? 0 : age < PULSE_FULL_DAYS ? 1 : 0.5 ** ((age - PULSE_FULL_DAYS + 1) / PULSE_HALF_LIFE));
// Čerstvé zarybnění (den nasazení + 2 dny): multimodel váží jen modely, které zarybnění vidí (ne laťky průměr / poslední den / EWMA).
const FRESH_DAYS = 2;
const BASELINES = ["mean", "last", "ewma"];
const MIN_FRESH = 3; // váhy po zarybnění z chyb na čerstvých dnech, když jich backtest má aspoň tolik (jinak z chyb na všech dnech)
const STOCK_WINDOW = 90; // zbývající ryby jen z nasazení za posledních 90 dní (starší už rozplavané nebo ulovené)
const TARGETS = ["pressure", "cpue", "length", "success"];
const MODEL_IDS = ["mean", "last", "ewma", "lr1", "lr10", "tree", "lrtree", "gb", "lrgb"];
const ENSEMBLE = "ensemble";
const FEATURES = ["h", "lag", "ewma", "weekend", "openRun", "stockShare90", "remaining90", "sinceStock", "stockRecent", "stockPulse", "fishedSince", "anglersSince", "presold", "presoldShare",
  "tMean", "tDelta", "airPressure", "pDelta", "wind", "rain", "cloud"];
const MODELS = [
  { id: ENSEMBLE, label: "Multimodel", kind: "ensemble" },
  { id: "mean", label: "Průměr", kind: "baseline" },
  { id: "last", label: "Poslední den", kind: "baseline" },
  { id: "ewma", label: "EWMA", kind: "baseline" },
  { id: "lr1", label: "Lineární regrese λ=1", kind: "linear" },
  { id: "lr10", label: "Lineární regrese λ=10", kind: "linear" },
  { id: "tree", label: "Rozhodovací strom", kind: "tree" },
  { id: "gb", label: "Boosting pařezů", kind: "tree" },
  { id: "lrtree", label: "LR + strom", kind: "hybrid" },
  { id: "lrgb", label: "LR + boosting", kind: "hybrid" }
];
const META_KEY = "prediction_model";
const CHECK_KEY = "prediction_checked_at";
const SETTINGS_KEY = "prediction_settings";

const round = (n, d) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const DIGITS = { pressure: 2, cpue: 2, length: 1, success: 1 };
const isNum = (v) => v !== null && v !== undefined && Number.isFinite(v);
const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

// ---------- modely ----------
function wMean(ys, ws) {
  let s = 0;
  let w = 0;
  for (let i = 0; i < ys.length; i += 1) { s += ys[i] * ws[i]; w += ws[i]; }
  return w > 0 ? s / w : 0;
}
// Průměr a směrodatná odchylka features (chybějící hodnoty se doplní průměrem).
function prepOf(X) {
  const mean = [];
  const sd = [];
  for (let j = 0; j < FEATURES.length; j += 1) {
    let s = 0;
    let n = 0;
    for (const x of X) if (isNum(x[j])) { s += x[j]; n += 1; }
    const m = n ? s / n : 0;
    let v = 0;
    for (const x of X) if (isNum(x[j])) v += (x[j] - m) ** 2;
    const d = n > 1 ? Math.sqrt(v / (n - 1)) : 0;
    mean.push(m);
    sd.push(d > 1e-9 ? d : 1);
  }
  return { mean, sd };
}
const imputed = (x, pre) => x.map((v, j) => (isNum(v) ? v : pre.mean[j]));
const scaled = (x, pre) => x.map((v, j) => (v - pre.mean[j]) / pre.sd[j]);
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c += 1) {
    let p = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    const tmp = M[c]; M[c] = M[p]; M[p] = tmp;
    if (Math.abs(M[c][c]) < 1e-12) continue;
    for (let r = 0; r < n; r += 1) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f === 0) continue;
      for (let k = c; k <= n; k += 1) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}
// Ridge regrese (vážená) na standardizovaných features; průsečík se nepenalizuje. Pro víc λ jedna Gramova matice.
function fitRidge(Z, y, w, lambdas) {
  const k = FEATURES.length;
  const yMean = wMean(y, w);
  const zMean = [];
  for (let j = 0; j < k; j += 1) zMean.push(wMean(Z.map((z) => z[j]), w));
  const A = [];
  for (let i = 0; i < k; i += 1) A.push(new Array(k).fill(0));
  const b = new Array(k).fill(0);
  for (let n = 0; n < Z.length; n += 1) {
    const zc = Z[n].map((v, j) => v - zMean[j]);
    const yc = y[n] - yMean;
    for (let i = 0; i < k; i += 1) {
      b[i] += w[n] * zc[i] * yc;
      const wz = w[n] * zc[i];
      for (let j = i; j < k; j += 1) A[i][j] += wz * zc[j];
    }
  }
  for (let i = 0; i < k; i += 1) for (let j = 0; j < i; j += 1) A[i][j] = A[j][i];
  return lambdas.map((lambda) => {
    const beta = solve(A.map((row, i) => row.map((v, j) => (i === j ? v + lambda : v))), b);
    let b0 = yMean;
    for (let j = 0; j < k; j += 1) b0 -= beta[j] * zMean[j];
    return { b0, beta };
  });
}
const ridgeValue = (m, z) => { let s = m.b0; for (let j = 0; j < z.length; j += 1) s += m.beta[j] * z[j]; return s; };
// Hranice pro dělení stromu: u nejvýš 16 různých hodnot mezi každými dvěma, jinak po šestnáctinách (histogram).
function cutsOf(X) {
  const out = [];
  for (let j = 0; j < FEATURES.length; j += 1) {
    const v = [...new Set(X.map((x) => x[j]))].sort((a, b) => a - b);
    const cuts = [];
    if (v.length <= 16) for (let i = 0; i + 1 < v.length; i += 1) cuts.push((v[i] + v[i + 1]) / 2);
    else for (let q = 1; q < 16; q += 1) { const i = Math.floor((q * v.length) / 16); const c = (v[i - 1] + v[i]) / 2; if (!cuts.length || c > cuts[cuts.length - 1]) cuts.push(c); }
    out.push(cuts);
  }
  return out;
}
function binsOf(X, cuts) {
  return X.map((x) => cuts.map((c, j) => { let b = 0; while (b < c.length && x[j] > c[b]) b += 1; return b; }));
}
// Regresní strom (vážený, hloubka depth, list aspoň MIN_LEAF vzorků) nad histogramem hodnot.
function growTree(X, y, w, cuts, bins, idx, depth) {
  let tw = 0;
  let twy = 0;
  let twyy = 0;
  for (const i of idx) { tw += w[i]; twy += w[i] * y[i]; twyy += w[i] * y[i] * y[i]; }
  const leaf = { v: tw > 0 ? twy / tw : 0 };
  if (depth === 0 || idx.length < 2 * MIN_LEAF) return leaf;
  const totalSse = twyy - (tw > 0 ? (twy * twy) / tw : 0);
  let best = null;
  for (let j = 0; j < FEATURES.length; j += 1) {
    const nb = cuts[j].length;
    if (!nb) continue;
    const W = new Array(nb + 1).fill(0);
    const WY = new Array(nb + 1).fill(0);
    const WYY = new Array(nb + 1).fill(0);
    const C = new Array(nb + 1).fill(0);
    for (const i of idx) { const b = bins[i][j]; W[b] += w[i]; WY[b] += w[i] * y[i]; WYY[b] += w[i] * y[i] * y[i]; C[b] += 1; }
    let lw = 0;
    let lwy = 0;
    let lwyy = 0;
    let lc = 0;
    for (let b = 0; b < nb; b += 1) {
      lw += W[b]; lwy += WY[b]; lwyy += WYY[b]; lc += C[b];
      const rc = idx.length - lc;
      if (lc < MIN_LEAF || rc < MIN_LEAF) continue;
      const rw = tw - lw;
      if (lw <= 0 || rw <= 0) continue;
      const sse = (lwyy - (lwy * lwy) / lw) + ((twyy - lwyy) - ((twy - lwy) * (twy - lwy)) / rw);
      if (best === null || sse < best.sse - 1e-9) best = { j, b, sse };
    }
  }
  if (best === null || best.sse >= totalSse - 1e-9) return leaf;
  const left = idx.filter((i) => bins[i][best.j] <= best.b);
  const right = idx.filter((i) => bins[i][best.j] > best.b);
  return { f: best.j, c: cuts[best.j][best.b], l: growTree(X, y, w, cuts, bins, left, depth - 1), r: growTree(X, y, w, cuts, bins, right, depth - 1) };
}
const treeValue = (node, x) => { let n = node; while (n.v === undefined) n = x[n.f] <= n.c ? n.l : n.r; return n.v; };
function boostStumps(X, y, w, cuts, bins, base, rounds, rate) {
  const pred = base.slice();
  const idx = X.map((_, i) => i);
  const stumps = [];
  for (let m = 0; m < rounds; m += 1) {
    const res = y.map((v, i) => v - pred[i]);
    const stump = growTree(X, res, w, cuts, bins, idx, 1);
    if (stump.v !== undefined && Math.abs(stump.v) < 1e-12) break;
    stumps.push(stump);
    for (let i = 0; i < X.length; i += 1) pred[i] += rate * treeValue(stump, X[i]);
  }
  return stumps;
}
// Natrénuje všechny modely jednoho cíle na vzorcích { x, y, w }.
function fitAll(samples) {
  const pre = prepOf(samples.map((s) => s.x));
  const X = samples.map((s) => imputed(s.x, pre));
  const Z = X.map((x) => scaled(x, pre));
  const y = samples.map((s) => s.y);
  const w = samples.map((s) => s.w);
  const mean = wMean(y, w);
  const cuts = cutsOf(X);
  const bins = binsOf(X, cuts);
  const idx = X.map((_, i) => i);
  const [lr1, lr10] = fitRidge(Z, y, w, [1, 10]);
  const lrPred = Z.map((z) => ridgeValue(lr10, z));
  return {
    pre, mean,
    models: {
      mean: {}, last: {}, ewma: {},
      lr1,
      lr10,
      tree: { tree: growTree(X, y, w, cuts, bins, idx, 2) },
      lrtree: { tree: growTree(X, y.map((v, i) => v - lrPred[i]), w, cuts, bins, idx, 2), shrink: 0.5 },
      gb: { stumps: boostStumps(X, y, w, cuts, bins, X.map(() => mean), 15, 0.15), rate: 0.15 },
      lrgb: { stumps: boostStumps(X, y, w, cuts, bins, lrPred, 8, 0.15), rate: 0.15 }
    }
  };
}
// Předpověď jednoho modelu pro surový vektor features.
function predictOne(fit, id, raw) {
  const lag = raw[FEATURES.indexOf("lag")];
  const ewma = raw[FEATURES.indexOf("ewma")];
  if (id === "mean") return fit.mean;
  if (id === "last") return isNum(lag) ? lag : fit.mean;
  if (id === "ewma") return isNum(ewma) ? ewma : fit.mean;
  const x = imputed(raw, fit.pre);
  const z = scaled(x, fit.pre);
  const m = fit.models[id];
  if (id === "lr1" || id === "lr10") return ridgeValue(m, z);
  if (id === "tree") return treeValue(m.tree, x);
  if (id === "lrtree") return ridgeValue(fit.models.lr10, z) + m.shrink * treeValue(m.tree, x);
  const base = id === "gb" ? fit.mean : ridgeValue(fit.models.lr10, z);
  return base + m.rate * m.stumps.reduce((s, st) => s + treeValue(st, x), 0);
}
const clip = (target, v) => (target === "success" ? Math.min(100, Math.max(0, v)) : Math.max(0, v));
const poisson = (cpue) => 100 * (1 - Math.exp(-Math.max(0, cpue)));

function createPrediction({ db, config, reports }) {
  const meta = (key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
  const setMeta = (key, value) => db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  const audit = (actor, action, detail) => db.prepare("INSERT INTO audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .run(time.now().toISOString(), actor?.id ?? null, action, "prediction", "model", JSON.stringify(detail));
  // Model s jinou sadou features (starší verze) nejde použít: bere se jako nenatrénovaný.
  const storedRaw = () => { try { return JSON.parse(meta(META_KEY) || "null"); } catch { return null; } };
  const stored = () => {
    const m = storedRaw();
    return m && Array.isArray(m.features) && m.features.join() === FEATURES.join() ? m : null;
  };

  // ---------- data ----------
  // Denní řada revíru from–to: výsledky dne, zbývající ryby, počasí, zarybnění a předprodej místenek.
  function seriesOf(revirId, from, to, today) {
    const t = reports.timeline({ from, to, revirId, window: "day" });
    const days = t.points.map((p) => ({ date: p.date, open: p.open, tickets: p.tickets, returned: p.returned, withCatch: p.withCatch, catches: p.catches,
      avgLength: p.avgLength, dayPressure: p.dayPressure, expectedTickets: p.expectedTickets, weather: p.weather }));
    // Zarybnění: skutečná do dneška, u budoucích dnů plánovaná (vliv nasazení i dopředu).
    const stocking = db.prepare("SELECT date, pieces, kg, species_name, planned FROM stocking_events WHERE deleted_at IS NULL AND revir_id = ? AND date <= ? AND ((planned = 0 AND date <= ?) OR (planned = 1 AND date > ?)) ORDER BY date, id")
      .all(revirId, to, today, today);
    // Předprodej: kolik místenek na den bylo vystaveno do konce dne predikce (podle data vytvoření, místní čas).
    const sold = new Map();
    for (const r of db.prepare("SELECT fishing_date, created_at FROM tickets WHERE status = 'issued' AND revir_id = ? AND fishing_date BETWEEN ? AND ?").all(revirId, from, to)) {
      if (!sold.has(r.fishing_date)) sold.set(r.fishing_date, []);
      sold.get(r.fishing_date).push(time.pragueToday(new Date(r.created_at)));
    }
    // Vystavené místenky po dnech za celou historii (lovné dny a rybáři od zarybnění, i před začátkem řady).
    const fished = db.prepare("SELECT fishing_date AS date, COUNT(*) AS n FROM tickets WHERE status = 'issued' AND revir_id = ? AND fishing_date <= ? GROUP BY fishing_date ORDER BY fishing_date")
      .all(revirId, to);
    const fishedDates = fished.map((r) => r.date);
    const fishedSum = [0];
    for (const r of fished) fishedSum.push(fishedSum.at(-1) + r.n);
    // Nasazené kusy (skutečná zarybnění) a úlovky po druzích za celou historii: prefixové součty po dnech.
    const stocked = prefixByKey(stocking.filter((x) => !x.planned && x.pieces > 0).map((x) => ({ key: x.species_name, date: x.date, n: x.pieces })));
    const caught = prefixByKey(db.prepare("SELECT c.species AS key, t.fishing_date AS date, COUNT(*) AS n FROM catches c JOIN tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND t.revir_id = ? AND t.fishing_date <= ? GROUP BY c.species, t.fishing_date ORDER BY t.fishing_date")
      .all(revirId, to));
    let run = 0;
    for (const d of days) { run = d.open ? run + 1 : 0; d.openRun = run; }
    const capacity = Number(config.reviry.find((r) => r.id === revirId)?.dailyCapacity) || 0;
    return { revirId, days, stocking, sold, today, fishedDates, fishedSum, stocked, caught, capacity };
  }
  // Puls zarybnění ke dni date: nasazené kusy vážené stářím (pulseWeight), na jedno místo denní kapacity revíru.
  function stockPulseOf(s, date) {
    let sum = 0;
    for (const x of s.stocking) {
      if (!(x.pieces > 0) || x.date > date) continue;
      const age = dayDiff(x.date, date);
      if (age <= 60) sum += x.pieces * pulseWeight(age);
    }
    return s.capacity > 0 ? sum / s.capacity : sum;
  }
  // Den date je do FRESH_DAYS dní po zarybnění (skutečném, u budoucích dnů plánovaném).
  const freshOf = (s, date) => s.stocking.some((x) => x.date <= date && dayDiff(x.date, date) <= FRESH_DAYS);
  // Řádky { key, date, n } seřazené podle data → Map key → { dates, sum } (sum[k] = součet prvních k dnů).
  function prefixByKey(rows) {
    const out = new Map();
    for (const r of rows) {
      if (!out.has(r.key)) out.set(r.key, { dates: [], sum: [0] });
      const e = out.get(r.key);
      if (e.dates.at(-1) === r.date) e.sum[e.sum.length - 1] += r.n;
      else { e.dates.push(r.date); e.sum.push(e.sum.at(-1) + r.n); }
    }
    return out;
  }
  const sumBetween = (e, from, to) => (e ? e.sum[bound(e.dates, to, true)] - e.sum[bound(e.dates, from, false)] : 0);
  // Zbývající ryby ke konci dne date jen z nasazení za posledních 90 dní: pro každý druh nasazené kusy v okně
  // minus úlovky toho druhu od prvního nasazení v okně, nejméně 0. Revír zatím bez zarybnění: null.
  function stockLeftOf(s, date) {
    const from = time.addDays(date, -(STOCK_WINDOW - 1));
    let stocked = 0;
    let left = 0;
    let ever = false;
    for (const [species, e] of s.stocked) {
      if (e.dates[0] > date) continue;
      ever = true;
      const a = bound(e.dates, from, false);
      const b = bound(e.dates, date, true);
      if (b <= a) continue;
      const n = e.sum[b] - e.sum[a];
      stocked += n;
      left += Math.max(0, n - sumBetween(s.caught.get(species), e.dates[a], date));
    }
    return ever ? { stocked, left } : null;
  }
  // První index v seřazeném poli dat, jehož datum je > date (při strict) nebo >= date.
  function bound(dates, date, strict) {
    let lo = 0;
    let hi = dates.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (strict ? dates[mid] <= date : dates[mid] < date) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
  // Stav od posledního zarybnění (≤ cílový den T) do konce dne před dnem predikce O:
  // kalendářní dny do T, lovné dny (dny s vystavenou místenkou) a rybáři (místenky) v intervalu [zarybnění, O − 1].
  // Zarybnění po O − 1 (např. plánované) ještě nikdo nelovil: 0. Bez zarybnění null.
  function sinceStockOf(s, o, i) {
    const T = s.days[i];
    const last = s.stocking.filter((x) => x.date <= T.date).at(-1);
    if (!last) return null;
    const until = time.addDays(s.days[o].date, -1);
    let fishedDays = 0;
    let anglers = 0;
    if (last.date <= until) {
      const a = bound(s.fishedDates, last.date, false);
      const b = bound(s.fishedDates, until, true);
      fishedDays = Math.max(0, b - a);
      anglers = Math.max(0, s.fishedSum[b] - s.fishedSum[a]);
    }
    return { date: last.date, planned: Boolean(last.planned), days: dayDiff(last.date, T.date), fishedDays, anglers };
  }
  const TARGET_VALUE = {
    pressure: (d, s) => (d.open && d.date < s.today && isNum(d.dayPressure) ? d.dayPressure : null),
    cpue: (d, s) => (hasResult(d, s) ? d.catches / d.returned : null),
    length: (d, s) => (hasResult(d, s) && d.catches > 0 && isNum(d.avgLength) ? d.avgLength : null),
    success: (d, s) => (hasResult(d, s) ? (d.withCatch / d.returned) * 100 : null)
  };
  const TARGET_WEIGHT = { pressure: () => 1, cpue: (d) => Math.sqrt(d.returned), length: (d) => Math.sqrt(d.catches), success: (d) => Math.sqrt(d.returned) };
  function hasResult(d, s) { return d.open && d.date < s.today && d.returned > 0 && d.returned >= MIN_RETURNED * d.tickets; }
  // Lagy: poslední hodnota a EWMA (α = 0,5) ze dnů před indexem.
  function lagsOf(s, target) {
    const last = [];
    const ewma = [];
    let l = null;
    let e = null;
    for (let i = 0; i < s.days.length; i += 1) {
      last.push(l); ewma.push(e);
      const v = TARGET_VALUE[target](s.days[i], s);
      if (v !== null) { l = v; e = e === null ? v : 0.5 * e + 0.5 * v; }
    }
    return { last, ewma };
  }
  const tempMean = (w) => (w && isNum(w.tempMax) && isNum(w.tempMin) ? (w.tempMax + w.tempMin) / 2 : null);
  const diff = (a, b) => (isNum(a) && isNum(b) ? a - b : null);
  // Vektor features pro den predikce o (= dnes) a cílový den i = o + h.
  function featuresOf(s, lags, o, i) {
    const T = s.days[i];
    const prev = s.days[i - 1] || null;
    const w = T.weather || {};
    const pw = prev?.weather || {};
    const since = sinceStockOf(s, o, i);
    const stockLeft = stockLeftOf(s, time.addDays(s.days[o].date, -1)); // stav ke konci dne před dnem predikce
    const sinceStock = since ? Math.min(365, since.days) : 365;
    const weekFrom = time.addDays(T.date, -6);
    const recent = s.stocking.filter((x) => x.date >= weekFrom && x.date <= T.date).reduce((n, x) => n + (x.pieces || 0), 0);
    const presold = (s.sold.get(T.date) || []).filter((d) => d <= s.days[o].date).length;
    const weekday = new Date(`${T.date}T12:00:00Z`).getUTCDay();
    return [
      i - o, lags.last[o], lags.ewma[o], weekday === 0 || weekday === 6 ? 1 : 0, Math.log1p(T.openRun),
      stockLeft ? (stockLeft.stocked > 0 ? stockLeft.left / stockLeft.stocked : 0) : null, stockLeft ? Math.log1p(stockLeft.left) : null,
      Math.log1p(sinceStock), Math.log1p(recent), Math.log1p(stockPulseOf(s, T.date)), since ? Math.log1p(since.fishedDays) : null, since ? Math.log1p(since.anglers) : null, Math.log1p(presold), isNum(T.expectedTickets) && T.expectedTickets > 0 ? presold / T.expectedTickets : null,
      tempMean(w), diff(tempMean(w), tempMean(pw)), isNum(w.pressureHpa) ? w.pressureHpa : null, diff(w.pressureHpa, pw.pressureHpa),
      isNum(w.windKmh) ? w.windKmh : null, isNum(w.precipitationMm) ? Math.log1p(Math.max(0, w.precipitationMm)) : null, isNum(w.cloudCover) ? w.cloudCover : null
    ];
  }
  // Vzorky cíle ze všech řad: (revír, den predikce, cílový den, h).
  function samplesOf(list, target) {
    const out = [];
    for (const s of list) {
      const lags = lagsOf(s, target);
      s.days.forEach((d, i) => {
        const y = TARGET_VALUE[target](d, s);
        if (y === null) return;
        for (let h = 1; h <= HORIZONS && i - h >= 0; h += 1) {
          const o = i - h;
          out.push({ key: `${s.revirId}|${s.days[o].date}|${h}`, revirId: s.revirId, origin: s.days[o].date, date: d.date, h, y, w: TARGET_WEIGHT[target](d), fresh: freshOf(s, d.date), x: featuresOf(s, lags, o, i) });
        }
      });
    }
    // Chronologicky (backtest bere nejnovější vzorky): cílový den, revír, horizont.
    return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.revirId < b.revirId ? -1 : a.revirId > b.revirId ? 1 : a.h - b.h));
  }

  // ---------- backtest ----------
  function backtest(samples) {
    const origins = [...new Set(samples.map((s) => s.origin))].sort().reverse();
    const folds = [];
    for (const origin of origins) {
      if (folds.length >= MAX_FOLDS) break;
      const train = samples.filter((s) => s.date < origin).slice(-MAX_TRAIN);
      const trainDays = new Set(train.map((s) => `${s.revirId}|${s.date}`)).size;
      const test = samples.filter((s) => s.origin === origin);
      if (trainDays >= MIN_TRAIN && test.length && train.length >= 2 * MIN_LEAF) folds.unshift({ train, test });
    }
    const preds = new Map(); // key → { y, h, p: { model: value } }
    for (const { train, test } of folds) {
      const fit = fitAll(train);
      for (const s of test) preds.set(s.key, { y: s.y, h: s.h, fresh: s.fresh, x: s.x, p: Object.fromEntries(MODEL_IDS.map((id) => [id, predictOne(fit, id, s.x)])) });
    }
    return { folds: folds.length, preds };
  }
  function qualityOf(preds, target, valueOf) {
    const rows = [...preds.values()];
    const mae = (list) => (list.length ? list.reduce((a, r) => a + Math.abs(clip(target, valueOf(r)) - r.y), 0) / list.length : null);
    return { n: rows.length, mae: mae(rows), byH: Array.from({ length: HORIZONS }, (_, k) => { const list = rows.filter((r) => r.h === k + 1); return { n: list.length, mae: mae(list) }; }) };
  }
  // Váhy multimodelu po horizontech: 1 / MAE modelu (bez backtestu stejné váhy). Jen modely ids, ostatní 0.
  // S fallback: chyba z quality, když má horizont aspoň MIN_FRESH vzorků, jinak z fallback.
  function weightsOf(quality, ids = MODEL_IDS, fallback = null) {
    return Array.from({ length: HORIZONS }, (_, k) => {
      const errOf = (id) => {
        const e = quality[id]?.byH[k];
        if (e && e.n >= (fallback ? MIN_FRESH : 1)) return e.mae;
        const f = fallback?.[id]?.byH[k];
        return f && f.n ? f.mae : null;
      };
      const inv = ids.map((id) => { const m = errOf(id); return m === null ? null : 1 / Math.max(m, 1e-6); });
      const sum = inv.reduce((a, v) => a + (v || 0), 0);
      return Object.fromEntries(MODEL_IDS.map((id) => { const j = ids.indexOf(id); return [id, j < 0 ? 0 : sum > 0 ? (inv[j] || 0) / sum : 1 / ids.length]; }));
    });
  }
  // Multimodel cíle t (model.targets[t]): na čerstvě zarybněné dny váhy jen modelů, které zarybnění vidí.
  const ensembleOf = (t, h, values, fresh) => { const w = (fresh ? t.weightsFresh : t.weights)[h - 1]; return MODEL_IDS.reduce((a, id) => a + w[id] * values[id], 0); };

  const weightsView = (model, key) => Object.fromEntries(TARGETS.map((t) => [t, model.targets[t][key].map((w) => Object.fromEntries(Object.entries(w).map(([k, v]) => [k, round(v, 3)])))]));

  // ---------- trénink ----------
  // ---------- nastavení ----------
  function settings() {
    let saved = {};
    try { saved = JSON.parse(meta(SETTINGS_KEY) || "{}") || {}; } catch { saved = {}; }
    return { enabled: typeof saved.enabled === "boolean" ? saved.enabled : DEFAULT_SETTINGS.enabled, period: saved.period in PERIODS ? saved.period : DEFAULT_SETTINGS.period };
  }
  function setSettings(actor, body = {}) {
    const next = settings();
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") throw new ApiError(400, "invalid_settings", "Zapnutí predikce musí být ano/ne.");
      next.enabled = body.enabled;
    }
    if (body.period !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(PERIODS, String(body.period))) throw new ApiError(400, "invalid_period", "Perioda doučení musí být manual, week, month nebo season.");
      next.period = String(body.period);
    }
    setMeta(SETTINGS_KEY, JSON.stringify(next));
    audit(actor, "prediction_settings_set", next);
    return { settings: next, status: status() };
  }
  // Začátek poslední už otevřené sezony (perioda „season“) a nejbližší otevření po dni `after`.
  const seasonOpened = (today) => db.prepare("SELECT MAX(opens_on) AS d FROM seasons WHERE deleted_at IS NULL AND opens_on <= ?").get(today).d || null;
  const seasonAfter = (date) => db.prepare("SELECT MIN(opens_on) AS d FROM seasons WHERE deleted_at IS NULL AND opens_on > ?").get(date).d || null;

  function train({ from = null, to = null, mode = "full", actor = null } = {}) {
    if (!settings().enabled) throw new ApiError(400, "prediction_disabled", "Predikce je vypnutá – nejdřív ji zapněte.");
    const today = time.pragueToday();
    const yesterday = time.addDays(today, -1);
    if (from !== null && !time.isIsoDate(String(from))) throw new ApiError(400, "invalid_date", "Zadejte začátek rozsahu.");
    if (to !== null && !time.isIsoDate(String(to))) throw new ApiError(400, "invalid_date", "Zadejte konec rozsahu.");
    const end = to && to < yesterday ? to : yesterday;
    const list = [];
    for (const revir of config.reviry) {
      const first = db.prepare("SELECT MIN(fishing_date) AS d FROM tickets WHERE status = 'issued' AND revir_id = ?").get(revir.id).d;
      if (!first) continue;
      const start = from && from > first ? from : first;
      if (start > end) continue;
      list.push(seriesOf(revir.id, start, end, today));
    }
    if (from && end < from) throw new ApiError(400, "invalid_date", "Konec rozsahu musí být po začátku.");
    const samples = Object.fromEntries(TARGETS.map((t) => [t, samplesOf(list, t)]));
    const resultDays = list.reduce((n, s) => n + s.days.filter((d) => TARGET_VALUE.cpue(d, s) !== null).length, 0); // dny s výsledkem
    if (resultDays < MIN_DAYS) throw new ApiError(400, "not_enough_data", `Na trénink je potřeba aspoň ${MIN_DAYS} dní s odevzdanými místenkami (v rozsahu je ${resultDays}).`);
    const targets = {};
    const backtests = {};
    for (const target of TARGETS) {
      const list2 = samples[target];
      const bt = backtest(list2);
      const quality = Object.fromEntries(MODEL_IDS.map((id) => [id, qualityOf(bt.preds, target, (r) => r.p[id])]));
      const weights = weightsOf(quality);
      const freshPreds = new Map([...bt.preds].filter(([, r]) => r.fresh));
      const aware = MODEL_IDS.filter((id) => !BASELINES.includes(id));
      const weightsFresh = weightsOf(Object.fromEntries(aware.map((id) => [id, qualityOf(freshPreds, target, (r) => r.p[id])])), aware, quality);
      const t = { weights, weightsFresh };
      quality[ENSEMBLE] = qualityOf(bt.preds, target, (r) => ensembleOf(t, r.h, r.p, r.fresh));
      backtests[target] = bt;
      targets[target] = { samples: list2.length, days: new Set(list2.map((s) => `${s.revirId}|${s.date}`)).size, folds: bt.folds, fresh: freshPreds.size, quality, weights, weightsFresh, fit: list2.length ? fitAll(list2) : null };
    }
    // Fúze úspěšnosti: přímý model vs. odhad z úlovků (Poisson) – váhy podle chyby v backtestu po horizontech.
    const fusion = {};
    const fusedQuality = {};
    const cpuePreds = backtests.cpue.preds;
    for (const id of [...MODEL_IDS, ENSEMBLE]) {
      const valueOf = (preds, target, r) => (id === ENSEMBLE ? ensembleOf(targets[target], r.h, r.p, r.fresh) : r.p[id]);
      const rows = [...backtests.success.preds].filter(([key]) => cpuePreds.has(key)).map(([key, r]) => ({ h: r.h, y: r.y,
        direct: clip("success", valueOf(null, "success", r)), poisson: poisson(clip("cpue", valueOf(null, "cpue", cpuePreds.get(key)))) }));
      fusion[id] = Array.from({ length: HORIZONS }, (_, k) => {
        const list = rows.filter((r) => r.h === k + 1);
        if (!list.length) return 0.5;
        const ed = list.reduce((a, r) => a + Math.abs(r.direct - r.y), 0) / list.length;
        const ep = list.reduce((a, r) => a + Math.abs(r.poisson - r.y), 0) / list.length;
        return (1 / Math.max(ed, 1e-6)) / (1 / Math.max(ed, 1e-6) + 1 / Math.max(ep, 1e-6));
      });
      const fused = rows.map((r) => ({ h: r.h, y: r.y, p: fusion[id][r.h - 1] * r.direct + (1 - fusion[id][r.h - 1]) * r.poisson }));
      const mae = (list) => (list.length ? list.reduce((a, r) => a + Math.abs(r.p - r.y), 0) / list.length : null);
      fusedQuality[id] = { n: fused.length, mae: mae(fused), byH: Array.from({ length: HORIZONS }, (_, k) => { const l = fused.filter((r) => r.h === k + 1); return { n: l.length, mae: mae(l) }; }) };
    }
    const model = {
      version: 1, trainedAt: time.now().toISOString(), mode, days: resultDays, from: from || null, to: to || null, dataFrom: list.length ? list.map((s) => s.days[0]?.date).filter(Boolean).sort()[0] : null, dataTo: end,
      features: FEATURES, targets, fusion, fusedQuality
    };
    setMeta(META_KEY, JSON.stringify(model));
    setMeta(CHECK_KEY, model.trainedAt);
    audit(actor, "prediction_trained", { mode, from: model.from, to: model.to, days: resultDays });
    return status(model);
  }

  // Úloha: podle periody doučí model na nových datech (stejný začátek rozsahu); bez modelu zkusí první trénink
  // nejvýš jednou denně (dokud není dost dat). Vypnutá predikce nebo perioda „ručně“ = nic.
  function autoTrain() {
    const { enabled, period } = settings();
    if (!enabled) return { skipped: "predikce je vypnutá" };
    if (period === "manual") return { skipped: "doučení jen ručně" };
    const model = stored();
    const now = time.now().getTime();
    if (model && period === "season") {
      const opened = seasonOpened(time.pragueToday());
      if (!opened || time.pragueToday(new Date(model.trainedAt)) >= opened) return { skipped: "model je z této sezony" };
    } else if (model && now - Date.parse(model.trainedAt) < PERIODS[period] * 86400000) return { skipped: "model je čerstvý" };
    const checked = Date.parse(meta(CHECK_KEY) || "") || 0;
    if (!model && now - checked < 86400000) return { skipped: "málo dat (zkusí se zítra)" };
    setMeta(CHECK_KEY, time.now().toISOString());
    try {
      const s = train({ from: (model || storedRaw())?.from || null, to: null, mode: "auto" });
      return { trained: true, days: s.days };
    } catch (error) {
      if (error.code === "not_enough_data") return { skipped: error.message };
      throw error;
    }
  }

  // Kdy se model příště sám doučí (null = ručně, vypnuto, nebo sezona bez naplánovaného otevření).
  function nextAutoOf(model, s) {
    if (!s.enabled || s.period === "manual") return null;
    const trained = time.pragueToday(new Date(model.trainedAt));
    if (s.period === "season") return seasonAfter(trained);
    return time.addDays(trained, PERIODS[s.period]);
  }
  function status(model = stored()) {
    const s = settings();
    if (!model) return { trainedAt: null, minDays: MIN_DAYS, settings: s };
    return { trainedAt: model.trainedAt, mode: model.mode, from: model.from, to: model.to, dataFrom: model.dataFrom, dataTo: model.dataTo,
      nextAuto: nextAutoOf(model, s), minDays: MIN_DAYS, settings: s,
      days: model.days ?? model.targets.cpue.days, samples: Object.fromEntries(TARGETS.map((t) => [t, model.targets[t].samples])), folds: Object.fromEntries(TARGETS.map((t) => [t, model.targets[t].folds])) };
  }

  // ---------- předpověď ----------
  function forecast({ revirId } = {}) {
    const id = String(revirId || config.reviry[0]?.id || "");
    const revir = config.reviry.find((r) => r.id === id);
    if (!revir) throw new ApiError(400, "unknown_revir", "Revír neexistuje.");
    const today = time.pragueToday();
    // Vypnutá predikce: jen stav a nastavení, nic se nepočítá.
    if (!settings().enabled) return { enabled: false, revirId: id, revir: revir.name, today, status: status(), models: MODELS, quality: {}, weights: null, weightsFresh: null, history: [], stocking: [], stockLeft: null, days: [], forecasts: {} };
    const model = stored();
    const s = seriesOf(id, time.addDays(today, -LOOKBACK_DAYS), time.addDays(today, HORIZONS), today);
    const o = s.days.findIndex((d) => d.date === today);
    const quality = {};
    if (model) {
      for (const m of [...MODEL_IDS, ENSEMBLE]) {
        quality[m] = Object.fromEntries(TARGETS.map((t) => [t, summary(model.targets[t].quality[m], model.targets[t].quality.last)]));
        quality[m].successFused = summary(model.fusedQuality[m], model.targets.success.quality.last);
      }
    }
    // Skutečnost posledních dní (graf): dnešek bez výsledku, jen předprodej.
    const history = s.days.slice(Math.max(0, o - HISTORY_DAYS + 1), o + 1).map((d) => ({ date: d.date, open: d.open, tickets: d.tickets, returned: d.returned,
      pressure: round(TARGET_VALUE.pressure(d, s), 2), cpue: round(TARGET_VALUE.cpue(d, s), 2), length: round(TARGET_VALUE.length(d, s), 1), success: round(TARGET_VALUE.success(d, s), 1), weather: d.weather }));
    const stockingOf = (date) => s.stocking.filter((x) => x.date === date).map((x) => ({ species: x.species_name, pieces: x.pieces, kg: x.kg, planned: Boolean(x.planned) }));
    const historyFrom = history[0]?.date || today;
    const stocking = s.stocking.filter((x) => x.date >= historyFrom).map((x) => ({ date: x.date, species: x.species_name, pieces: x.pieces, kg: x.kg, planned: Boolean(x.planned) }));
    const days = [];
    const forecasts = Object.fromEntries([...MODEL_IDS, ENSEMBLE].map((m) => [m, []]));
    for (let h = 1; h <= HORIZONS; h += 1) {
      const d = s.days[o + h];
      if (!d) continue;
      const presold = (s.sold.get(d.date) || []).length;
      const fresh = freshOf(s, d.date);
      days.push({ date: d.date, h, open: d.open, presold, expectedTickets: d.expectedTickets, weather: d.weather, stocking: stockingOf(d.date), sinceStocking: sinceStockOf(s, o, o + h),
        stockPulse: round(stockPulseOf(s, d.date), 2), fresh });
      if (!model || !d.open) { for (const m of Object.keys(forecasts)) forecasts[m].push(null); continue; }
      const raw = {};
      for (const t of TARGETS) {
        const fit = model.targets[t].fit;
        if (!fit) { raw[t] = null; continue; }
        const x = featuresOf(s, lagsOf(s, t), o, o + h);
        raw[t] = Object.fromEntries(MODEL_IDS.map((m) => [m, predictOne(fit, m, x)]));
        raw[t][ENSEMBLE] = ensembleOf(model.targets[t], h, raw[t], fresh);
      }
      for (const m of [...MODEL_IDS, ENSEMBLE]) {
        const out = { date: d.date, h };
        for (const t of TARGETS) {
          if (!raw[t]) { out[t] = null; continue; }
          const value = clip(t, raw[t][m]);
          const err = errorOf(model.targets[t].quality[m], h);
          out[t] = { value: round(value, DIGITS[t]), low: err === null ? null : round(clip(t, value - err), DIGITS[t]), high: err === null ? null : round(clip(t, value + err), DIGITS[t]) };
        }
        out.tickets = out.pressure && isNum(d.expectedTickets) ? round(out.pressure.value * d.expectedTickets, 1) : null;
        if (out.success && out.cpue) {
          const wd = model.fusion[m]?.[h - 1] ?? 0.5;
          const fromCatches = poisson(out.cpue.value);
          const value = wd * clip("success", raw.success[m]) + (1 - wd) * fromCatches;
          const err = errorOf(model.fusedQuality[m], h);
          out.successFused = { value: round(value, 1), low: err === null ? null : round(clip("success", value - err), 1), high: err === null ? null : round(clip("success", value + err), 1),
            direct: round(clip("success", raw.success[m]), 1), fromCatches: round(fromCatches, 1), directWeight: round(wd, 2) };
        } else out.successFused = null;
        forecasts[m].push(out);
      }
    }
    return { enabled: true, revirId: id, revir: revir.name, today, status: status(model), models: MODELS, quality, weights: model ? weightsView(model, "weights") : null, weightsFresh: model ? weightsView(model, "weightsFresh") : null,
      history, stocking, stockLeft: stockLeftOf(s, time.addDays(today, -1)), days, forecasts };
  }
  function errorOf(q, h) {
    const e = q?.byH?.[h - 1];
    if (e && e.n) return e.mae;
    return q && q.n ? q.mae : null;
  }
  function summary(q, base) {
    if (!q) return null;
    const r = (v) => round(v, 3);
    return { n: q.n, mae: r(q.mae), byH: q.byH.map((e) => ({ n: e.n, mae: r(e.mae) })), skill: q.n && base?.n && base.mae > 0 ? r(1 - q.mae / base.mae) : null };
  }

  return { train, autoTrain, forecast, status, settings, setSettings };
}

module.exports = { createPrediction, FEATURES, MODEL_IDS, TARGETS, HORIZONS };
