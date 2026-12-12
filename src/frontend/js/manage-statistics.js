// Manažerský portál – Statistiky v čase. Osa x je vždy po dnech. Rozsah (celá historie nebo sezona) určuje, z jakých
// dnů lze vybírat; pole Od–Do zobrazené dny v rámci rozsahu zúží. Okno (okenní funkce) určuje, za jakou dobu se hodnota
// každého dne počítá: den, klouzavých 30 dní, celkem od začátku. Grafy: úlovky + hmotnost (dvě osy), průměrná délka,
// rybářský tlak, úspěšnost; ve všech jsou vyznačená zarybnění. Data: GET /manage/stats/timeline (docs/API.md).
(function () {
  const { pagerFor, qs, qsa, esc, api, loadConfig, parseCzDate, formatCzDate, infoTip } = window.Mistenka;
  const charts = window.MistenkaCharts;
  // Okna: klíč, název, popis (do nápovědy pod přepínačem) a příklad podle posledního zobrazeného dne.
  const WINDOWS = [
    ["total", "Celkem", "každý den sčítá všechno od začátku historie až do toho dne (kumulativně). Křivka jen roste – strmější úsek znamená víc úlovků.",
      (p) => `bod ${formatCzDate(p.date)} zahrnuje vše od ${formatCzDate(p.windowFrom)}`],
    ["month", "Měsíc", "každý den shrnuje posledních 30 dní, které jím končí (klouzavě). Vyhlazuje výkyvy mezi dny a ukazuje trend.",
      (p) => `bod ${formatCzDate(p.date)} zahrnuje ${formatCzDate(p.windowFrom)} – ${formatCzDate(p.date)}`],
    ["day", "Den", "každý den počítá jen sám za sebe – přesný průběh den po dni. Průměry a podíly z pár místenek za den hodně kolísají.",
      (p) => `bod ${formatCzDate(p.date)} = jen ten den`]
  ];
  const TIPS = {
    range: "Z jakých dnů se vybírá. Celá historie = od první místenky nebo zarybnění do dneška. Sezona = od otevření do uzavření (probíhající do dneška); sezona revíru nastaví i filtr revíru.",
    days: "Které dny grafy a dlaždice ukazují. Lze jen zúžit v rámci zvoleného rozsahu – datum mimo něj se posune na jeho hranici.",
    species: "Druh filtruje úlovky, hmotnost, délku, úspěšnost a zarybnění. Místenky a rybářský tlak se počítají vždy za všechny rybáře.",
    window: "Za jakou dobu se počítá hodnota každého dne v grafech. Součty (úlovky, hmotnost) se sčítají za celé okno, průměry a podíly jsou vážené přes celé okno (ne průměr denních procent). Dlaždice nahoře okno nepoužívají – jsou vždy za všechny zobrazené dny."
  };
  const WEEKDAYS = ["ne", "po", "út", "st", "čt", "pá", "so"];

  const weekday = (iso) => WEEKDAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()];
  const num = (n, digits = 1) => (Math.round((Number(n) || 0) * 10 ** digits) / 10 ** digits).toLocaleString("cs-CZ", { maximumFractionDigits: digits });
  const kg = (n) => `${num(n, 2)} kg`;
  const pct = (n) => (n === null || n === undefined ? "—" : `${num(n)} %`);
  const cm = (n) => (n === null || n === undefined ? "—" : `${num(n)} cm`);
  const amount = (kgValue, pieces) => [kgValue ? kg(kgValue) : "", pieces ? `${pieces} ks` : ""].filter(Boolean).join(" · ");
  const dayCount = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;
  const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  let config = null;
  let seasons = [];
  // range: "all" | "season:<id>"; from/to: zvolené dny ("" = celý rozsah); bounds: hranice rozsahu (u historie ze serveru).
  const state = { range: "all", from: "", to: "", bounds: null, window: "month", revirId: "", species: "" };
  let request = 0;

  async function load() {
    config ||= await loadConfig();
    const panel = qs("#statisticsPanel");
    if (!qs("#statWindows")) {
      try { seasons = (await api("/manage/seasons")).seasons; } catch { seasons = []; }
      panel.innerHTML = `
        <div class="stat-controls">
          <div class="stat-field stat-field-wide"><label class="field-label" for="statRange">Rozsah${infoTip(TIPS.range)}</label>
            <select id="statRange"><option value="all">Celá historie</option>${seasons.map((x) => `<option value="season:${x.id}">${esc(`${x.name} · ${x.revirName} · ${formatCzDate(x.opensOn)} – ${x.closesOn ? formatCzDate(x.closesOn) : "probíhá"}`)}</option>`).join("")}</select></div>
          <div class="stat-field"><label class="field-label" for="statFrom">Zobrazené dny${infoTip(TIPS.days)}</label>
            <div class="stat-dates"><input id="statFrom" class="date-input" inputmode="numeric" maxlength="10" aria-label="Od"><span>–</span><input id="statTo" class="date-input" inputmode="numeric" maxlength="10" aria-label="Do"><button class="text-button" type="button" id="statFull" title="Zobrazit celý rozsah">Celý rozsah</button></div></div>
          <div class="stat-field"><label class="field-label" for="statRevir">Revír</label>
            <select id="statRevir"><option value="">Všechny revíry</option>${config.reviry.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("")}</select></div>
          <div class="stat-field"><label class="field-label" for="statSpecies">Druh${infoTip(TIPS.species)}</label>
            <select id="statSpecies"><option value="">Všechny druhy</option></select></div>
        </div>
        <div class="stat-window-row"><span class="field-label">Okno výpočtu${infoTip(TIPS.window)}</span><div class="tabs stat-windows" id="statWindows" role="tablist" aria-label="Okno výpočtu">${WINDOWS.map(([k, label]) => `<button type="button" class="tab" role="tab" data-window="${k}">${label}</button>`).join("")}</div></div>
        <p class="stat-window-help" id="statWindowHelp"></p>
        <p class="stat-date-note hidden" id="statDateNote" role="status"></p>
        <div id="statOut"><p class="muted">Načítám…</p></div>`;
      qsa("#statWindows .tab").forEach((b) => b.addEventListener("click", () => { state.window = b.dataset.window; markWindow(); refresh(); }));
      qs("#statRange").addEventListener("change", (e) => {
        state.range = e.target.value;
        // Nový rozsah = zobrazit ho celý; sezona revíru nastaví i filtr revíru (sezona celé MO filtr nemění).
        const season = seasonOfRange();
        state.bounds = season ? seasonBounds(season) : null;
        Object.assign(state, { from: "", to: "" });
        if (season?.revirId) { state.revirId = season.revirId; qs("#statRevir").value = season.revirId; }
        note("");
        refresh();
      });
      ["#statFrom", "#statTo"].forEach((id) => qs(id).addEventListener("change", readDates));
      qs("#statFull").addEventListener("click", () => { Object.assign(state, { from: "", to: "" }); note(""); refresh(); });
      qs("#statRevir").addEventListener("change", (e) => { state.revirId = e.target.value; refresh(); });
      qs("#statSpecies").addEventListener("change", (e) => { state.species = e.target.value; refresh(); });
      markWindow();
    }
    refresh();
  }
  const seasonOfRange = () => (state.range.startsWith("season:") ? seasons.find((x) => `season:${x.id}` === state.range) : null);
  // Sezona: od otevření do uzavření, probíhající do dneška (neotevřená = jen den otevření).
  function seasonBounds(season) {
    const today = todayIso();
    return { from: season.opensOn, to: season.closesOn || (today > season.opensOn ? today : season.opensOn) };
  }
  const note = (text) => { const el = qs("#statDateNote"); el.textContent = text; el.classList.toggle("hidden", !text); };
  // Ruční zadání dnů: neplatné vrátit, mimo rozsah posunout na hranici, prohozené prohodit.
  function readDates(event) {
    const input = event.target;
    const iso = parseCzDate(input.value.trim());
    const b = state.bounds;
    if (!iso) { input.value = formatCzDate(input.id === "statFrom" ? state.from || b?.from : state.to || b?.to); note("Zadejte datum ve tvaru den.měsíc.rok."); return; }
    let from = input.id === "statFrom" ? iso : parseCzDate(qs("#statFrom").value.trim()) || b?.from;
    let to = input.id === "statTo" ? iso : parseCzDate(qs("#statTo").value.trim()) || b?.to;
    const messages = [];
    if (b && (from < b.from || to > b.to || from > b.to || to < b.from)) {
      from = from < b.from ? b.from : from > b.to ? b.to : from;
      to = to > b.to ? b.to : to < b.from ? b.from : to;
      messages.push(`Dny jsou omezené rozsahem ${formatCzDate(b.from)} – ${formatCzDate(b.to)}.`);
    }
    if (from > to) { [from, to] = [to, from]; messages.push("Začátek byl po konci – data jsou prohozená."); }
    note(messages.join(" "));
    const whole = b && from === b.from && to === b.to; // celý rozsah = bez dat (u historie ho určí server)
    Object.assign(state, whole ? { from: "", to: "" } : { from, to });
    refresh();
  }
  // Pole dnů vždy ukazují skutečně zobrazené dny; kalendář nedovolí vybrat den mimo rozsah.
  function showDates(from, to) {
    const b = state.bounds;
    for (const [id, value] of [["#statFrom", from], ["#statTo", to]]) {
      const input = qs(id);
      input.value = formatCzDate(value);
      const native = input.parentNode.querySelector?.(".date-native");
      if (native && b) { native.min = b.from; native.max = b.to; }
    }
    qs("#statFull").disabled = !b || (from === b.from && to === b.to);
  }
  function markWindow() {
    qsa("#statWindows .tab").forEach((b) => { const on = b.dataset.window === state.window; b.classList.toggle("active", on); b.setAttribute("aria-selected", on); });
    windowHelp();
  }
  function windowHelp(example = null) {
    const [, label, text, sample] = WINDOWS.find(([k]) => k === state.window);
    qs("#statWindowHelp").innerHTML = `<b>${esc(label)}</b> – ${esc(text)}${example ? ` <span class="muted-inline">Např. ${esc(sample(example))}.</span>` : ""}`;
  }

  function query() {
    const q = { window: state.window, revirId: state.revirId, species: state.species };
    const b = state.bounds;
    if (state.from && state.to) Object.assign(q, { from: state.from, to: state.to });
    else if (b && seasonOfRange()) Object.assign(q, b); // celá sezona; celá historie = bez dat (server určí sám)
    return Object.fromEntries(Object.entries(q).filter(([, v]) => v));
  }

  async function refresh() {
    const out = qs("#statOut");
    const id = ++request;
    try {
      const data = await api("/manage/stats/timeline", { query: query() });
      if (id !== request) return; // mezitím jiný výběr
      if (!seasonOfRange()) state.bounds = data.history; // celá historie: hranice podle dat (i po změně revíru)
      showDates(data.from, data.to);
      windowHelp(data.points.at(-1));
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
    const windowText = (p) => (win === "day" ? "" : win === "month" ? `30 dní od ${formatCzDate(p.windowFrom)}` : `Od ${formatCzDate(p.windowFrom)} (${dayCount(p.windowFrom, p.date)} dní)`);
    const stockTip = (p) => (stockOf.get(p.date) || []).map((s) => `<br><i class="viz-swatch viz-swatch-stock"></i>Zarybnění: ${esc(s.species)} ${esc(amount(s.kg, s.pieces))}${data.revirId ? "" : ` <small>(${esc(s.revir)})</small>`}`).join("");
    const tipFor = (lines) => (i) => {
      const p = points[i];
      const head = `<b>${esc(labels[i].full)}</b>${windowText(p) ? `<br><small>${esc(windowText(p))}</small>` : ""}`;
      return `${head}${lines(p).map((l) => `<br>${l}`).join("")}${stockTip(p)}`;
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
      <h2 class="manage-h2 stat-h2">Souhrn za ${esc(formatCzDate(data.from))} – ${esc(formatCzDate(data.to))} <small class="muted-inline">${esc(`${data.revir}${speciesNote} · ${dayCount(data.from, data.to)} dní`)}</small></h2>
      <div class="kpi-grid stat-kpis">${tiles.map(([label, value, hint]) => `<div class="kpi"><small>${esc(label)}</small><b>${esc(value)}</b>${hint ? `<em>${esc(hint)}</em>` : ""}</div>`).join("")}</div>
      <h2 class="manage-h2 stat-h2">Vývoj v čase <small class="muted-inline">okno ${esc(windowName)}</small></h2>
      <div class="viz-root viz-stack">
        <div class="viz-card" data-chart="catches"></div>
        <div class="viz-card" data-chart="length"></div>
        <div class="viz-card" data-chart="pressure"></div>
        <div class="viz-card" data-chart="success"></div>
      </div>
      <p class="field-help">Najetím na graf uvidíte hodnoty dne a za jaké dny se počítají. Čárkovaná ryska ▼ = skutečné zarybnění${state.species ? " zvoleného druhu" : ""} (ne plán); v tooltipu je, co se nasadilo.</p>
      ${data.stocking.length ? `<h2 class="manage-h2">Zarybnění v období</h2><div id="statStocking"></div>` : ""}
      <details class="invite-box stat-table"><summary>Tabulka po dnech (hodnoty okna)</summary><div id="statTable"></div></details>`;

    const el = (name) => qs(`[data-chart="${name}"]`, out);
    const common = { labels, markers, labelGap: long ? 64 : 50 };
    const title = (text) => `${text}${speciesNote}${isDay ? "" : ` – okno ${windowName}`}`;
    charts.timeline(el("catches"), {
      ...common, title: title("Úlovky a hmotnost"), info: `Počet úlovků (modře, levá osa v ks) a jejich hmotnost (oranžově, pravá osa v kg) ${isDay ? "v daný den" : "sečtené za okno"}. Hmotnost jen z vyplněných nebo dopočtených hodnot.`,
      series: [{ name: "Úlovky (ks)", kind: isDay ? "bar" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.catches) },
        { name: "Hmotnost (kg)", kind: "line", axis: "right", color: "--series-2", values: points.map((p) => (isDay && !p.catches ? null : p.weightKg)) }],
      axes: { left: { unit: "ks", format: (v) => num(v, 0) }, right: { unit: "kg", format: (v) => num(v) } },
      tip: tipFor((p) => [`<i class="viz-swatch" style="background:var(--series-1)"></i>Úlovky: ${p.catches} ks`, `<i class="viz-swatch" style="background:var(--series-2)"></i>Hmotnost: ${kg(p.weightKg)}${p.weighed < p.catches ? ` <small>(${p.weighed} vážených)</small>` : ""}`]),
      emptyText: "V období nejsou žádné úlovky ani zarybnění."
    });
    charts.timeline(el("length"), {
      ...common, title: title(`Průměrná délka úlovku${state.species ? "" : " (všechny druhy)"}`), info: `Součet délek / počet úlovků ${isDay ? "v daný den" : "za okno"}.${state.species ? "" : " Míchá všechny druhy – pro smysluplné srovnání vyberte druh."}${sparse ? " U dlouhé řady po dnech jen body (z pár úlovků za den hodně kolísá) – pro trend zvolte okno Měsíc." : ""}`,
      series: [{ name: "Průměrná délka", kind: sparse ? "dots" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.avgLength) }],
      axes: { left: { unit: "cm", format: (v) => num(v, 0) } },
      tip: tipFor((p) => (p.catches ? [`Průměrná délka: ${cm(p.avgLength)}`, `Nejdelší: ${cm(p.maxLength)}`, `Úlovků: ${p.catches}`] : ["Bez úlovků"])),
      emptyText: "V období nejsou žádné úlovky."
    });
    const pressureMax = Math.max(100, ...points.map((p) => p.pressure || 0));
    charts.timeline(el("pressure"), {
      ...common, title: title("Rybářský tlak (obsazenost míst)"), info: `Vystavené místenky / místa na revírech otevřených ${isDay ? "v daný den" : "ve dnech okna"}, v %. 100 % = všechna místa obsazená. Zavřené dny (mimo sezonu, uzavření) místa nemají.`,
      series: [{ name: "Rybářský tlak", kind: isDay ? "bar" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.pressure) }],
      axes: { left: { unit: "%", format: (v) => num(v, 0), max: pressureMax === 100 ? 100 : undefined, ticks: pressureMax === 100 ? [0, 25, 50, 75, 100] : undefined } },
      tip: tipFor((p) => [`Rybářský tlak: ${pct(p.pressure)}`, p.capacity ? `Místenky: ${p.tickets} z ${p.capacity} míst` : `Místenky: ${p.tickets} · revír zavřený`]),
      emptyText: "V období nejsou žádné místenky."
    });
    charts.timeline(el("success"), {
      ...common, title: title("Úspěšnost (odevzdané místenky s úlovkem)"), info: `Podíl odevzdaných místenek s aspoň jedním úlovkem${state.species ? " zvoleného druhu" : ""} ${isDay ? "v daný den" : "za okno"}, v %. Neodevzdané místenky se nepočítají.${sparse ? " U dlouhé řady po dnech jen body – pro trend zvolte okno Měsíc." : ""}`,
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
        <tr><td data-label="Den"><b>${esc(label)}</b></td>${isDay ? "" : `<td data-label="Okno od">${esc(formatCzDate(p.windowFrom))}</td>`}<td data-label="Místenky">${p.tickets}</td><td data-label="Tlak">${esc(pct(p.pressure))}</td><td data-label="Odevzdané">${p.returned}</td><td data-label="Úspěšnost">${esc(pct(p.successRate))}</td>
        <td data-label="Úlovky">${p.catches}</td><td data-label="Hmotnost">${esc(kg(p.weightKg))}</td><td data-label="Ø délka">${esc(cm(p.avgLength))}</td><td data-label="Zarybnění">${p.stockingEvents ? esc(amount(p.stockingKg, p.stockingPieces) || `${p.stockingEvents}×`) : ""}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Žádná data.</p>';
    };
    drawTable();
  }

  window.MistenkaStatistics = { load };
})();
