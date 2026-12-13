"use strict";
// Počasí po dnech na revírech (PHP: includes/Weather.php). Zdroj: Open-Meteo (open-meteo.com, data CC BY 4.0, bez
// klíče) podle GPS revíru, denní hodnoty v místním čase (Europe/Prague). Úloha „weather“ nejvýš jednou za 3 hodiny:
//   1. naimportuje přiložený soubor config/weather/<revír>.json (dodaný s buildem; dny, které už v databázi jsou,
//      nepřepíše),
//   2. stáhne chybějící dny od začátku lovu (první vystavená místenka revíru, nejvýš 92 dní zpět) do dneška a znovu
//      dny, které ještě neskončily (final = 0), včetně předpovědi na 3 dny dopředu.
// Stahování vypne konfigurace weather.fetch = false (testy) – import souboru běží i tak.
const fs = require("node:fs");
const path = require("node:path");
const time = require("./time");

const API = "https://api.open-meteo.com/v1/forecast";
const DAILY = ["temperature_2m_max", "temperature_2m_min", "wind_speed_10m_max", "wind_gusts_10m_max", "wind_direction_10m_dominant",
  "cloud_cover_mean", "weather_code", "precipitation_sum", "pressure_msl_mean", "sunrise", "sunset"];
const MAX_BACK_DAYS = 92; // Open-Meteo forecast API drží zpětně nejvýš 92 dní
const INTERVAL_MS = 3 * 3600 * 1000;
const FORECAST_DAYS = 3; // předpověď na 3 dny dopředu (predikce úspěšnosti lovu); budoucí dny mají final = 0 a stahují se znovu
const COLUMNS = ["temp_max", "temp_min", "wind_kmh", "gusts_kmh", "wind_dir", "cloud_cover", "weather_code", "precipitation_mm", "pressure_hpa", "sunrise", "sunset"];

// Souřadnice revíru: GPS revíru, jinak prvního podrevíru s GPS.
function revirGps(revir) {
  const ok = (g) => g && Number.isFinite(Number(g.lat)) && Number.isFinite(Number(g.lon));
  if (ok(revir.gps)) return { lat: Number(revir.gps.lat), lon: Number(revir.gps.lon) };
  const sub = (revir.subdistrictList || []).find((s) => ok(s.gps));
  return sub ? { lat: Number(sub.gps.lat), lon: Number(sub.gps.lon) } : null;
}

// Slovní popis (stejný v PHP): obloha podle průměrné oblačnosti, jev podle kódu WMO, směr větru (odkud vane).
const SKY = [[20, "slunečno"], [50, "polojasno"], [85, "oblačno"], [Infinity, "zataženo"]];
function skyOf(cover) {
  if (cover === null || cover === undefined) return null;
  return SKY.find(([max]) => cover < max)[1];
}
function conditionsOf(code) {
  if (code === null || code === undefined) return null;
  if (code >= 95) return "bouřka";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "sníh";
  if (code === 66 || code === 67 || code === 56 || code === 57) return "mrznoucí déšť";
  if ((code >= 61 && code <= 65) || (code >= 80 && code <= 82)) return "déšť";
  if (code >= 51 && code <= 55) return "mrholení";
  if (code === 45 || code === 48) return "mlha";
  return null;
}
const DIRECTIONS = ["S", "SV", "V", "JV", "J", "JZ", "Z", "SZ"];
const directionOf = (deg) => (deg === null || deg === undefined ? null : DIRECTIONS[Math.round((((Number(deg) % 360) + 360) % 360) / 45) % 8]);

// Řádek tabulky → tvar API.
function shape(row) {
  if (!row) return null;
  return {
    date: row.date, final: Boolean(row.final), tempMax: row.temp_max, tempMin: row.temp_min, windKmh: row.wind_kmh, gustsKmh: row.gusts_kmh,
    windDir: row.wind_dir, wind: directionOf(row.wind_dir), cloudCover: row.cloud_cover, sky: skyOf(row.cloud_cover),
    weatherCode: row.weather_code, conditions: conditionsOf(row.weather_code), precipitationMm: row.precipitation_mm,
    pressureHpa: row.pressure_hpa, sunrise: row.sunrise, sunset: row.sunset
  };
}

function createWeather({ db, config, fetchImpl = globalThis.fetch }) {
  const configDir = () => path.dirname(config.source?.file || process.env.MISTENKA_CONFIG || path.join(__dirname, "..", "..", "..", "config", "organization.json"));
  const meta = (key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
  const setMeta = (key, value) => db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const hhmm = (v) => { const m = /(\d{2}):(\d{2})/.exec(String(v || "")); return m ? `${m[1]}:${m[2]}` : null; };

  function save(revirId, day, { source, replace }) {
    const today = time.pragueToday();
    const values = [num(day.tempMax), num(day.tempMin), num(day.windKmh), num(day.gustsKmh), num(day.windDir) === null ? null : Math.round(num(day.windDir)),
      num(day.cloudCover) === null ? null : Math.round(num(day.cloudCover)), num(day.weatherCode), num(day.precipitationMm), num(day.pressureHpa), hhmm(day.sunrise), hhmm(day.sunset)];
    const final = day.date < today ? 1 : 0;
    const sql = `INSERT INTO weather_days (revir_id, date, ${COLUMNS.join(", ")}, final, source, fetched_at) VALUES (?, ?, ${COLUMNS.map(() => "?").join(", ")}, ?, ?, ?)
      ON CONFLICT (revir_id, date) DO ${replace ? `UPDATE SET ${COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ")}, final = excluded.final, source = excluded.source, fetched_at = excluded.fetched_at` : "NOTHING"}`;
    return db.prepare(sql).run(revirId, day.date, ...values, final, source, time.now().toISOString()).changes;
  }

  // Přiložený soubor config/weather/<revír>.json: { revirId, source, days: [{ date, tempMax, tempMin, … }] }.
  function importFiles() {
    let imported = 0;
    for (const revir of config.reviry) {
      const file = path.join(configDir(), "weather", `${revir.id}.json`);
      if (!fs.existsSync(file)) continue;
      let doc;
      try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch (error) { console.error(`[počasí] ${file}: ${error.message}`); continue; }
      for (const day of Array.isArray(doc.days) ? doc.days : []) {
        if (time.isIsoDate(day?.date)) imported += save(revir.id, day, { source: String(doc.source || "file"), replace: false });
      }
    }
    return imported;
  }

  async function fetchRange(gps, from, to) {
    const url = `${API}?latitude=${gps.lat}&longitude=${gps.lon}&daily=${DAILY.join(",")}&timezone=Europe%2FPrague&start_date=${from}&end_date=${to}`;
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(15000), headers: { "User-Agent": "Mistenka (rybarske mistenky)" } });
    if (!response.ok) throw new Error(`Open-Meteo HTTP ${response.status}`);
    const d = (await response.json()).daily || {};
    return (d.time || []).map((date, i) => ({ date, tempMax: d.temperature_2m_max?.[i], tempMin: d.temperature_2m_min?.[i], windKmh: d.wind_speed_10m_max?.[i],
      gustsKmh: d.wind_gusts_10m_max?.[i], windDir: d.wind_direction_10m_dominant?.[i], cloudCover: d.cloud_cover_mean?.[i], weatherCode: d.weather_code?.[i],
      precipitationMm: d.precipitation_sum?.[i], pressureHpa: d.pressure_msl_mean?.[i], sunrise: d.sunrise?.[i], sunset: d.sunset?.[i] }));
  }

  // Úloha: import souboru, pak stažení chybějících a neukončených dnů (nejvýš jednou za 3 hodiny, force = hned).
  async function run({ force = false } = {}) {
    const imported = importFiles();
    if (config.weather?.fetch === false) return { imported, fetched: 0, skipped: "stahování vypnuto (weather.fetch)" };
    const last = Number(meta("weather_fetched_at") || 0);
    if (!force && Date.now() - last < INTERVAL_MS) return { imported, fetched: 0 };
    setMeta("weather_fetched_at", String(Date.now()));
    const today = time.pragueToday();
    const end = time.addDays(today, FORECAST_DAYS);
    const earliest = time.addDays(today, -MAX_BACK_DAYS + 1);
    let fetched = 0;
    const errors = [];
    for (const revir of config.reviry) {
      const gps = revirGps(revir);
      if (!gps) continue;
      const first = db.prepare("SELECT MIN(fishing_date) AS d FROM tickets WHERE status = 'issued' AND revir_id = ?").get(revir.id).d;
      const from = !first || first > today ? today : first < earliest ? earliest : first;
      const have = new Set(db.prepare("SELECT date FROM weather_days WHERE revir_id = ? AND date BETWEEN ? AND ? AND final = 1").all(revir.id, from, today).map((r) => r.date));
      let missing = null;
      for (let date = from; date <= end; date = time.addDays(date, 1)) if (!have.has(date)) { missing = date; break; }
      if (!missing) continue;
      try {
        for (const day of await fetchRange(gps, missing, end)) if (!have.has(day.date)) fetched += save(revir.id, day, { source: "open-meteo", replace: true }) ? 1 : 0;
      } catch (error) { errors.push(`${revir.id}: ${error.message}`); }
    }
    return { imported, fetched, ...(errors.length ? { errors } : {}) };
  }

  // Počasí revíru pro dny from–to (bez revíru = první revír s daty v pořadí konfigurace): date → tvar API.
  function byDate(revirId, from, to) {
    const ids = revirId ? [revirId] : config.reviry.map((r) => r.id);
    const out = new Map();
    for (const id of ids) {
      for (const row of db.prepare("SELECT * FROM weather_days WHERE revir_id = ? AND date BETWEEN ? AND ? ORDER BY date").all(id, from, to)) {
        if (!out.has(row.date)) out.set(row.date, shape(row));
      }
    }
    return out;
  }

  return { run, importFiles, byDate };
}

module.exports = { createWeather, revirGps, skyOf, conditionsOf, directionOf };
