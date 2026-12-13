"use strict";
// Zarybnění, přehledy a uzávěrky (B6). Smlouva v docs/API.md, sekce „Zarybnění a přehledy“.
const { transaction } = require("./db");
const time = require("./time");
const emails = require("./emails");
const { noticeRecipients } = require("./mail-accounts");
const { getRevir, subdistrictName } = require("./config");
const { ApiError } = require("./validate");

const iso = (date) => date.toISOString();
// Oznámení zarybnění odběratelům: odejde až po 15 minutách od posledního uložení (oprava nebo smazání překlepu ho
// zastaví) a jen u nasazení s datem nejvýš 14 dní zpět (dopsání staré evidence rybáře neobtěžuje).
const NEWS_DELAY_MINUTES = 15;
const NEWS_MAX_AGE_DAYS = 14;
// Věkové kategorie násady obecně pro všechny druhy: 0 (roček) až 4 (čtyřletá) – dřív K0–K4 jen pro kapra.
const AGE_CLASSES = ["plůdek", "0", "1", "2", "3", "4", "tržní", "generační", "jiné"];
// Starý zápis „K2“ (kapr) → „2“.
const normalizeAgeClass = (value) => { const v = String(value || "").trim(); return /^k[0-4]$/i.test(v) ? v.slice(1) : v; };

function createReports({ db, config, appUrl }) {
  const revirName = (id) => (id ? getRevir(config, id)?.name || id : "Všechny revíry");
  const audit = (actor, action, targetType, targetId, detail = null) => db.prepare("INSERT INTO audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .run(iso(time.now()), actor?.id ?? null, action, targetType, String(targetId), detail ? JSON.stringify(detail) : null);
  function validRevir(value, { required = false } = {}) {
    if (value === null || value === undefined || value === "") {
      if (required) throw new ApiError(400, "unknown_revir", "Vyberte revír.");
      return null;
    }
    if (!getRevir(config, String(value))) throw new ApiError(400, "unknown_revir", "Revír neexistuje.");
    return String(value);
  }
  function validRange(from, to) {
    if (!time.isIsoDate(String(from || "")) || !time.isIsoDate(String(to || ""))) throw new ApiError(400, "invalid_date", "Zadejte období od–do.");
    if (to < from) throw new ApiError(400, "invalid_date", "Konec období musí být po začátku.");
    return { from: String(from), to: String(to) };
  }
  // Kanonický název druhu podle pravidel revíru (stejně jako u úlovků).
  function speciesOf(revirId, value) {
    const revir = getRevir(config, revirId) || config.reviry[0];
    const rules = revir.fishRules;
    const key = String(value || "").trim().toLowerCase();
    const known = rules?.species.find((s) => s.id === key || s.name.toLowerCase() === key || (s.aliases || []).some((a) => a.toLowerCase() === key));
    if (known) return { id: known.id, name: known.name };
    if (!key || key.length > 60) throw new ApiError(400, "invalid_species", "Vyplňte druh ryby.");
    return { id: null, name: String(value).trim() };
  }
  const optionalNumber = (value, label, { int = false } = {}) => {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || (int && !Number.isInteger(n))) throw new ApiError(400, "invalid_number", `${label} musí být ${int ? "celé " : ""}číslo ≥ 0.`);
    return n;
  };

  // ---------- zarybnění ----------
  function stockingShape(s) {
    return {
      id: s.id, revirId: s.revir_id, revir: revirName(s.revir_id), subdistrict: s.subdistrict, date: s.date, planned: Boolean(s.planned),
      speciesId: s.species_id, species: s.species_name, ageClass: s.age_class, kg: s.kg, pieces: s.pieces, costHalere: s.cost_halere,
      supplier: s.supplier || "", note: s.note || "", createdAt: s.created_at, updatedAt: s.updated_at
    };
  }
  function listStocking({ year, revirId, planned } = {}) {
    const where = ["deleted_at IS NULL"];
    const params = [];
    if (year) { where.push("substr(date, 1, 4) = ?"); params.push(String(year)); }
    if (revirId) { where.push("revir_id = ?"); params.push(String(revirId)); }
    if (planned === "1" || planned === "0") { where.push("planned = ?"); params.push(Number(planned)); }
    return { stocking: db.prepare(`SELECT * FROM stocking_events WHERE ${where.join(" AND ")} ORDER BY date DESC, id DESC LIMIT 1000`).all(...params).map(stockingShape), ageClasses: AGE_CLASSES,
      newsletter: { subscribers: subscribers().length } };
  }
  function stockingInput(body) {
    const revirId = validRevir(body.revirId, { required: true });
    if (!time.isIsoDate(String(body.date || ""))) throw new ApiError(400, "invalid_date", "Zadejte datum (u plánu předpokládané).");
    const species = speciesOf(revirId, body.species);
    const ageClass = normalizeAgeClass(body.ageClass);
    if (ageClass.length > 30) throw new ApiError(400, "invalid_age_class", "Věková kategorie je příliš dlouhá.");
    const kg = optionalNumber(body.kg, "Hmotnost");
    const pieces = optionalNumber(body.pieces, "Počet kusů", { int: true });
    if (kg === null && pieces === null) throw new ApiError(400, "invalid_amount", "Zadejte hmotnost nebo počet kusů.");
    const costCzk = optionalNumber(body.costCzk, "Cena");
    const subdistrict = body.subdistrict === null || body.subdistrict === undefined || body.subdistrict === "" ? null : String(body.subdistrict);
    const revir = getRevir(config, revirId);
    if (subdistrict && Array.isArray(revir.subdistrictList) && !revir.subdistrictList.some((s) => String(s.number) === subdistrict)) throw new ApiError(400, "invalid_subdistrict", "Podrevír neexistuje.");
    return { revirId, date: String(body.date), species, ageClass: ageClass || null, kg, pieces, costHalere: costCzk === null ? null : Math.round(costCzk * 100), supplier: String(body.supplier || "").trim().slice(0, 120), note: String(body.note || "").trim().slice(0, 500), subdistrict, planned: body.planned === true ? 1 : 0 };
  }
  function saveStocking(actor, id, body = {}) {
    const v = stockingInput(body);
    return transaction(db, () => {
      const now = iso(time.now());
      let rowId = id;
      if (id) {
        if (!db.prepare("SELECT 1 FROM stocking_events WHERE id = ? AND deleted_at IS NULL").get(Number(id))) throw new ApiError(404, "not_found", "Záznam neexistuje.");
        db.prepare(`UPDATE stocking_events SET revir_id = ?, subdistrict = ?, date = ?, planned = ?, species_id = ?, species_name = ?, age_class = ?, kg = ?, pieces = ?, cost_halere = ?, supplier = ?, note = ?, updated_at = ? WHERE id = ?`)
          .run(v.revirId, v.subdistrict, v.date, v.planned, v.species.id, v.species.name, v.ageClass, v.kg, v.pieces, v.costHalere, v.supplier, v.note, now, Number(id));
      } else {
        rowId = Number(db.prepare(`INSERT INTO stocking_events (revir_id, subdistrict, date, planned, species_id, species_name, age_class, kg, pieces, cost_halere, supplier, note, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(v.revirId, v.subdistrict, v.date, v.planned, v.species.id, v.species.name, v.ageClass, v.kg, v.pieces, v.costHalere, v.supplier, v.note, actor.id, now, now).lastInsertRowid);
      }
      // Zapnuté informování rybářů: skutečné nasazení (ne plán) čeká na oznámení, dokud se jednou neodešle.
      const notify = !v.planned && config.stockingPolicy?.notifyAnglers === true && v.date >= time.addDays(time.pragueToday(), -NEWS_MAX_AGE_DAYS);
      db.prepare("UPDATE stocking_events SET notify_pending = ? WHERE id = ? AND notified_at IS NULL").run(notify ? 1 : 0, rowId);
      audit(actor, id ? "stocking_updated" : "stocking_created", "stocking", rowId, { planned: Boolean(v.planned), species: v.species.name });
      return { stocking: stockingShape(db.prepare("SELECT * FROM stocking_events WHERE id = ?").get(rowId)) };
    });
  }
  // Odběratelé novinek: účty s ověřeným e-mailem a zapnutým odběrem.
  const subscribers = () => db.prepare("SELECT email, newsletter_token FROM users WHERE newsletter_at IS NOT NULL AND email_verified_at IS NOT NULL AND newsletter_token IS NOT NULL ORDER BY id").all();
  // Plánovaná úloha: čekající nasazení jedním souhrnným e-mailem každému odběrateli.
  function notifyStocking() {
    const due = db.prepare("SELECT * FROM stocking_events WHERE notify_pending = 1 AND notified_at IS NULL AND deleted_at IS NULL AND planned = 0 ORDER BY date, id").all();
    if (!due.length) return { sent: 0 };
    const now = iso(time.now());
    // Informování mezitím vypnuto: čekající záznamy se zahodí (po zapnutí se staré neodešlou).
    if (config.stockingPolicy?.notifyAnglers !== true) {
      db.prepare("UPDATE stocking_events SET notify_pending = 0 WHERE notify_pending = 1").run();
      return { sent: 0, cancelled: due.length };
    }
    const cutoff = iso(new Date(time.now().getTime() - NEWS_DELAY_MINUTES * 60000));
    if (due.some((s) => s.updated_at > cutoff)) return { sent: 0, waiting: due.length }; // poslední úprava je čerstvá – počkat na všechny
    const items = due.map((s) => ({ date: s.date, revir: revirName(s.revir_id), subdistrict: s.subdistrict ? subdistrictName(getRevir(config, s.revir_id), s.subdistrict) : null, species: s.species_name, ageClass: s.age_class, kg: s.kg, pieces: s.pieces }));
    return transaction(db, () => {
      const list = subscribers();
      const insert = db.prepare("INSERT INTO email_outbox (ticket_id, kind, to_email, subject, body_html, body_text, created_at) VALUES (NULL, 'stocking_news', ?, ?, ?, ?, ?)");
      for (const s of list) {
        const mail = emails.stockingNews(config, { items, appUrl, unsubscribe: `${appUrl}/account.html#newsletter-off=${s.newsletter_token}` });
        insert.run(s.email, mail.subject, mail.html, mail.text, now);
      }
      for (const s of due) db.prepare("UPDATE stocking_events SET notify_pending = 0, notified_at = ? WHERE id = ?").run(now, s.id);
      audit(null, "stocking_news_sent", "stocking", due.map((s) => s.id).join(","), { records: due.length, recipients: list.length });
      return { sent: list.length, records: due.length };
    });
  }
  function deleteStocking(actor, id) {
    const result = db.prepare("UPDATE stocking_events SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").run(iso(time.now()), Number(id));
    if (!result.changes) throw new ApiError(404, "not_found", "Záznam neexistuje.");
    audit(actor, "stocking_deleted", "stocking", id);
    return { deleted: true };
  }
  // Rozpočet zarybnění na rok (pro revír nebo celou MO).
  function getBudget(year) {
    if (!/^\d{4}$/.test(String(year || ""))) throw new ApiError(400, "invalid_year", "Zadejte rok.");
    const rows = db.prepare("SELECT * FROM stocking_budgets WHERE year = ?").all(String(year));
    const spent = (revirId, planned) => db.prepare(`SELECT COALESCE(SUM(cost_halere), 0) AS s FROM stocking_events WHERE deleted_at IS NULL AND planned = ? AND substr(date, 1, 4) = ? AND (? IS NULL OR revir_id = ?)`).get(planned, String(year), revirId, revirId).s;
    const budgets = config.reviry.map((r) => {
      const row = rows.find((b) => b.revir_id === r.id);
      return { revirId: r.id, revir: r.name, amountHalere: row ? row.amount_halere : null, note: row?.note || "", spentHalere: spent(r.id, 0), plannedHalere: spent(r.id, 1), total: false };
    });
    // Celá MO = kontrolní součet revírů (nedá se nastavit samostatně).
    const amounts = budgets.filter((b) => b.amountHalere !== null);
    const sum = (key) => budgets.reduce((total, b) => total + b[key], 0);
    budgets.push({ revirId: null, revir: "Všechny revíry", amountHalere: amounts.length ? amounts.reduce((total, b) => total + b.amountHalere, 0) : null, note: "", spentHalere: sum("spentHalere"), plannedHalere: sum("plannedHalere"), total: true });
    return { year: String(year), budgets };
  }
  function setBudget(actor, body = {}) {
    const year = String(body.year || "");
    if (!/^\d{4}$/.test(year)) throw new ApiError(400, "invalid_year", "Zadejte rok.");
    const revirId = validRevir(body.revirId, { required: true }); // rozpočet MO je součtem revírů
    const amount = optionalNumber(body.amountCzk, "Rozpočet");
    const note = String(body.note || "").trim().slice(0, 300);
    transaction(db, () => {
      db.prepare("DELETE FROM stocking_budgets WHERE year = ? AND COALESCE(revir_id, '') = ?").run(year, revirId || "");
      if (amount !== null) db.prepare("INSERT INTO stocking_budgets (year, revir_id, amount_halere, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(year, revirId, Math.round(amount * 100), note || null, actor.id, iso(time.now()));
      audit(actor, "stocking_budget_set", "budget", `${year}:${revirId || "mo"}`, { amount });
    });
    return getBudget(year);
  }

  // ---------- přehledy ----------
  // Sezona přehledu: období od otevření do uzavření (neuzavřená do dneška), revír podle sezony.
  const seasonShape = (s) => ({ id: s.id, name: s.name, revirId: s.revir_id, revir: revirName(s.revir_id), opensOn: s.opens_on, closesOn: s.closes_on });
  function seasonRange(seasonId) {
    const season = db.prepare("SELECT * FROM seasons WHERE id = ? AND deleted_at IS NULL").get(Number(seasonId));
    if (!season) throw new ApiError(404, "not_found", "Sezona neexistuje.");
    const today = time.pragueToday();
    const end = season.closes_on || (today > season.opens_on ? today : season.opens_on);
    return { season, from: season.opens_on, to: end < season.opens_on ? season.opens_on : end, revirId: season.revir_id };
  }
  // Statistika za sezonu (seasonId), nebo za období (den lovu / den zarybnění v rozsahu, klidně přes více sezon),
  // volitelně jen revír. Vždy uvádí, ze kterých sezon přehled je.
  function stats({ from, to, revirId, seasonId } = {}) {
    let season = null;
    if (seasonId) ({ season, from, to, revirId } = seasonRange(seasonId));
    const range = validRange(from, to);
    const revir = validRevir(revirId);
    const seasons = db.prepare("SELECT * FROM seasons WHERE deleted_at IS NULL AND opens_on <= ? AND (closes_on IS NULL OR closes_on >= ?) AND (? IS NULL OR revir_id IS NULL OR revir_id = ?) ORDER BY opens_on, id")
      .all(range.to, range.from, revir, revir).map(seasonShape);
    const scope = "(? IS NULL OR revir_id = ?)";
    const tickets = db.prepare(`SELECT * FROM tickets WHERE fishing_date BETWEEN ? AND ? AND ${scope}`).all(range.from, range.to, revir, revir);
    const issued = tickets.filter((t) => t.status === "issued");
    const today = time.pragueToday();
    // Poslední den, kdy jde místenku ještě odevzdat (den lovu + lhůta revíru); po něm ji úloha uzavře jako neodevzdanou.
    const lastReturnDay = (t) => time.addDays(t.fishing_date, Number(getRevir(config, t.revir_id)?.lateReturnDays ?? 7));
    const open = issued.filter((t) => !t.returned_at && !t.closed_at && t.fishing_date < today && lastReturnDay(t) >= today);
    const summary = {
      sold: issued.length,
      returned: issued.filter((t) => t.returned_at).length,
      returnedLate: issued.filter((t) => t.returned_at && t.return_late).length,
      noCatch: issued.filter((t) => t.returned_at && t.no_catch).length,
      // Čeká na odevzdání (lhůta běží) vs. uzavřené po lhůtě jako neodevzdané.
      awaitingReturn: open.length,
      returnDeadline: open.length ? open.map(lastReturnDay).sort().at(-1) : null,
      unreturned: issued.filter((t) => !t.returned_at && t.fishing_date < today && !open.includes(t)).length,
      upcoming: issued.filter((t) => !t.returned_at && t.fishing_date >= today).length,
      seized: issued.filter((t) => t.seized_at).length,
      cancelled: tickets.filter((t) => t.status === "cancelled" && t.paid_at).length,
      vouchers: issued.filter((t) => t.voucher_code).length,
      revenueHalere: issued.filter((t) => t.paid_at).reduce((sum, t) => sum + t.amount_due_halere, 0),
      anglers: new Set(issued.map((t) => t.member_id)).size
    };
    const ids = issued.map((t) => t.id);
    const catches = ids.length ? db.prepare(`SELECT c.*, t.fishing_date, t.revir_id, t.subdistrict FROM catches c JOIN tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND t.fishing_date BETWEEN ? AND ? AND (? IS NULL OR t.revir_id = ?)`).all(range.from, range.to, revir, revir) : [];
    // Úlovky po druzích (počet, hmotnost, délky).
    const speciesRows = (list) => {
      const bySpecies = new Map();
      for (const c of list) {
        const s = bySpecies.get(c.species) || { species: c.species, count: 0, weightKg: 0, weighed: 0, estimated: 0, lengthSum: 0, maxLength: 0 };
        s.count += 1;
        s.lengthSum += c.length_cm;
        s.maxLength = Math.max(s.maxLength, c.length_cm);
        if (c.weight_kg) { s.weightKg += c.weight_kg; s.weighed += 1; if (c.weight_estimated) s.estimated += 1; }
        bySpecies.set(c.species, s);
      }
      return [...bySpecies.values()].map(({ lengthSum, ...s }) => ({ ...s, weightKg: Math.round(s.weightKg * 100) / 100, avgLength: Math.round((lengthSum / s.count) * 10) / 10 })).sort((a, b) => b.count - a.count);
    };
    const stockedMap = (list) => {
      const map = new Map();
      for (const s of list) {
        const row = map.get(s.species_name) || { species: s.species_name, pieces: 0, kg: 0, costHalere: 0 };
        row.pieces += s.pieces || 0;
        row.kg += s.kg || 0;
        row.costHalere += s.cost_halere || 0;
        map.set(s.species_name, row);
      }
      return map;
    };
    // Uloveno vs. nasazeno: podklad pro plán zarybnění.
    const balanceRows = (rows, stocked) => [...new Set([...rows.map((c) => c.species), ...stocked.keys()])].map((species) => {
      const caught = rows.find((c) => c.species === species);
      const st = stocked.get(species);
      return { species, caughtCount: caught?.count || 0, caughtKg: caught?.weightKg || 0, stockedPieces: st?.pieces || 0, stockedKg: Math.round((st?.kg || 0) * 100) / 100, balanceKg: Math.round(((st?.kg || 0) - (caught?.weightKg || 0)) * 100) / 100 };
    }).sort((a, b) => b.caughtKg - a.caughtKg || b.stockedKg - a.stockedKg);
    const catchRows = speciesRows(catches);
    const stocking = db.prepare(`SELECT * FROM stocking_events WHERE deleted_at IS NULL AND planned = 0 AND date BETWEEN ? AND ? AND ${scope}`).all(range.from, range.to, revir, revir);
    const stockedBySpecies = stockedMap(stocking);
    const balance = balanceRows(catchRows, stockedBySpecies);
    // Úlovky a bilance po podrevírech (jen když nějaké úlovky nebo zarybnění podrevír mají); null = celý revír.
    const groups = [];
    if (catches.some((c) => c.subdistrict) || stocking.some((s) => s.subdistrict)) {
      const keys = new Map();
      for (const item of [...catches, ...stocking]) keys.set(`${item.revir_id}|${item.subdistrict || ""}`, { revirId: item.revir_id, subdistrict: item.subdistrict || null });
      const order = (k) => config.reviry.findIndex((r) => r.id === k.revirId) * 1000 + (k.subdistrict === null ? 999 : Number(k.subdistrict) || 0);
      for (const key of [...keys.values()].sort((a, b) => order(a) - order(b))) {
        const same = (item) => item.revir_id === key.revirId && (item.subdistrict || null) === key.subdistrict;
        const rows = speciesRows(catches.filter(same));
        const sub = key.subdistrict ? subdistrictName(getRevir(config, key.revirId), key.subdistrict) : "celý revír";
        groups.push({ revirId: key.revirId, revir: revirName(key.revirId), subdistrict: key.subdistrict, label: revir ? sub : `${revirName(key.revirId)} – ${sub}`,
          catches: { total: rows.reduce((n, r) => n + r.count, 0), weightKg: Math.round(rows.reduce((n, r) => n + r.weightKg, 0) * 100) / 100, bySpecies: rows },
          balance: balanceRows(rows, stockedMap(stocking.filter(same))) });
      }
    }
    const months = new Map();
    const month = (date) => { const key = date.slice(0, 7); if (!months.has(key)) months.set(key, { month: key, tickets: 0, catches: 0, revenueHalere: 0, stockingHalere: 0 }); return months.get(key); };
    for (const t of issued) { const m = month(t.fishing_date); m.tickets += 1; if (t.paid_at) m.revenueHalere += t.amount_due_halere; }
    for (const c of catches) month(c.fishing_date).catches += 1;
    for (const s of stocking) month(s.date).stockingHalere += s.cost_halere || 0;
    return {
      season: season ? seasonShape(season) : null, seasons, groups,
      // Místenky na podrevír (revíry s podrevíry v prodeji): počet, tržby, úlovky.
      bySubdistrict: [...issued.filter((t) => t.subdistrict).reduce((map, t) => {
        const key = `${t.revir_id}|${t.subdistrict}`;
        const row = map.get(key) || { revirId: t.revir_id, revir: revirName(t.revir_id), number: t.subdistrict, label: subdistrictName(getRevir(config, t.revir_id), t.subdistrict), tickets: 0, revenueHalere: 0, catches: 0 };
        row.tickets += 1;
        if (t.paid_at) row.revenueHalere += t.amount_due_halere;
        row.catches += db.prepare("SELECT COUNT(*) AS n FROM catches WHERE ticket_id = ?").get(t.id).n;
        return map.set(key, row);
      }, new Map()).values()],
      ...range, revirId: revir, revir: revirName(revir), generatedAt: iso(time.now()), summary,
      catches: { total: catches.length, weightKg: Math.round(catchRows.reduce((sum, c) => sum + c.weightKg, 0) * 100) / 100, bySpecies: catchRows },
      stocking: { costHalere: [...stockedBySpecies.values()].reduce((sum, s) => sum + s.costHalere, 0), bySpecies: [...stockedBySpecies.values()].map((s) => ({ ...s, kg: Math.round(s.kg * 100) / 100 })) },
      balance,
      byMonth: [...months.values()].sort((a, b) => a.month.localeCompare(b.month))
    };
  }

  // ---------- statistiky v čase ----------
  // Okenní funkce po dnech: pro každý den období se hodnota počítá za okno, které v ten den končí –
  // day (jen ten den), month (klouzavých 30 dní), total (od začátku historie, kumulativně). Okno sahá i před začátek
  // období (sezonu vybírá období from/to). Součty se sčítají, podíly a průměry jsou vážené
  // přes okno: rybářský tlak = místenky / místa na otevřených revírech (stejně jako v komunitních statistikách),
  // úspěšnost = odevzdané místenky s úlovkem / odevzdané, průměrná délka = součet délek / počet úlovků.
  // Bez from/to = celá historie. Zarybnění (jen skutečná) jsou značky v den nasazení. Volitelně revír a druh.
  const WINDOWS = ["day", "month", "total"];
  const MAX_DAYS = 3700;
  const SUM_KEYS = ["capacity", "tickets", "returned", "withCatch", "catches", "weightKg", "weighed", "lengthSum"];
  const capacityOf = (r) => ((r.saleSubdistricts || []).length ? r.saleSubdistricts.reduce((sum, s) => sum + (Number(s.dailyCapacity) || 0), 0) : Number(r.dailyCapacity) || 0);
  const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  function timeline({ from, to, revirId, species, window: win } = {}) {
    const revir = validRevir(revirId);
    const kind = WINDOWS.includes(win) ? win : "day";
    const speciesName = String(species || "").trim().slice(0, 60) || null;
    const scope = "(? IS NULL OR revir_id = ?)";
    const today = time.pragueToday();
    const edge = (fn) => db.prepare(`SELECT ${fn}(d) AS d FROM (SELECT ${fn}(fishing_date) AS d FROM tickets WHERE status = 'issued' AND ${scope} UNION ALL SELECT ${fn}(date) AS d FROM stocking_events WHERE deleted_at IS NULL AND planned = 0 AND ${scope}) x`).get(revir, revir, revir, revir).d;
    // Rozsah historie (pro výběr dnů v portálu): od první místenky nebo zarybnění do dneška / posledního prodaného dne.
    const first = edge("MIN");
    const last = edge("MAX");
    const history = { from: first || today, to: last && last > today ? last : today };
    if (!from) from = history.from;
    if (!to) to = history.to;
    const range = validRange(from, to);
    if (daysBetween(range.from, range.to) + 1 > MAX_DAYS) throw new ApiError(400, "invalid_date", "Období může mít nejvýš 10 let.");
    // Sezony a uzavření (otevřené dny revírů pro rybářský tlak).
    const allSeasons = db.prepare("SELECT revir_id, opens_on, closes_on FROM seasons WHERE deleted_at IS NULL ORDER BY opens_on").all();
    const applies = (row, id) => !row.revir_id || row.revir_id === id;
    const covers = (s, date) => s.opens_on <= date && (!s.closes_on || date <= s.closes_on);
    // Začátek dat: okno prvního dne sahá před období.
    let start = range.from;
    if (kind === "month") start = time.addDays(range.from, -29);
    if (kind === "total" && first && first < start) start = first;
    const reviry = revir ? [getRevir(config, revir)] : config.reviry;
    const closures = db.prepare("SELECT revir_id, date_from, date_to FROM closures WHERE deleted_at IS NULL AND date_to >= ? AND date_from <= ?").all(start, range.to);
    const isOpen = (id, date) => !closures.some((c) => applies(c, id) && c.date_from <= date && date <= c.date_to) && allSeasons.some((s) => applies(s, id) && covers(s, date));
    // Denní řada od začátku dat do konce období.
    const days = [];
    const index = new Map();
    for (let date = start; date <= range.to; date = time.addDays(date, 1)) {
      const open = reviry.filter((r) => isOpen(r.id, date));
      index.set(date, days.length);
      days.push({ date, open: open.length > 0, capacity: open.reduce((sum, r) => sum + capacityOf(r), 0), tickets: 0, returned: 0, withCatch: 0, catches: 0, weightKg: 0, weighed: 0, lengthSum: 0, lengths: [], stockingKg: 0, stockingPieces: 0, stockingEvents: 0 });
    }
    for (const t of db.prepare(`SELECT fishing_date, returned_at FROM tickets WHERE status = 'issued' AND fishing_date BETWEEN ? AND ? AND ${scope}`).all(start, range.to, revir, revir)) {
      const d = days[index.get(t.fishing_date)];
      d.tickets += 1;
      if (t.returned_at) d.returned += 1;
    }
    const lucky = new Set(); // odevzdané místenky s aspoň jedním úlovkem (zvoleného druhu)
    for (const c of db.prepare(`SELECT c.ticket_id, c.length_cm, c.weight_kg, t.fishing_date, t.returned_at FROM catches c JOIN tickets t ON t.id = c.ticket_id
      WHERE t.status = 'issued' AND t.fishing_date BETWEEN ? AND ? AND (? IS NULL OR t.revir_id = ?) AND (? IS NULL OR c.species = ?)`).all(start, range.to, revir, revir, speciesName, speciesName)) {
      const d = days[index.get(c.fishing_date)];
      d.catches += 1;
      d.lengthSum += c.length_cm;
      d.lengths.push(c.length_cm);
      if (c.weight_kg) { d.weightKg += c.weight_kg; d.weighed += 1; }
      if (c.returned_at && !lucky.has(c.ticket_id)) { lucky.add(c.ticket_id); d.withCatch += 1; }
    }
    const stocking = db.prepare(`SELECT * FROM stocking_events WHERE deleted_at IS NULL AND planned = 0 AND date BETWEEN ? AND ? AND ${scope} AND (? IS NULL OR species_name = ?) ORDER BY date, id`)
      .all(range.from, range.to, revir, revir, speciesName, speciesName).map((s) => {
        const d = days[index.get(s.date)];
        d.stockingKg += s.kg || 0;
        d.stockingPieces += s.pieces || 0;
        d.stockingEvents += 1;
        return { date: s.date, revirId: s.revir_id, revir: revirName(s.revir_id), subdistrict: s.subdistrict ? subdistrictName(getRevir(config, s.revir_id), s.subdistrict) : null, species: s.species_name, ageClass: s.age_class, kg: s.kg, pieces: s.pieces };
      });
    // Zbývající ryby ze zarybnění (stav ke konci dne, okno se nepoužije): pro každý revír a druh nasazené kusy minus
    // ulovené kusy stejného druhu na stejném revíru, nejméně 0 – úlovek nad nasazené množství (ryba odjinud) stav nesníží
    // a nepřenese se na další zarybnění. Počítá se od začátku historie; zarybnění bez počtu kusů se nepočítá.
    const stockEvents = db.prepare(`SELECT revir_id, species_name, date, pieces FROM stocking_events WHERE deleted_at IS NULL AND planned = 0 AND pieces > 0 AND date <= ? AND ${scope} AND (? IS NULL OR species_name = ?)`)
      .all(range.to, revir, revir, speciesName, speciesName);
    const fishKey = (revirKey, name) => `${revirKey}|${name}`;
    const stockedKeys = new Set(stockEvents.map((x) => fishKey(x.revir_id, x.species_name)));
    const fishEvents = [
      ...stockEvents.map((x) => ({ date: x.date, key: fishKey(x.revir_id, x.species_name), pieces: x.pieces })),
      ...db.prepare("SELECT t.revir_id, c.species, t.fishing_date FROM catches c JOIN tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND t.fishing_date <= ? AND (? IS NULL OR t.revir_id = ?) AND (? IS NULL OR c.species = ?)")
        .all(range.to, revir, revir, speciesName, speciesName).map((c) => ({ date: c.fishing_date, key: fishKey(c.revir_id, c.species), pieces: -1 })).filter((x) => stockedKeys.has(x.key))
    ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : b.pieces - a.pieces)); // v den zarybnění napřed nasazení
    const fish = { stock: new Map(), next: 0, remaining: 0, stocked: 0, caught: 0 };
    const fishUntil = (date) => {
      while (fish.next < fishEvents.length && fishEvents[fish.next].date <= date) {
        const ev = fishEvents[fish.next++];
        const left = fish.stock.get(ev.key) || 0;
        if (ev.pieces > 0) { fish.stock.set(ev.key, left + ev.pieces); fish.remaining += ev.pieces; fish.stocked += ev.pieces; }
        else if (left > 0) { fish.stock.set(ev.key, left - 1); fish.remaining -= 1; fish.caught += 1; }
      }
      return { remaining: fish.remaining, remainingStocked: fish.stocked, remainingCaught: fish.caught };
    };
    // Prefixové součty: okno [s, i] = P[i + 1] − P[s].
    const prefix = Object.fromEntries(SUM_KEYS.map((k) => [k, [0]]));
    days.forEach((d) => SUM_KEYS.forEach((k) => prefix[k].push(prefix[k].at(-1) + d[k])));
    const round1 = (n) => Math.round(n * 10) / 10;
    const round2 = (n) => Math.round(n * 100) / 100;
    // Rozložení délek v okně: histogram přes seřazené různé délky (okno se posouvá jen dopředu – den přidat, den
    // odebrat), z něj minimum, kvartily (lineární interpolace jako v Excelu PERCENTIL.INC), medián a maximum.
    const distinct = [...new Set(days.flatMap((d) => d.lengths))].sort((a, b) => a - b);
    const slot = new Map(distinct.map((v, k) => [v, k]));
    const histogram = () => ({ counts: new Array(distinct.length).fill(0), n: 0, from: 0, to: -1 });
    const addDay = (h, k, sign) => { for (const v of days[k].lengths) h.counts[slot.get(v)] += sign; h.n += sign * days[k].lengths.length; };
    const moveTo = (h, s, i) => { if (h.to < h.from) { h.from = s; h.to = s - 1; } while (h.to < i) addDay(h, ++h.to, 1); while (h.from < s) addDay(h, h.from++, -1); };
    function lengthStats(h) {
      const n = h.n;
      if (!n) return { minLength: null, q1Length: null, medianLength: null, q3Length: null, maxLength: null };
      const ranks = [0];
      for (const q of [0.25, 0.5, 0.75]) ranks.push(Math.floor((n - 1) * q), Math.ceil((n - 1) * q));
      ranks.push(n - 1);
      const values = [];
      let seen = 0;
      for (let k = 0; k < distinct.length && values.length < ranks.length; k += 1) {
        if (!h.counts[k]) continue;
        seen += h.counts[k];
        while (values.length < ranks.length && ranks[values.length] < seen) values.push(distinct[k]);
      }
      const quantile = (j, q) => { const pos = (n - 1) * q; return round1(values[j] + (pos - Math.floor(pos)) * (values[j + 1] - values[j])); };
      return { minLength: values[0], q1Length: quantile(1, 0.25), medianLength: quantile(3, 0.5), q3Length: quantile(5, 0.75), maxLength: values[7] };
    }
    const points = [];
    const sliding = histogram();
    for (let i = index.get(range.from); i < days.length; i += 1) {
      const d = days[i];
      let s = i;
      if (kind === "month") s = Math.max(0, i - 29);
      if (kind === "total") s = 0;
      const raw = { stockingKg: round2(d.stockingKg), stockingPieces: d.stockingPieces, stockingEvents: d.stockingEvents, open: d.open };
      moveTo(sliding, s, i);
      points.push({ date: d.date, windowFrom: days[s].date, ...windowValues(s, i), ...lengthStats(sliding), ...raw, ...fishUntil(d.date) });
    }
    function windowValues(s, i) {
      const sum = Object.fromEntries(SUM_KEYS.map((k) => [k, prefix[k][i + 1] - prefix[k][s]]));
      const { lengthSum, ...rest } = sum;
      return { ...rest, weightKg: round2(sum.weightKg),
        pressure: sum.capacity ? round1((sum.tickets / sum.capacity) * 100) : null, successRate: sum.returned ? round1((sum.withCatch / sum.returned) * 100) : null, avgLength: sum.catches ? round1(lengthSum / sum.catches) : null };
    }
    // Souhrn za období (bez okna).
    const s0 = index.get(range.from);
    const span = days.slice(s0);
    const totals = { from: range.from, to: range.to, days: span.length, openDays: span.filter((d) => d.open).length, ...windowValues(s0, days.length - 1),
      ...(() => { const h = histogram(); moveTo(h, s0, days.length - 1); return lengthStats(h); })(),
      stockingKg: round2(span.reduce((n, d) => n + d.stockingKg, 0)), stockingPieces: span.reduce((n, d) => n + d.stockingPieces, 0), stockingEvents: stocking.length,
      ...fishUntil(range.to),
      remainingBySpecies: [...fish.stock].map(([key, left]) => { const [id, name] = key.split("|"); return { revirId: id, revir: revirName(id), species: name, remaining: left }; })
        .sort((a, b) => b.remaining - a.remaining || (a.species < b.species ? -1 : a.species > b.species ? 1 : 0)),
      stockingWithoutPieces: db.prepare(`SELECT COUNT(*) AS n FROM stocking_events WHERE deleted_at IS NULL AND planned = 0 AND (pieces IS NULL OR pieces <= 0) AND date <= ? AND ${scope} AND (? IS NULL OR species_name = ?)`).get(range.to, revir, revir, speciesName, speciesName).n };
    // Druhy pro výběr: z úlovků a zarybnění revíru (celá historie).
    const speciesList = [...new Set([
      ...db.prepare("SELECT DISTINCT c.species AS species_name FROM catches c JOIN tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND (? IS NULL OR t.revir_id = ?)").all(revir, revir),
      ...db.prepare(`SELECT DISTINCT species_name FROM stocking_events WHERE deleted_at IS NULL AND planned = 0 AND ${scope}`).all(revir, revir)
    ].map((r) => r.species_name))].sort();
    // Jednotlivé úlovky zobrazených dnů (rozptyl délek v grafu): [den, délka].
    const catchLengths = span.flatMap((d) => [...d.lengths].sort((a, b) => a - b).map((v) => [d.date, v]));
    return { ...range, window: kind, history, revirId: revir, revir: revirName(revir), species: speciesName, generatedAt: iso(time.now()), points, totals, stocking, catchLengths, speciesList };
  }

  // ---------- uzávěrky ----------
  const reportMeta = (r) => ({ id: r.id, name: r.name, kind: r.kind, seasonId: r.season_id, season: r.season_id ? db.prepare("SELECT name FROM seasons WHERE id = ?").get(r.season_id)?.name || null : null, revirId: r.revir_id, revir: revirName(r.revir_id), from: r.date_from, to: r.date_to, createdAt: r.created_at });
  function listReports() {
    return { reports: db.prepare("SELECT * FROM season_reports ORDER BY id DESC LIMIT 200").all().map(reportMeta) };
  }
  function getReport(id) {
    const row = db.prepare("SELECT * FROM season_reports WHERE id = ?").get(Number(id));
    if (!row) throw new ApiError(404, "not_found", "Uzávěrka neexistuje.");
    return { ...reportMeta(row), data: JSON.parse(row.data) };
  }
  function insertReport({ name, kind, seasonId = null, revirId, from, to, actor = null }) {
    const data = seasonId ? stats({ seasonId }) : stats({ from, to, revirId });
    const id = Number(db.prepare("INSERT INTO season_reports (name, kind, season_id, revir_id, date_from, date_to, data, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(name, kind, seasonId, revirId || null, from, to, JSON.stringify(data), actor?.id ?? null, iso(time.now())).lastInsertRowid);
    return { id, data };
  }
  // Ruční uzávěrka za sezonu (seasonId), nebo za libovolné období (from/to, klidně přes více sezon).
  function createReport(actor, body = {}) {
    const bound = body.seasonId ? seasonRange(body.seasonId) : null;
    const range = validRange(bound ? bound.from : body.from, bound ? bound.to : body.to);
    const revirId = validRevir(bound ? bound.revirId : body.revirId);
    const name = String(body.name || "").trim().slice(0, 120) || (bound ? `Uzávěrka – ${bound.season.name}` : `Uzávěrka ${range.from} – ${range.to}`);
    return transaction(db, () => {
      const { id } = insertReport({ name, kind: "manual", seasonId: bound ? bound.season.id : null, revirId, ...range, actor });
      audit(actor, "report_created", "report", id, { ...range, revirId, seasonId: bound ? bound.season.id : null });
      return getReport(id);
    });
  }
  // Plánovaná úloha: po skončení sezony (den po closesOn) vytvoří automatickou uzávěrku a pošle ji správci.
  const onReportHooks = [];
  function closeSeasons() {
    const today = time.pragueToday();
    // Uzávěrka je konečná až po lhůtě pro odevzdání posledního dne sezony (lateReturnDays revíru, u sezony MO nejdelší).
    const returnDays = (season) => Math.max(0, ...(season.revir_id ? [getRevir(config, season.revir_id)] : config.reviry).map((r) => Number(r?.lateReturnDays ?? 7)));
    const due = db.prepare("SELECT * FROM seasons WHERE deleted_at IS NULL AND closes_on IS NOT NULL AND closes_on < ? AND closed_report_at IS NULL").all(today)
      .filter((season) => time.addDays(season.closes_on, returnDays(season)) < today);
    const created = [];
    for (const season of due) {
      transaction(db, () => {
        const { id, data } = insertReport({ name: `Uzávěrka – ${season.name}`, kind: "season", seasonId: season.id, revirId: season.revir_id, from: season.opens_on, to: season.closes_on });
        db.prepare("UPDATE seasons SET closed_report_at = ? WHERE id = ?").run(iso(time.now()), season.id);
        audit(null, "season_report_created", "report", id, { seasonId: season.id });
        const recipients = noticeRecipients(db);
        if (recipients.length) {
          const mail = emails.seasonReport(config, { name: season.name, revir: revirName(season.revir_id), data, link: `${appUrl}/manage.html#reports/${id}` });
          for (const to of recipients) db.prepare("INSERT INTO email_outbox (ticket_id, kind, to_email, subject, body_html, body_text, created_at) VALUES (NULL, 'season_report', ?, ?, ?, ?, ?)").run(to, mail.subject, mail.html, mail.text, iso(time.now()));
        }
        created.push(id);
      });
    }
    for (const id of created) for (const hook of onReportHooks) { try { hook(getReport(id)); } catch (error) { console.error("[uzávěrka]", error.message); } }
    return { created: created.length };
  }
  const onSeasonReport = (fn) => onReportHooks.push(fn); // např. záloha po uzávěrce (B7)

  return { listStocking, saveStocking, deleteStocking, notifyStocking, getBudget, setBudget, stats, timeline, listReports, getReport, createReport, closeSeasons, onSeasonReport };
}

module.exports = { createReports, AGE_CLASSES };
