// Manažerský portál – Statistiky v čase. Osa x je vždy po dnech; okno (okenní funkce dt) určuje, za jaké období
// se hodnota každého dne počítá: den, klouzavých 30 dní, od otevření sezony, celkem od začátku. Rozsah osy se volí
// zvlášť (celá historie, sezona, vlastní období). Grafy: úlovky + hmotnost (dvě osy), průměrná délka, rybářský tlak,
// úspěšnost; ve všech jsou vyznačená zarybnění. Data: GET /manage/stats/timeline (docs/API.md).
(function () {
  const { pagerFor, qs, qsa, esc, api, loadConfig, parseCzDate, formatCzDate } = window.Mistenka;
  const charts = window.MistenkaCharts;
  const WINDOWS = [
    ["total", "Celkem", "Každý den = součet od začátku historie do toho dne (kumulativně)."],
    ["season", "Sezona", "Každý den = od otevření sezony do toho dne; s novou sezonou začíná znovu, mimo sezonu bez hodnoty."],
    ["month", "Měsíc", "Každý den = klouzavých 30 dní do toho dne."],
    ["day", "Den", "Každý den = jen ten den."]
  ];
  const WEEKDAYS = ["ne", "po", "út", "st", "čt", "pá", "so"];

  const weekday = (iso) => WEEKDAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()];
  const num = (n, digits = 1) => (Math.round((Number(n) || 0) * 10 ** digits) / 10 ** digits).toLocaleString("cs-CZ", { maximumFractionDigits: digits });
  const kg = (n) => `${num(n, 2)} kg`;
  const pct = (n) => (n === null || n === undefined ? "—" : `${num(n)} %`);
  const cm = (n) => (n === null || n === undefined ? "—" : `${num(n)} cm`);
  const amount = (kgValue, pieces) => [kgValue ? kg(kgValue) : "", pieces ? `${pieces} ks` : ""].filter(Boolean).join(" · ");
  const dayCount = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;

  let config = null;
  let seasons = [];
  const state = { range: "all", from: "", to: "", window: "month", revirId: "", species: "" };
  let request = 0;

  async function load() {
    config ||= await loadConfig();
    const panel = qs("#statisticsPanel");
    if (!qs("#statWindows")) {
      try { seasons = (await api("/manage/seasons")).seasons; } catch { seasons = []; }
      const y = new Date().getFullYear();
      panel.innerHTML = `
        <div class="stat-filters">
          <select id="statRange" aria-label="Období"><option value="all">Celá historie</option>${seasons.map((x) => `<option value="season:${x.id}">${esc(`${x.name} · ${x.revirName} · ${formatCzDate(x.opensOn)} – ${x.closesOn ? formatCzDate(x.closesOn) : "probíhá"}`)}</option>`).join("")}<option value="custom">Vlastní období…</option></select>
          <form class="stat-custom hidden" id="statCustom" novalidate><input id="statFrom" class="date-input" inputmode="numeric" maxlength="10" value="1. 1. ${y}" aria-label="Od"><span>–</span><input id="statTo" class="date-input" inputmode="numeric" maxlength="10" value="31. 12. ${y}" aria-label="Do"><button class="secondary-button" type="submit">Zobrazit</button></form>
          <select id="statRevir" aria-label="Revír"><option value="">Všechny revíry</option>${config.reviry.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("")}</select>
          <select id="statSpecies" aria-label="Druh"><option value="">Všechny druhy</option></select>
        </div>
        <div class="stat-window-row"><span class="stats-label">Okno</span><div class="tabs stat-windows" id="statWindows" role="tablist" aria-label="Okno statistik">${WINDOWS.map(([k, label]) => `<button type="button" class="tab" role="tab" data-window="${k}">${label}</button>`).join("")}</div></div>
        <p class="field-help stat-window-help" id="statWindowHelp"></p>
        <div id="statOut"><p class="muted">Načítám…</p></div>`;
      qsa("#statWindows .tab").forEach((b) => b.addEventListener("click", () => { state.window = b.dataset.window; markWindow(); refresh(); }));
      qs("#statRange").addEventListener("change", (e) => {
        state.range = e.target.value;
        qs("#statCustom").classList.toggle("hidden", state.range !== "custom");
        // Sezona revíru → filtr revíru podle ní (sezona celé MO filtr nemění).
        const season = seasonOfRange();
        if (season?.revirId) { state.revirId = season.revirId; qs("#statRevir").value = season.revirId; }
        if (state.range !== "custom") refresh(); else readCustom(false);
      });
      qs("#statCustom").addEventListener("submit", (e) => { e.preventDefault(); readCustom(true); });
      qs("#statRevir").addEventListener("change", (e) => { state.revirId = e.target.value; refresh(); });
      qs("#statSpecies").addEventListener("change", (e) => { state.species = e.target.value; refresh(); });
      markWindow();
    }
    refresh();
  }
  const seasonOfRange = () => (state.range.startsWith("season:") ? seasons.find((x) => `season:${x.id}` === state.range) : null);
  function readCustom(show) {
    const from = parseCzDate(qs("#statFrom").value.trim());
    const to = parseCzDate(qs("#statTo").value.trim());
    if (!from || !to) { if (show) qs("#statOut").innerHTML = '<p class="status-error">Zadejte období od–do ve tvaru den.měsíc.rok.</p>'; return; }
    Object.assign(state, { from, to });
    refresh();
  }
  function markWindow() {
    qsa("#statWindows .tab").forEach((b) => { const on = b.dataset.window === state.window; b.classList.toggle("active", on); b.setAttribute("aria-selected", on); });
    qs("#statWindowHelp").textContent = WINDOWS.find(([k]) => k === state.window)[2];
  }

  function query() {
    const q = { window: state.window, revirId: state.revirId, species: state.species };
    const season = seasonOfRange();
    if (season) {
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      Object.assign(q, { from: season.opensOn, to: season.closesOn || (today > season.opensOn ? today : season.opensOn) });
    }
    if (state.range === "custom") Object.assign(q, { from: state.from, to: state.to });
    return Object.fromEntries(Object.entries(q).filter(([, v]) => v));
  }

  async function refresh() {
    const out = qs("#statOut");
    const id = ++request;
    try {
      const data = await api("/manage/stats/timeline", { query: query() });
      if (id !== request) return; // mezitím jiný výběr
      fillSpecies(data.speciesList);
      render(data);
    } catch (error) { if (id === request) out.innerHTML = `<p class="status-error">${esc(error.message)}</p>`; }
  }
  function fillSpecies(list) {
    const select = qs("#statSpecies");
    const all = [...new Set([...list, ...(state.species ? [state.species] : [])])].sort((a, b) => a.localeCompare(b, "cs"));
    select.innerHTML = `<option value="">Všechny druhy</option>${all.map((s) => `<option value="${esc(s)}"${s === state.species ? " selected" : ""}>${esc(s)}</option>`).join("")}`;
  }

  function render(data) {
    const out = qs("#statOut");
    const { points, window: win } = data;
    const n = points.length;
    const long = n > 400;
    // Osa po dnech: „3. 8.“, u víc než roku „3. 8. 26“; tooltip „po 3. 8. 2026“.
    const labels = points.map((p) => { const [y, m, d] = p.date.split("-"); return { short: `${Number(d)}. ${Number(m)}.${long ? ` ${y.slice(2)}` : ""}`, full: `${weekday(p.date)} ${formatCzDate(p.date)}` }; });
    const stockOf = new Map();
    for (const s of data.stocking) stockOf.set(s.date, [...(stockOf.get(s.date) || []), s]);
    const markers = points.map((p, index) => (stockOf.has(p.date) ? { index } : null)).filter(Boolean);
    const isDay = win === "day";
    const sparse = isDay && n > 62; // dlouhá denní řada: průměry a podíly jen jako body (z pár místenek za den kolísají)
    const windowText = (p) => (p.windowFrom === null ? "Mimo sezonu"
      : win === "day" ? "" : win === "month" ? `30 dní od ${formatCzDate(p.windowFrom)}` : win === "season" ? `Od otevření sezony ${formatCzDate(p.windowFrom)}` : `Od ${formatCzDate(p.windowFrom)} (${dayCount(p.windowFrom, p.date)} dní)`);
    const stockTip = (p) => (stockOf.get(p.date) || []).map((s) => `<br><i class="viz-swatch viz-swatch-stock"></i>Zarybnění: ${esc(s.species)} ${esc(amount(s.kg, s.pieces))}${data.revirId ? "" : ` <small>(${esc(s.revir)})</small>`}`).join("");
    const tipFor = (lines) => (i) => {
      const p = points[i];
      const head = `<b>${esc(labels[i].full)}</b>${windowText(p) ? `<br><small>${esc(windowText(p))}</small>` : ""}`;
      return `${head}${p.windowFrom === null ? "" : lines(p).map((l) => `<br>${l}`).join("")}${stockTip(p)}`;
    };
    const speciesNote = state.species ? ` · ${state.species}` : "";
    const windowName = WINDOWS.find(([k]) => k === win)[1].toLowerCase();

    const t = data.totals;
    const tiles = [
      ["Místenky", `${t.tickets}`, `Ø ${num(t.tickets / Math.max(1, t.openDays))} za otevřený den`],
      ["Rybářský tlak", pct(t.pressure), t.capacity ? `${t.tickets} z ${t.capacity} míst` : "revír zavřený"],
      [`Úlovky${speciesNote}`, `${t.catches} ks`, t.returned ? `Ø ${num(t.catches / t.returned)} na odevzdanou místenku` : ""],
      ["Hmotnost", kg(t.weightKg), t.weighed < t.catches ? `z ${t.weighed} vážených ks` : ""],
      ["Průměrná délka", cm(t.avgLength), t.maxLength ? `max. ${num(t.maxLength)} cm` : ""],
      ["Úspěšnost", pct(t.successRate), t.returned ? `${t.withCatch} z ${t.returned} odevzdaných s úlovkem` : "nic neodevzdáno"],
      ["Zarybnění", `${t.stockingEvents}×`, amount(t.stockingKg, t.stockingPieces)]
    ];
    out.innerHTML = `
      <p class="stat-meta">${esc(`${formatCzDate(data.from)} – ${formatCzDate(data.to)} · ${data.revir}${speciesNote}`)} · dlaždice za celé období, grafy s oknem <b>${esc(windowName)}</b></p>
      <div class="kpi-grid stat-kpis">${tiles.map(([label, value, hint]) => `<div class="kpi"><small>${esc(label)}</small><b>${esc(value)}</b>${hint ? `<em>${esc(hint)}</em>` : ""}</div>`).join("")}</div>
      <div class="viz-root viz-stack">
        <div class="viz-card" data-chart="catches"></div>
        <div class="viz-card" data-chart="length"></div>
        <div class="viz-card" data-chart="pressure"></div>
        <div class="viz-card" data-chart="success"></div>
      </div>
      <p class="field-help">Hmotnost jen z vyplněných nebo dopočtených hodnot. Průměry a podíly jsou vážené přes okno (např. úspěšnost = odevzdané místenky s úlovkem / odevzdané za celé okno). Rybářský tlak = vystavené místenky vůči místům na revírech otevřených v daný den (podle současných kapacit). Čárkovaná ryska ▼ = skutečné zarybnění${state.species ? " zvoleného druhu" : ""} (ne plán).</p>
      ${data.stocking.length ? `<h2 class="manage-h2">Zarybnění v období</h2><div id="statStocking"></div>` : ""}
      <details class="invite-box stat-table"><summary>Tabulka po dnech (hodnoty okna)</summary><div id="statTable"></div></details>`;

    const el = (name) => qs(`[data-chart="${name}"]`, out);
    const common = { labels, markers, labelGap: long ? 64 : 50 };
    const title = (text) => `${text}${speciesNote}${isDay ? "" : ` – okno ${windowName}`}`;
    charts.timeline(el("catches"), {
      ...common, title: title("Úlovky a hmotnost"),
      series: [{ name: "Úlovky (ks)", kind: isDay ? "bar" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.catches) },
        { name: "Hmotnost (kg)", kind: "line", axis: "right", color: "--series-2", values: points.map((p) => (isDay && !p.catches ? null : p.weightKg)) }],
      axes: { left: { unit: "ks", format: (v) => num(v, 0) }, right: { unit: "kg", format: (v) => num(v) } },
      tip: tipFor((p) => [`<i class="viz-swatch" style="background:var(--series-1)"></i>Úlovky: ${p.catches} ks`, `<i class="viz-swatch" style="background:var(--series-2)"></i>Hmotnost: ${kg(p.weightKg)}${p.weighed < p.catches ? ` <small>(${p.weighed} vážených)</small>` : ""}`]),
      emptyText: "V období nejsou žádné úlovky ani zarybnění."
    });
    charts.timeline(el("length"), {
      ...common, title: title(`Průměrná délka úlovku${state.species ? "" : " (všechny druhy)"}`),
      series: [{ name: "Průměrná délka", kind: sparse ? "dots" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.avgLength) }],
      axes: { left: { unit: "cm", format: (v) => num(v, 0) } },
      tip: tipFor((p) => (p.catches ? [`Průměrná délka: ${cm(p.avgLength)}`, `Nejdelší: ${cm(p.maxLength)}`, `Úlovků: ${p.catches}`] : ["Bez úlovků"])),
      emptyText: "V období nejsou žádné úlovky."
    });
    const pressureMax = Math.max(100, ...points.map((p) => p.pressure || 0));
    charts.timeline(el("pressure"), {
      ...common, title: title("Rybářský tlak (obsazenost míst)"),
      series: [{ name: "Rybářský tlak", kind: isDay ? "bar" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.pressure) }],
      axes: { left: { unit: "%", format: (v) => num(v, 0), max: pressureMax === 100 ? 100 : undefined, ticks: pressureMax === 100 ? [0, 25, 50, 75, 100] : undefined } },
      tip: tipFor((p) => [`Rybářský tlak: ${pct(p.pressure)}`, p.capacity ? `Místenky: ${p.tickets} z ${p.capacity} míst` : `Místenky: ${p.tickets} · revír zavřený`]),
      emptyText: "V období nejsou žádné místenky."
    });
    charts.timeline(el("success"), {
      ...common, title: title("Úspěšnost (odevzdané místenky s úlovkem)"),
      series: [{ name: "Úspěšnost", kind: sparse ? "dots" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.successRate) }],
      axes: { left: { unit: "%", format: (v) => num(v, 0), max: 100, ticks: [0, 25, 50, 75, 100] } },
      tip: tipFor((p) => (p.returned ? [`Úspěšnost: ${pct(p.successRate)}`, `S úlovkem ${p.withCatch} z ${p.returned} odevzdaných`, `Ø ${num(p.catches / p.returned)} úlovku na místenku`] : [p.tickets ? `Odevzdáno 0 z ${p.tickets} místenek` : "Bez místenek"])),
      emptyText: "V období nejsou žádné odevzdané místenky."
    });

    if (data.stocking.length) {
      const box = qs("#statStocking");
      const draw = () => {
        box.innerHTML = `<table class="data-table"><thead><tr><th>Datum</th><th>Revír</th><th>Druh</th><th>Kat.</th><th>Množství</th></tr></thead><tbody>${pagerFor(box, "Stránky zarybnění", draw).slice(data.stocking).map((s) => `
          <tr><td data-label="Datum">${esc(formatCzDate(s.date))}</td><td data-label="Revír">${esc(s.revir)}${s.subdistrict ? ` · ${esc(s.subdistrict)}` : ""}</td><td data-label="Druh"><b>${esc(s.species)}</b></td><td data-label="Kat.">${esc(s.ageClass || "")}</td><td data-label="Množství">${esc(amount(s.kg, s.pieces))}</td></tr>`).join("")}</tbody></table>`;
      };
      draw();
    }
    // Tabulkové zobrazení grafů: hodnoty okna ve dnech, kdy okno něco obsahuje (nejnovější nahoře).
    const rows = points.map((p, i) => ({ p, label: labels[i].full })).filter(({ p }) => p.tickets || p.catches || p.stockingEvents).reverse();
    const table = qs("#statTable");
    const drawTable = () => {
      table.innerHTML = rows.length ? `<table class="data-table"><thead><tr><th>Den</th>${isDay ? "" : "<th>Okno od</th>"}<th>Místenky</th><th>Tlak</th><th>Odevzdané</th><th>Úspěšnost</th><th>Úlovky</th><th>Hmotnost</th><th>Ø délka</th><th>Zarybnění ten den</th></tr></thead><tbody>${pagerFor(table, "Stránky tabulky statistik", drawTable).slice(rows).map(({ p, label }) => `
        <tr><td data-label="Den"><b>${esc(label)}</b></td>${isDay ? "" : `<td data-label="Okno od">${esc(p.windowFrom ? formatCzDate(p.windowFrom) : "mimo sezonu")}</td>`}<td data-label="Místenky">${p.tickets ?? "—"}</td><td data-label="Tlak">${esc(pct(p.pressure))}</td><td data-label="Odevzdané">${p.returned ?? "—"}</td><td data-label="Úspěšnost">${esc(pct(p.successRate))}</td>
        <td data-label="Úlovky">${p.catches ?? "—"}</td><td data-label="Hmotnost">${p.weightKg === null ? "—" : esc(kg(p.weightKg))}</td><td data-label="Ø délka">${esc(cm(p.avgLength))}</td><td data-label="Zarybnění">${p.stockingEvents ? esc(amount(p.stockingKg, p.stockingPieces) || `${p.stockingEvents}×`) : ""}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Žádná data.</p>';
    };
    drawTable();
  }

  window.MistenkaStatistics = { load };
})();
