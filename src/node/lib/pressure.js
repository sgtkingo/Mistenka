"use strict";
// Rybářský tlak vůči obvyklému (PHP: includes/Pressure.php). Obsazenost dne = vystavené místenky / místa revírů
// otevřených ten den (sezona revíru nebo celé MO, bez mimořádného uzavření; podrevíry v prodeji, jinak revír; současné
// kapacity). Obvyklá obsazenost = místenky / místa za 30 dní před dnem (bez něj), nejdřív od první vystavené místenky
// (kratší historie = tolik dní, kolik je). Rybářský tlak = obsazenost dne / obvyklá: 1 = jako obvykle, 1,5 = o polovinu
// víc rybářů, než bývá. Obvyklý počet rybářů = obvyklá obsazenost × místa toho dne. Za období = průměr denních tlaků.
const time = require("./time");

const BASELINE_DAYS = 30;
const capacityOf = (r) => ((r.saleSubdistricts || []).length ? r.saleSubdistricts.reduce((sum, s) => sum + (Number(s.dailyCapacity) || 0), 0) : Number(r.dailyCapacity) || 0);
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

function createPressure({ db, config }) {
  // Dny from–to (revír, nebo null = všechny): { date, open, tickets, capacity, pressure, expectedTickets }.
  function daily(revirId, from, to) {
    const calcFrom = time.addDays(from, -BASELINE_DAYS);
    const reviry = revirId ? config.reviry.filter((r) => r.id === revirId) : config.reviry;
    const seasons = db.prepare("SELECT revir_id, opens_on, closes_on FROM seasons WHERE deleted_at IS NULL").all();
    const closures = db.prepare("SELECT revir_id, date_from, date_to FROM closures WHERE deleted_at IS NULL AND date_to >= ? AND date_from <= ?").all(calcFrom, to);
    const applies = (row, id) => !row.revir_id || row.revir_id === id;
    const isOpen = (id, date) => !closures.some((c) => applies(c, id) && c.date_from <= date && date <= c.date_to)
      && seasons.some((s) => applies(s, id) && s.opens_on <= date && (!s.closes_on || date <= s.closes_on));
    const scope = "(? IS NULL OR revir_id = ?)";
    const first = db.prepare(`SELECT MIN(fishing_date) AS d FROM tickets WHERE status = 'issued' AND ${scope}`).get(revirId, revirId).d;
    const counts = new Map(db.prepare(`SELECT fishing_date, COUNT(*) AS n FROM tickets WHERE status = 'issued' AND fishing_date BETWEEN ? AND ? AND ${scope} GROUP BY fishing_date`)
      .all(calcFrom, to, revirId, revirId).map((r) => [r.fishing_date, r.n]));
    const all = [];
    for (let date = calcFrom; date <= to; date = time.addDays(date, 1)) {
      const open = reviry.filter((r) => isOpen(r.id, date));
      all.push({ date, open: open.length > 0, tickets: counts.get(date) || 0, capacity: open.reduce((sum, r) => sum + capacityOf(r), 0) });
    }
    const out = [];
    for (let i = BASELINE_DAYS; i < all.length; i += 1) {
      const d = all[i];
      let tickets = 0;
      let capacity = 0;
      for (let k = i - BASELINE_DAYS; k < i; k += 1) if (first && all[k].date >= first) { tickets += all[k].tickets; capacity += all[k].capacity; }
      const usual = capacity ? tickets / capacity : null; // obvyklá obsazenost
      const occupancy = d.capacity ? d.tickets / d.capacity : null;
      out.push({ date: d.date, open: d.open, tickets: d.tickets, capacity: d.capacity,
        pressure: occupancy !== null && usual ? round2(occupancy / usual) : null,
        expectedTickets: usual !== null && d.capacity ? round1(usual * d.capacity) : null });
    }
    return out;
  }
  // Průměr denních tlaků (dny, kdy jde spočítat): { pressure, pressureDays }.
  function average(days) {
    const values = days.map((d) => d.pressure).filter((v) => v !== null);
    return { pressure: values.length ? round2(values.reduce((a, b) => a + b, 0) / values.length) : null, pressureDays: values.length };
  }
  return { daily, average };
}

module.exports = { createPressure, BASELINE_DAYS };
