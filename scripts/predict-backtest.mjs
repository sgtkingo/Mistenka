#!/usr/bin/env node
// Zkouška predikce úspěšnosti lovu na 1–3 dny dopředu: sada malých modelů × varianty features,
// vyhodnocená rolling-origin backtestem (model se v každém dni učí jen z toho, co ten den už bylo známé).
//
// Použití:
//   node scripts/predict-backtest.mjs <statistiky-….zip | statistiky-dny-….csv | mistenka-days-….csv> [volby]
//     --horizons 3      kolik dní dopředu (1 = zítřek)
//     --min-train 4     nejmíň dní s výsledkem, než se začne predikovat
//     --min-returned 0.75  den je cíl, jen když je odevzdaná aspoň tato část místenek (dnešek a včerejšek obvykle ne)
//     --top 12          kolik nejlepších kombinací vypsat
//     --json out.json   uložit všechny výsledky
//
// Vstup: ZIP „Data CSV“ ze Statistik (okno Den nebo Celkem – Celkem se rozloží na dny rozdílem; okno Měsíc nejde)
// nebo serverový export GET /manage/stats/export.csv?kind=days (den × revír; revíry se učí společně).
//
// Cíle: cpue = úlovky na odevzdanou místenku, success = % odevzdaných místenek s úlovkem.
// Počasí cílového dne se v backtestu bere skutečné (= dokonalá předpověď) – ostrý provoz by použil předpověď,
// takže výsledky s počasím jsou o chybu předpovědi optimističtější.
// Bez závislostí; modely jsou malé (lineární regrese, mělké stromy, boosting pařezů), aby šly přenést do serveru.
import fs from "node:fs";
import zlib from "node:zlib";

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
if (!file) { console.error("Použití: node scripts/predict-backtest.mjs <export.zip|dny.csv> [--horizons 3] [--min-train 4] [--min-returned 0.75] [--top 12] [--json out.json]"); process.exit(1); }
const H = Number(opt("horizons", 3));
const MIN_TRAIN = Number(opt("min-train", 4));
const MIN_RETURNED = Number(opt("min-returned", 0.75));
const TOP = Number(opt("top", 12));

// ---------- čtení ----------
function unzip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error("Neplatný ZIP.");
  const out = {};
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = buf.readUInt16LE(eocd + 10); i > 0; i -= 1) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32), offset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    const data = buf.subarray(start, start + size);
    out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.length > 1 || r[0] !== "");
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}
function readDays(path) {
  const buf = fs.readFileSync(path);
  if (buf.readUInt32LE(0) !== 0x04034b50) return parseCsv(buf.toString("utf8"));
  const files = unzip(buf);
  const name = Object.keys(files).find((n) => /^(statistiky-dny|mistenka-days).*\.csv$/.test(n));
  if (!name) throw new Error(`V ZIPu chybí CSV po dnech (má: ${Object.keys(files).join(", ")}).`);
  return parseCsv(files[name].toString("utf8"));
}

// ---------- denní řady ----------
const num = (v) => (v === "" || v === undefined || v === null ? null : Number(v));
const ADDITIVE = ["tickets", "returned", "with_catch", "catches", "weight_kg", "stocking_kg", "stocking_pieces", "stocking_events"];
const STATE = ["remaining_fish", "remaining_stocked", "temp_max_c", "temp_min_c", "wind_kmh", "gusts_kmh", "cloud_cover_pct", "precipitation_mm", "pressure_hpa", "weather_code", "daylight_min"];
const dayMs = 86400000;
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / dayMs);

function toSeries(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = r.revir_id || "vse";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return [...groups].map(([revir, list]) => {
    list.sort((a, b) => (a.date < b.date ? -1 : 1));
    const hasWindow = "window_from" in list[0];
    const cumulative = hasWindow && list.length > 1 && list.every((r) => r.window_from === list[0].window_from);
    if (hasWindow && !cumulative && !list.every((r) => r.window_from === r.date)) throw new Error("Export s oknem Měsíc nejde rozložit na dny – stáhněte ho s oknem Den nebo Celkem.");
    let prev = null;
    const days = list.map((r) => {
      const d = { revir, date: r.date, open: r.open === "1" };
      for (const k of ADDITIVE) d[k] = (num(r[k]) ?? 0) - (cumulative && prev ? num(prev[k]) ?? 0 : 0);
      for (const k of STATE) d[k] = num(r[k]);
      prev = r;
      return d;
    });
    for (let i = 1; i < days.length; i += 1) if (dayDiff(days[i - 1].date, days[i].date) !== 1) throw new Error(`Řada ${revir} není souvislá (${days[i - 1].date} → ${days[i].date}).`);
    return days;
  });
}

// ---------- cíle a features ----------
const TARGETS = {
  cpue: { label: "úlovky na místenku", unit: "ks", value: (d) => d.catches / d.returned, clip: (v) => Math.max(0, v) },
  success: { label: "úspěšnost (% místenek s úlovkem)", unit: "p. b.", value: (d) => (d.with_catch / d.returned) * 100, clip: (v) => Math.min(100, Math.max(0, v)) }
};
const usable = (d) => d.open && d.returned > 0 && d.returned >= MIN_RETURNED * d.tickets;
const tMean = (d) => (d && d.temp_max_c !== null && d.temp_min_c !== null ? (d.temp_max_c + d.temp_min_c) / 2 : null);
const delta = (a, b) => (a === null || b === null || a === undefined || b === undefined ? null : a - b);
const weekday = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();

const FEATURES = {
  h: (c) => c.h,
  lag: (c) => c.last,
  ewma: (c) => c.ewma,
  weekend: (c) => ([0, 6].includes(weekday(c.T.date)) ? 1 : 0),
  seasonDay: (c) => Math.log1p(dayDiff(c.firstOpen, c.T.date)),
  stockShare: (c) => (c.O.remaining_stocked ? c.O.remaining_fish / c.O.remaining_stocked : null),
  sinceStock: (c) => (c.lastStock === null ? null : Math.log1p(dayDiff(c.lastStock, c.T.date))),
  tMean: (c) => tMean(c.T),
  tDelta: (c) => delta(tMean(c.T), tMean(c.prevT)),
  pressure: (c) => c.T.pressure_hpa,
  pDelta: (c) => delta(c.T.pressure_hpa, c.prevT?.pressure_hpa),
  wind: (c) => c.T.wind_kmh,
  rain: (c) => (c.T.precipitation_mm === null ? null : Math.log1p(c.T.precipitation_mm)),
  cloud: (c) => c.T.cloud_cover_pct,
  load: (c) => c.T.tickets
};
const WEATHER = ["tMean", "tDelta", "pressure", "pDelta", "wind", "rain", "cloud"];
const FEATURE_SETS = {
  "lag": ["h", "lag", "ewma"],
  "lag+kalendář": ["h", "lag", "ewma", "weekend", "seasonDay"],
  "lag+zásoba": ["h", "lag", "ewma", "stockShare", "sinceStock"],
  "počasí": WEATHER,
  "tlak+déšť": ["pDelta", "pressure", "rain"],
  "lag+počasí": ["h", "lag", "ewma", ...WEATHER],
  "zásoba+počasí": ["stockShare", "sinceStock", ...WEATHER],
  "vše": ["h", "lag", "ewma", "weekend", "seasonDay", "stockShare", "sinceStock", ...WEATHER],
  // Počet místenek na cílový den je předem známý jen zčásti (kupují se i v den lovu) – únik informace, jen pro srovnání.
  "vše+obsazenost*": ["h", "lag", "ewma", "weekend", "seasonDay", "stockShare", "sinceStock", ...WEATHER, "load"]
};

// Vzorek = (den predikce O, cílový den T = O + h). Lagy jen z dnů ≤ O, které už mají výsledek.
function samples(series, targetKey) {
  const target = TARGETS[targetKey];
  const out = [];
  for (const days of series) {
    const firstOpen = days.find((d) => d.open)?.date;
    if (!firstOpen) continue;
    for (let o = 0; o < days.length; o += 1) {
      const known = days.slice(0, o + 1).filter(usable);
      if (!known.length) continue;
      let ewma = target.value(known[0]);
      for (const d of known.slice(1)) ewma = 0.5 * ewma + 0.5 * target.value(d);
      for (let h = 1; h <= H && o + h < days.length; h += 1) {
        const T = days[o + h];
        if (!usable(T)) continue;
        const stocked = days.slice(0, o + h + 1).filter((d) => d.stocking_events > 0);
        const c = { h, O: days[o], T, prevT: days[o + h - 1], firstOpen, last: target.value(known.at(-1)), ewma, lastStock: stocked.length ? stocked.at(-1).date : null };
        out.push({ origin: days[o].date, date: T.date, revir: T.revir, h, y: target.value(T), weight: Math.sqrt(T.returned), ctx: c,
          f: Object.fromEntries(Object.entries(FEATURES).map(([k, fn]) => [k, fn(c)])) });
      }
    }
  }
  return out;
}

// ---------- modely ----------
const wMean = (ys, ws) => ys.reduce((s, y, i) => s + y * ws[i], 0) / ws.reduce((s, w) => s + w, 0);
// Standardizace podle trénovacích dat; chybějící hodnota = průměr (po standardizaci 0).
function scaler(rows, keys) {
  const stats = keys.map((k) => {
    const vals = rows.map((r) => r.f[k]).filter((v) => v !== null && Number.isFinite(v));
    const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    const sd = vals.length > 1 ? Math.sqrt(vals.reduce((a, v) => a + (v - mean) ** 2, 0) / (vals.length - 1)) : 0;
    return { mean, sd: sd > 1e-9 ? sd : 1 };
  });
  return (r) => keys.map((k, j) => (r.f[k] === null || !Number.isFinite(r.f[k]) ? 0 : (r.f[k] - stats[j].mean) / stats[j].sd));
}
function solve(A, b) {
  const n = b.length, M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c += 1) {
    let p = c;
    for (let r = c + 1; r < n; r += 1) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) continue;
    for (let r = 0; r < n; r += 1) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k += 1) M[r][k] -= f * M[c][k]; }
  }
  return M.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}
// Ridge (vážená), průnik nepenalizovaný.
function ridge(train, keys, lambda) {
  const x = scaler(train, keys), X = train.map(x), ws = train.map((r) => r.weight), ys = train.map((r) => r.y);
  const yMean = wMean(ys, ws), k = keys.length;
  const xMean = Array.from({ length: k }, (_, j) => wMean(X.map((row) => row[j]), ws));
  const A = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => (i === j ? lambda : 0)));
  const b = Array(k).fill(0);
  X.forEach((row, n) => {
    const xc = row.map((v, j) => v - xMean[j]), yc = ys[n] - yMean;
    for (let i = 0; i < k; i += 1) { b[i] += ws[n] * xc[i] * yc; for (let j = 0; j < k; j += 1) A[i][j] += ws[n] * xc[i] * xc[j]; }
  });
  const beta = solve(A, b);
  const predict = (r) => yMean + x(r).reduce((s, v, j) => s + beta[j] * (v - xMean[j]), 0);
  return { predict, beta: Object.fromEntries(keys.map((key, j) => [key, beta[j]])) };
}
// Regresní strom (vážený CART), hloubka `depth`, list aspoň `minLeaf` vzorků.
function tree(train, keys, ys, depth, minLeaf = 2) {
  const ws = train.map((r) => r.weight);
  const fit = (idx, d) => {
    const leaf = wMean(idx.map((i) => ys[i]), idx.map((i) => ws[i]));
    if (d === 0 || idx.length < 2 * minLeaf) return { leaf };
    let best = null;
    const sse = (ids) => { const m = wMean(ids.map((i) => ys[i]), ids.map((i) => ws[i])); return ids.reduce((s, i) => s + ws[i] * (ys[i] - m) ** 2, 0); };
    for (const key of keys) {
      const vals = [...new Set(idx.map((i) => train[i].f[key]).filter((v) => v !== null && Number.isFinite(v)))].sort((a, b) => a - b);
      for (let v = 0; v < vals.length - 1; v += 1) {
        const cut = (vals[v] + vals[v + 1]) / 2;
        const left = idx.filter((i) => train[i].f[key] !== null && train[i].f[key] <= cut), right = idx.filter((i) => !left.includes(i));
        if (left.length < minLeaf || right.length < minLeaf) continue;
        const score = sse(left) + sse(right);
        if (!best || score < best.score - 1e-12) best = { key, cut, score, left, right };
      }
    }
    if (!best || best.score >= sse(idx) - 1e-12) return { leaf };
    return { key: best.key, cut: best.cut, left: fit(best.left, d - 1), right: fit(best.right, d - 1) };
  };
  const root = fit(train.map((_, i) => i), depth);
  const predict = (r) => { let n = root; while (n.leaf === undefined) n = r.f[n.key] !== null && r.f[n.key] <= n.cut ? n.left : n.right; return n.leaf; };
  return { predict, root };
}
// Boosting pařezů (hloubka 1) nad základním modelem.
function boost(train, keys, base, rounds, rate) {
  const pred = train.map((r) => base(r)), stages = [];
  for (let m = 0; m < rounds; m += 1) {
    const stump = tree(train, keys, train.map((r, i) => r.y - pred[i]), 1);
    stages.push(stump);
    train.forEach((r, i) => { pred[i] += rate * stump.predict(r); });
  }
  return (r) => base(r) + rate * stages.reduce((s, st) => s + st.predict(r), 0);
}
const BASELINES = {
  "průměr": (train) => { const m = wMean(train.map((r) => r.y), train.map((r) => r.weight)); return () => m; },
  "poslední den": () => (r) => r.ctx.last,
  "EWMA": () => (r) => r.ctx.ewma
};
const MODELS = {
  "LR λ=1": (train, keys) => ridge(train, keys, 1).predict,
  "LR λ=10": (train, keys) => ridge(train, keys, 10).predict,
  "strom h2": (train, keys) => tree(train, keys, train.map((r) => r.y), 2).predict,
  "LR+strom": (train, keys) => { const lr = ridge(train, keys, 10).predict; const t = tree(train, keys, train.map((r) => r.y - lr(r)), 2); return (r) => lr(r) + 0.5 * t.predict(r); },
  "GB pařezy": (train, keys) => { const m = wMean(train.map((r) => r.y), train.map((r) => r.weight)); return boost(train, keys, () => m, 30, 0.1); },
  "LR+GB": (train, keys) => boost(train, keys, ridge(train, keys, 10).predict, 15, 0.1)
};

// ---------- backtest ----------
function backtest(all, targetKey) {
  const clip = TARGETS[targetKey].clip;
  const combos = [
    ...Object.keys(BASELINES).map((m) => ({ model: m, set: "—", make: (train) => BASELINES[m](train) })),
    ...Object.entries(FEATURE_SETS).flatMap(([set, keys]) => Object.keys(MODELS).map((m) => ({ model: m, set, make: (train) => MODELS[m](train, keys) })))
  ].map((c) => ({ ...c, errors: [] }));
  const origins = [...new Set(all.map((s) => s.origin))].sort();
  let folds = 0;
  for (const origin of origins) {
    const train = all.filter((s) => s.date <= origin);
    const trainDays = new Set(train.map((s) => `${s.revir}|${s.date}`)).size;
    const test = all.filter((s) => s.origin === origin);
    if (trainDays < MIN_TRAIN || !test.length || train.length < 3) continue;
    folds += 1;
    for (const c of combos) {
      const predict = c.make(train);
      for (const s of test) c.errors.push({ h: s.h, date: s.date, origin, y: s.y, p: clip(predict(s)) });
    }
  }
  const mae = (es) => (es.length ? es.reduce((a, e) => a + Math.abs(e.p - e.y), 0) / es.length : null);
  const persistence = mae(combos.find((c) => c.model === "poslední den").errors);
  const results = combos.map((c) => ({
    model: c.model, set: c.set, n: c.errors.length, mae: mae(c.errors),
    byH: Array.from({ length: H }, (_, i) => ({ n: c.errors.filter((e) => e.h === i + 1).length, mae: mae(c.errors.filter((e) => e.h === i + 1)) })),
    skill: persistence ? 1 - mae(c.errors) / persistence : null, errors: c.errors
  })).sort((a, b) => a.mae - b.mae);
  return { folds, results };
}

// ---------- výstup ----------
const fmt = (v, d = 2) => (v === null || v === undefined ? "–" : v.toFixed(d).replace(".", ","));
const pad = (s, n) => String(s).padEnd(n);
const series = toSeries(readDays(file));
const allDays = series.flat();
const targetDays = allDays.filter(usable);
console.log(`Data: ${allDays.length} dní (${series.length} ${series.length === 1 ? "řada" : "řady/revíry"}), otevřeno ${allDays.filter((d) => d.open).length}, s výsledkem ${targetDays.length} (odevzdáno ≥ ${MIN_RETURNED * 100} % místenek).`);
for (const d of allDays.filter((x) => x.open)) {
  console.log(`  ${d.date}  místenek ${pad(d.tickets, 3)} odevzdáno ${pad(d.returned, 3)} úlovků ${pad(d.catches, 4)} ${usable(d) ? `cpue ${fmt(TARGETS.cpue.value(d))}  úspěšnost ${fmt(TARGETS.success.value(d), 0)} %` : "(nekompletní – není cíl)"}`);
}
const report = {};
for (const key of Object.keys(TARGETS)) {
  const all = samples(series, key);
  const { folds, results } = backtest(all, key);
  report[key] = { folds, results: results.map(({ errors, ...r }) => ({ ...r, errors })) };
  const target = TARGETS[key];
  console.log(`\n== ${target.label} – MAE v ${target.unit} (nižší = lepší), dovednost vůči „poslední den“ ==`);
  if (!folds) { console.log(`  Málo dat: potřeba aspoň ${MIN_TRAIN} dní s výsledkem před prvním dnem predikce.`); continue; }
  const base = results[0].byH.map((b, i) => `h${i + 1} n=${b.n}`).join(", ");
  console.log(`  ${folds} dní predikce, vzorků: ${base}`);
  console.log(`  ${pad("#", 3)}${pad("model", 14)}${pad("features", 18)}${Array.from({ length: H }, (_, i) => pad(`h${i + 1}`, 7)).join("")}${pad("celkem", 8)}dovednost`);
  const shown = results.slice(0, TOP);
  for (const r of results.filter((x) => x.set === "—" && !shown.includes(x))) shown.push(r);
  for (const r of shown) {
    console.log(`  ${pad(results.indexOf(r) + 1, 3)}${pad(r.model, 14)}${pad(r.set, 18)}${r.byH.map((b) => pad(fmt(b.mae), 7)).join("")}${pad(fmt(r.mae), 8)}${r.skill === null ? "–" : `${r.skill >= 0 ? "+" : ""}${fmt(r.skill * 100, 0)} %`}`);
  }
}
// Orientační směr vlivů: ridge na všech datech (standardizované koeficienty = změna cíle při +1 směrodatné odchylce).
for (const key of Object.keys(TARGETS)) {
  const all = samples(series, key);
  if (all.length < 5) continue;
  const { beta } = ridge(all, FEATURE_SETS["vše"], 10);
  const top = Object.entries(beta).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 6);
  console.log(`\nSměr vlivů (${TARGETS[key].label}, LR λ=10 na všech ${all.length} vzorcích, +1 sd): ${top.map(([k, v]) => `${k} ${v >= 0 ? "+" : ""}${fmt(v)}`).join(", ")}`);
}
const jsonPath = opt("json", null);
if (jsonPath) { fs.writeFileSync(jsonPath, JSON.stringify({ file, horizons: H, minTrain: MIN_TRAIN, minReturned: MIN_RETURNED, report }, null, 2)); console.log(`\nVýsledky: ${jsonPath}`); }
