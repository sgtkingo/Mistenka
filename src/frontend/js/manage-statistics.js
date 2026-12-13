// Manažerský portál – Statistiky v čase. Osa x je vždy po dnech. Rozsah (celá historie nebo sezona) určuje, z jakých
// dnů lze vybírat; pole Od–Do zobrazené dny v rámci rozsahu zúží. Okno (okenní funkce) určuje, za jakou dobu se hodnota
// každého dne počítá: den, klouzavých 30 dní, celkem od začátku. Grafy: úlovky + hmotnost (dvě osy), průměrná délka,
// rybářský tlak, úspěšnost; ve všech jsou vyznačená zarybnění. Data: GET /manage/stats/timeline (docs/API.md).
(function () {
  const { pagerFor, qs, qsa, esc, api, loadConfig, parseCzDate, formatCzDate, infoTip, pressureLabel, PRESSURE_LEVELS } = window.Mistenka;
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
    weather: "Nad grafy malé ikony počasí každého dne (obloha nebo jev – déšť, sníh, mlha…), při dostatku místa i denní teplota. U dlouhého období se ikony proředí; podrobnosti dne jsou vždy v tooltipu. Data: Open-Meteo.",
    export: "Stáhne ZIP s kompletními daty zobrazených dnů a revíru pro další analýzy a predikční modely: dny.csv (den × revír: místenky, tlak, úlovky po druzích, délky, zarybnění, zbývající ryby, počasí), mistenky.csv (bez osobních údajů, rybář jako pseudonym), ulovky.csv (jednotlivé ryby) a CTIMNE.txt s popisem sloupců. Všechny druhy, okno se nepoužije. Formát pro strojové zpracování: čárka, desetinná tečka, data ISO, UTF-8.",
    top: "Za zobrazené dny a revír; druh filtruje úlovky. Nejvíc ryb = počet úlovků (při shodě hmotnost, pak nejdelší ryba). Největší ryba = nejdelší úlovek rybáře (při shodě hmotnost). Nejefektivnější = úlovků na vystavenou místenku, jen rybáři s aspoň 3 místenkami (jeden šťastný den nerozhoduje). Jméno je z poslední místenky rybáře v období, kód pod ním je pseudonym ze sloupce angler v exportu dat.",
    window: "Za jakou dobu se počítá hodnota každého dne v grafech. Součty (úlovky, hmotnost) se sčítají za celé okno, průměry a podíly jsou vážené přes celé okno (ne průměr denních procent). Dlaždice nahoře okno nepoužívají – jsou vždy za všechny zobrazené dny."
  };
  const WEEKDAYS = ["ne", "po", "út", "st", "čt", "pá", "so"];

  const weekday = (iso) => WEEKDAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()];
  const num = (n, digits = 1) => (Math.round((Number(n) || 0) * 10 ** digits) / 10 ** digits).toLocaleString("cs-CZ", { maximumFractionDigits: digits });
  const kg = (n) => `${num(n, 2)} kg`;
  const pct = (n) => (n === null || n === undefined ? "—" : `${num(n)} %`);
  const times = (n) => (n === null || n === undefined ? "—" : `${num(n, 2)}×`); // rybářský tlak vůči obvyklému
  const cm = (n) => (n === null || n === undefined ? "—" : `${num(n)} cm`);
  // Počasí dne (Open-Meteo): stručně do tabulky a podrobně do tooltipu; null = počasí ten den neznáme.
  const isVal = (v) => v !== null && v !== undefined;
  const WEATHER_SOURCE = '<p class="stat-source">Počasí: <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo.com</a> (CC BY 4.0)</p>';
  // Ikona dne: jev (bouřka, sníh, déšť, mrholení, mlha), jinak obloha podle průměrné oblačnosti.
  const CONDITION_ICONS = { "bouřka": "⛈️", "sníh": "🌨️", "mrznoucí déšť": "🌧️", "déšť": "🌧️", "mrholení": "🌦️", "mlha": "🌫️" };
  const SKY_ICONS = { "slunečno": "☀️", "polojasno": "🌤️", "oblačno": "⛅", "zataženo": "☁️" };
  const weatherIcon = (w) => CONDITION_ICONS[w.conditions] || SKY_ICONS[w.sky] || "·";
  const deg = (v) => (isVal(v) ? `${num(v)} °C` : "—");
  const skyText = (w) => [w.sky, w.conditions].filter(Boolean).join(", ");
  const weatherCell = (w) => {
    if (!w) return "—";
    const rest = [skyText(w), isVal(w.windKmh) ? `${w.wind ? `${w.wind} ` : ""}${num(w.windKmh, 0)} km/h` : ""].filter(Boolean).join(" · ");
    return `<span class="stat-weather"><b>${esc(`${isVal(w.tempMax) ? num(w.tempMax) : "—"} / ${deg(w.tempMin)}`)}</b>${rest ? `<small>${esc(rest)}</small>` : ""}</span>`;
  };
  const weatherLines = (w) => (w ? [
    `Počasí: den ${deg(w.tempMax)}, noc ${deg(w.tempMin)}${skyText(w) ? ` · ${esc(skyText(w))}` : ""}`,
    [isVal(w.windKmh) ? `Vítr ${w.wind ? `${w.wind} ` : ""}${num(w.windKmh, 0)} km/h${isVal(w.gustsKmh) ? `, nárazy ${num(w.gustsKmh, 0)}` : ""}` : "", isVal(w.precipitationMm) && w.precipitationMm > 0 ? `srážky ${num(w.precipitationMm)} mm` : "", isVal(w.pressureHpa) ? `${num(w.pressureHpa, 0)} hPa` : ""].filter(Boolean).join(" · "),
    w.sunrise && w.sunset ? `Slunce ${w.sunrise}–${w.sunset}` : ""
  ].filter(Boolean).map((l) => `<small>${l}</small>`) : []);
  const amount = (kgValue, pieces) => [kgValue ? kg(kgValue) : "", pieces ? `${pieces} ks` : ""].filter(Boolean).join(" · ");
  const dayCount = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;
  const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

  let config = null;
  let seasons = [];
  // range: "all" | "season:<id>"; from/to: zvolené dny ("" = celý rozsah); bounds: hranice rozsahu (u historie ze serveru).
  const WEATHER_KEY = "mistenkaStatWeather";
  const storedWeather = () => { try { return localStorage.getItem(WEATHER_KEY) === "1"; } catch { return false; } };
  const state = { range: "all", from: "", to: "", bounds: null, window: "month", revirId: "", species: "", weather: storedWeather() };
  const EXPORTS = [["days", "dny.csv"], ["tickets", "mistenky.csv"], ["catches", "ulovky.csv"]];
  let request = 0;
  let shown = null; // naposledy vykreslená data (pro export do PDF)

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
        <div class="stat-window-row"><span class="field-label">Okno výpočtu${infoTip(TIPS.window)}</span><div class="tabs stat-windows" id="statWindows" role="tablist" aria-label="Okno výpočtu">${WINDOWS.map(([k, label]) => `<button type="button" class="tab" role="tab" data-window="${k}">${label}</button>`).join("")}</div>
          <label class="stat-check" title="${esc(TIPS.weather)}"><input type="checkbox" id="statWeather"${state.weather ? " checked" : ""}> Počasí v grafech</label>
          <button class="secondary-button stat-pdf" type="button" id="statData" disabled title="${esc(TIPS.export)}">⤓ Data CSV</button>
          <button class="secondary-button stat-pdf" type="button" id="statPdf" disabled title="Souhrn, grafy a zarybnění tak, jak jsou nastavené, jako PDF">⤓ Stáhnout PDF</button></div>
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
      qs("#statPdf").addEventListener("click", exportPdf);
      qs("#statWeather").addEventListener("change", (e) => {
        state.weather = e.target.checked;
        try { localStorage.setItem(WEATHER_KEY, state.weather ? "1" : "0"); } catch { /* bez úložiště */ }
        if (shown) render(shown);
      });
      qs("#statData").addEventListener("click", exportData);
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
    qs("#statPdf").disabled = true;
    qs("#statData").disabled = true;
    try {
      const data = await api("/manage/stats/timeline", { query: query() });
      if (id !== request) return; // mezitím jiný výběr
      if (!seasonOfRange()) state.bounds = data.history; // celá historie: hranice podle dat (i po změně revíru)
      showDates(data.from, data.to);
      windowHelp(data.points.at(-1));
      fillSpecies(data.speciesList);
      render(data);
      shown = data;
      qs("#statData").disabled = false;
      qs("#statPdf").disabled = false;
    } catch (error) { if (id === request) out.innerHTML = `<p class="status-error">${esc(error.message)}</p>`; }
  }
  // Export dat: tři CSV ze serveru (zobrazené dny a revír, všechny druhy, bez okna) + popis sloupců v jednom ZIPu.
  async function exportData() {
    const data = shown;
    if (!data) return;
    const button = qs("#statData");
    const label = button.textContent;
    button.disabled = true;
    button.textContent = "Připravuji…";
    try {
      const base = (window.MISTENKA_ENV && window.MISTENKA_ENV.apiBase) || "/api";
      const files = [];
      for (const [kind, name] of EXPORTS) {
        const params = new URLSearchParams({ kind, from: data.from, to: data.to, ...(state.revirId ? { revirId: state.revirId } : {}) });
        const response = await fetch(`${base}/manage/stats/export.csv${base.includes("?") ? "&" : "?"}${params}`, { credentials: "same-origin" });
        if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `HTTP ${response.status}`);
        files.push({ name, data: new Uint8Array(await response.arrayBuffer()) });
      }
      files.push({ name: "CTIMNE.txt", data: readme(data) });
      const zip = await window.MistenkaZip.build(files);
      window.MistenkaPdf.download(zip, `mistenka-data-${data.from}_${data.to}${state.revirId ? `-${state.revirId}` : ""}.zip`);
    } catch (error) {
      window.Mistenka.showToast(`Data se nepodařilo stáhnout: ${error.message}`, "error");
    } finally {
      button.textContent = label;
      button.disabled = false;
    }
  }
  // Popis souborů a sloupců (přibalený do ZIPu); podrobně v docs/API.md → Export statistických dat.
  function readme(data) {
    return [
      "Místenka – statistická data",
      `Období: ${data.from} – ${data.to} · revír: ${data.revir} · vytvořeno ${new Date().toLocaleString("cs-CZ")}`,
      "",
      "Formát: CSV, UTF-8, oddělovač čárka, desetinná tečka, data YYYY-MM-DD, okamžiky ISO 8601 v UTC, 0/1 = ne/ano, prázdná buňka = neznámo.",
      "Spojení: ulovky.ticket_id = mistenky.ticket_id; mistenky a ulovky s dny přes date + revir_id.",
      "",
      "dny.csv – jeden řádek = den × revír (hodnoty dne, žádné okno)",
      "  weekday 1 = pondělí … 7 = neděle; open = revír ten den otevřený; capacity = místa; tickets = vystavené místenky;",
      "  expected_tickets = obvyklý počet místenek (obsazenost 30 dní před dnem × místa); pressure = rybářský tlak dne (tickets / expected_tickets);",
      "  returned, with_catch = odevzdané a z nich s úlovkem; catches, weight_kg, weighed = úlovky, jejich hmotnost a počet vážených;",
      "  *_length_cm = rozložení délek dne; stocking_* = skutečné zarybnění ten den; remaining_* = odhad zbývajících ryb ze zarybnění ke konci dne;",
      "  počasí: temp_max_c / temp_min_c (den / noc), wind_kmh, gusts_kmh, wind_dir_deg + wind_dir (odkud vane), cloud_cover_pct, weather_code (WMO),",
      "  sky, conditions, precipitation_mm, pressure_hpa, sunrise, sunset (místní čas), daylight_min, weather_final (0 = den ještě neskončil);",
      "  catches_<druh> = počet úlovků druhu ten den.",
      "",
      "mistenky.csv – jeden řádek = vystavená místenka, bez osobních údajů",
      "  angler = pseudonym rybáře (stejný rybář = stejný kód ve všech exportech; z kódu číslo legitimace zjistit nejde; prázdný u anonymizovaných místenek);",
      "  purchased_at = nákup, lead_days = kolik dní před lovem; returned_late, closed_unreturned, no_catch, seized, suspicious;",
      "  catches, weight_kg, weighed, max_length_cm, species (druhy oddělené |).",
      "",
      "ulovky.csv – jeden řádek = úlovek",
      "  angler (jako v mistenky.csv), species, length_cm, weight_kg, weight_estimated (1 = hmotnost dopočtená z délky), suspect (1 = odlehlé pozorování).",
      "",
      "Počasí: Open-Meteo.com, licence CC BY 4.0 (https://open-meteo.com/)."
    ].join("\r\n") + "\r\n";
  }
  function fillSpecies(list) {
    const select = qs("#statSpecies");
    const all = [...new Set([...list, ...(state.species ? [state.species] : [])])].sort((a, b) => a.localeCompare(b, "cs"));
    select.innerHTML = `<option value="">Všechny druhy</option>${all.map((s) => `<option value="${esc(s)}"${s === state.species ? " selected" : ""}>${esc(s)}</option>`).join("")}`;
  }

  // Osa po dnech: „3. 8.“, u víc než roku „3. 8. 26“; tooltip „po 3. 8. 2026“.
  function labelsOf(points) {
    const long = points.length > 400;
    return points.map((p) => { const [y, m, d] = p.date.split("-"); return { short: `${Number(d)}. ${Number(m)}.${long ? ` ${y.slice(2)}` : ""}`, full: `${weekday(p.date)} ${formatCzDate(p.date)}` }; });
  }
  const windowName = (win) => WINDOWS.find(([k]) => k === win)[1].toLowerCase();
  const speciesNote = () => (state.species ? ` · ${state.species}` : "");

  // Dlaždice souhrnu (na stránce i v PDF): název, hodnota, podtext.
  function tilesOf(data) {
    const t = data.totals;
    return [
      ["Místenky", `${t.tickets}`, `Ø ${num(t.tickets / Math.max(1, t.openDays))} za otevřený den`],
      ["Rybářský tlak", pressureLabel(t.pressure) || "—", t.pressure === null ? "nejde spočítat (málo dat)" : `${times(t.pressure)} obvyklého · průměr ${t.pressureDays} ${t.pressureDays === 1 ? "dne" : "dní"}`],
      [`Úlovky${speciesNote()}`, `${t.catches} ks`, t.returned ? `Ø ${num(t.catches / t.returned)} na odevzdanou místenku` : ""],
      ["Hmotnost", kg(t.weightKg), t.weighed < t.catches ? `z ${t.weighed} vážených ks` : ""],
      ["Průměrná délka", cm(t.avgLength), t.catches ? `medián ${num(t.medianLength)} · ${num(t.minLength)}–${num(t.maxLength)} cm` : ""],
      ["Úspěšnost", pct(t.successRate), t.returned ? `${t.withCatch} z ${t.returned} odevzdaných s úlovkem` : "nic neodevzdáno"],
      ["Zarybnění", `${t.stockingEvents}×`, amount(t.stockingKg, t.stockingPieces)],
      ["Zbývající ryby", `${t.remaining} ks`, t.remainingStocked ? `odhad k ${formatCzDate(data.to)} · z ${t.remainingStocked} nasazených ks` : "bez zarybnění s počtem kusů"]
    ];
  }

  // Nastavení čtyř grafů (key = místo na stránce); stejné pro stránku i PDF.
  function chartDefs(data) {
    const { points, window: win } = data;
    const n = points.length;
    const labels = labelsOf(points);
    const stockOf = new Map();
    for (const s of data.stocking) stockOf.set(s.date, [...(stockOf.get(s.date) || []), s]);
    const markers = points.map((p, index) => (stockOf.has(p.date) ? { index } : null)).filter(Boolean);
    const dayIndex = new Map(points.map((p, i) => [p.date, i]));
    const isDay = win === "day";
    const sparse = isDay && n > 62; // dlouhá denní řada: průměry a podíly jen jako body (z pár místenek za den kolísají)
    const windowText = (p) => (win === "day" ? "" : win === "month" ? `30 dní od ${formatCzDate(p.windowFrom)}` : `Od ${formatCzDate(p.windowFrom)} (${dayCount(p.windowFrom, p.date)} dní)`);
    const stockTip = (p) => (stockOf.get(p.date) || []).map((s) => `<br><i class="viz-swatch viz-swatch-stock"></i>Zarybnění: ${esc(s.species)} ${esc(amount(s.kg, s.pieces))}${data.revirId ? "" : ` <small>(${esc(s.revir)})</small>`}`).join("");
    const tipFor = (lines) => (i) => {
      const p = points[i];
      const head = `<b>${esc(labels[i].full)}</b>${windowText(p) ? `<br><small>${esc(windowText(p))}</small>` : ""}`;
      return `${head}${[...lines(p), ...weatherLines(p.weather)].map((l) => `<br>${l}`).join("")}${stockTip(p)}`;
    };
    const icons = state.weather ? points.map((p) => (p.weather ? { icon: weatherIcon(p.weather), text: isVal(p.weather.tempMax) ? `${Math.round(p.weather.tempMax)}°` : "" } : null)) : null;
    const common = { labels, markers, labelGap: n > 400 ? 64 : 50, icons };
    const pressureTop = Math.max(2, Math.ceil(Math.max(0, ...points.map((p) => p.pressure || 0)) * 2) / 2);
    const title = (text, bySpecies = true) => `${text}${bySpecies ? speciesNote() : ""}${isDay ? "" : ` – okno ${windowName(win)}`}`; // tlak druh nefiltruje
    return [
      { key: "catches", ...common, title: title("Úlovky a hmotnost"), info: `Počet úlovků (modře, levá osa v ks) a jejich hmotnost (oranžově, pravá osa v kg) ${isDay ? "v daný den" : "sečtené za okno"}. Hmotnost jen z vyplněných nebo dopočtených hodnot.`,
        series: [{ name: "Úlovky (ks)", kind: isDay ? "bar" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.catches) },
          { name: "Hmotnost (kg)", kind: "line", axis: "right", color: "--series-2", values: points.map((p) => (isDay && !p.catches ? null : p.weightKg)) }],
        axes: { left: { unit: "ks", format: (v) => num(v, 0) }, right: { unit: "kg", format: (v) => num(v) } },
        tip: tipFor((p) => [`<i class="viz-swatch" style="background:var(--series-1)"></i>Úlovky: ${p.catches} ks`, `<i class="viz-swatch" style="background:var(--series-2)"></i>Hmotnost: ${kg(p.weightKg)}${p.weighed < p.catches ? ` <small>(${p.weighed} vážených)</small>` : ""}`]),
        emptyText: "V období nejsou žádné úlovky ani zarybnění." },
      { key: "length", ...common, title: title(`Délka úlovků${state.species ? "" : " (všechny druhy)"}`),
        info: `${isDay
          ? `Krabicový graf za každý den: svislá čára = nejkratší až nejdelší úlovek, krabice = prostřední polovina úlovků (1.–3. kvartil), tmavá čárka = medián, kroužek = průměr.${n > 62 ? " U dlouhé řady jsou krabice jen čárky – pro trend zvolte okno Měsíc." : ""}`
          : "Body = jednotlivé úlovky v den lovu. Čáry = průměr a medián délky za okno, světlý pás = nejkratší až nejdelší úlovek okna."} Osa začíná u nejkratší délky, ne od nuly.${state.species ? "" : " Míchá všechny druhy – pro smysluplné srovnání vyberte druh."}`,
        series: isDay
          ? [{ name: "Délky úlovků", kind: "box", axis: "left", color: "--series-1", values: points.map((p) => (p.catches ? { min: p.minLength, q1: p.q1Length, median: p.medianLength, q3: p.q3Length, max: p.maxLength, mean: p.avgLength } : null)) }]
          : [{ name: "Min–max okna", kind: "band", axis: "left", color: "--series-1", values: points.map((p) => (p.catches ? { low: p.minLength, high: p.maxLength } : null)) },
            { name: "Jednotlivé úlovky", kind: "scatter", axis: "left", color: "--series-1", values: (data.catchLengths || []).map(([date, value]) => ({ index: dayIndex.get(date), value })).filter((x) => x.index !== undefined) },
            { name: "Průměr", kind: "line", axis: "left", color: "--series-1", values: points.map((p) => p.avgLength) },
            { name: "Medián", kind: "line", dash: true, axis: "left", color: "--series-2", values: points.map((p) => p.medianLength) }],
        axes: { left: { unit: "cm", format: (v) => num(v, 0), fit: true } },
        tip: tipFor((p) => (p.catches ? [`Medián: ${cm(p.medianLength)} · průměr ${cm(p.avgLength)}`, `Prostřední polovina: ${num(p.q1Length)}–${num(p.q3Length)} cm`, `Nejkratší–nejdelší: ${num(p.minLength)}–${num(p.maxLength)} cm`, `Úlovků: ${p.catches}`] : ["Bez úlovků"])),
        emptyText: "V období nejsou žádné úlovky." },
      { key: "pressure", ...common, title: title("Rybářský tlak (vůči obvyklému)", false),
        info: `Kolikrát víc nebo míň rybářů bylo, než bývá: obsazenost míst toho dne (místenky / místa otevřených revírů) vydělená obsazeností za 30 dní před ním (při kratší historii za tolik dní, kolik je). 1× = jako obvykle (čárkovaná čára), 1,5× = o polovinu víc. Slovně: pod 0,3× ani noha, do 0,8× slabší, do 1,2× obvyklý, do 1,6× silný, výš extrémní.${isDay ? "" : " Za okno je to průměr denních hodnot."} Zavřené dny a dny bez srovnání se nepočítají.`,
        series: [{ name: "Rybářský tlak", kind: isDay ? "bar" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.pressure) }],
        // Osa po hranicích slovních pásem (0,3 / 0,8 / 1,2 / 1,6) a horní mez aspoň 2× (po půlkách nad maximum).
        axes: { left: { unit: "×", format: (v) => num(v, 1), reference: { value: 1, label: "obvyklý tlak" }, max: pressureTop, ticks: [0, ...PRESSURE_LEVELS.slice(0, -1).map(([max]) => max), pressureTop],
          bands: PRESSURE_LEVELS.map(([max, , short], i) => ({ from: i ? PRESSURE_LEVELS[i - 1][0] : 0, to: Math.min(max, pressureTop), label: short, shade: i === 2 })) } },
        tip: tipFor((p) => [p.pressure === null ? "Rybářský tlak: —" : `Rybářský tlak: <b>${esc(pressureLabel(p.pressure))}</b> (${times(p.pressure)}${isDay ? "" : `, průměr ${p.pressureDays} dní`})`,
          p.dayPressure === null ? "Ten den bez srovnání (zavřeno nebo málo dat)" : isDay ? `Místenky: ${p.tickets}, obvykle ${num(p.expectedTickets)}` : `Ten den: ${esc(pressureLabel(p.dayPressure))} (${times(p.dayPressure)}) · obvykle ${num(p.expectedTickets)} místenek`]),
        emptyText: "V období nejsou žádné místenky." },
      { key: "success", ...common, title: title("Úspěšnost (odevzdané místenky s úlovkem)"), info: `Podíl odevzdaných místenek s aspoň jedním úlovkem${state.species ? " zvoleného druhu" : ""} ${isDay ? "v daný den" : "za okno"}, v %. Neodevzdané místenky se nepočítají.${sparse ? " U dlouhé řady po dnech jen body – pro trend zvolte okno Měsíc." : ""}`,
        series: [{ name: "Úspěšnost", kind: sparse ? "dots" : "line", axis: "left", color: "--series-1", values: points.map((p) => p.successRate) }],
        axes: { left: { unit: "%", format: (v) => num(v, 0), max: 100, ticks: [0, 25, 50, 75, 100] } },
        tip: tipFor((p) => (p.returned ? [`Úspěšnost: ${pct(p.successRate)}`, `S úlovkem ${p.withCatch} z ${p.returned} odevzdaných`, `Ø ${num(p.catches / p.returned)} úlovku na místenku`] : [p.tickets ? `Odevzdáno 0 z ${p.tickets} místenek` : "Bez místenek"])),
        emptyText: "V období nejsou žádné odevzdané místenky." },
      { key: "remaining", labels, markers, labelGap: common.labelGap, title: `Zbývající ryby ze zarybnění (odhad)${speciesNote()}`,
        info: `Odhad, kolik nasazených ryb ještě zbývá: nasazené kusy minus ulovené kusy stejného druhu na stejném revíru, od začátku evidence a nejméně 0 (úlovek navíc je ryba odjinud). Nepočítá s úhynem, predací, rozmnožováním ani rybami z doby před evidencí. Je to stav ke konci dne – okno výpočtu se nepoužije.${data.totals.stockingWithoutPieces ? ` Zarybnění bez počtu kusů (${data.totals.stockingWithoutPieces}×) se nepočítá.` : ""}`,
        series: [{ name: "Zbývající ryby", kind: "line", axis: "left", color: "--series-1", values: points.map((p) => p.remaining) }],
        axes: { left: { unit: "ks", format: (v) => num(v, 0) } },
        tip: (i) => { const p = points[i]; return `<b>${esc(labels[i].full)}</b><br>Zbývá: ${p.remaining} ks<br><small>Nasazeno celkem ${p.remainingStocked} ks · z nich uloveno ${p.remainingCaught} ks</small>${stockTip(p)}`; },
        emptyText: "Žádné zarybnění s počtem kusů." }
    ];
  }

  function render(data) {
    const out = qs("#statOut");
    const { points, window: win } = data;
    const isDay = win === "day";
    out.innerHTML = `
      <h2 class="manage-h2 stat-h2">Souhrn za ${esc(formatCzDate(data.from))} – ${esc(formatCzDate(data.to))} <small class="muted-inline">${esc(`${data.revir}${speciesNote()} · ${dayCount(data.from, data.to)} dní`)}</small></h2>
      <div class="kpi-grid stat-kpis">${tilesOf(data).map(([label, value, hint]) => `<div class="kpi"><small>${esc(label)}</small><b>${esc(value)}</b>${hint ? `<em>${esc(hint)}</em>` : ""}</div>`).join("")}</div>
      <h2 class="manage-h2 stat-h2">Vývoj v čase <small class="muted-inline">okno ${esc(windowName(win))}</small></h2>
      <div class="viz-root viz-stack">
        <div class="viz-card" data-chart="catches"></div>
        <div class="viz-card" data-chart="length"></div>
        <div class="viz-card" data-chart="pressure"></div>
        <div class="viz-card" data-chart="success"></div>
        <div class="viz-card" data-chart="remaining"></div>
      </div>
      <p class="field-help">Najetím na graf uvidíte hodnoty dne a za jaké dny se počítají. Čárkovaná ryska ▼ = skutečné zarybnění${state.species ? " zvoleného druhu" : ""} (ne plán); v tooltipu je, co se nasadilo.</p>
      ${data.stocking.length ? `<h2 class="manage-h2">Zarybnění v období</h2><div id="statStocking"></div>` : ""}
      ${remainingRows(data).length ? `<h2 class="manage-h2">Zbývající ryby podle druhu <small class="muted-inline">odhad k ${esc(formatCzDate(data.to))}</small></h2>
        <table class="data-table"><thead><tr><th>Revír</th><th>Druh</th><th>Zbývá</th></tr></thead><tbody>${remainingRows(data).map(([revir, species, left]) => `<tr><td data-label="Revír">${esc(revir)}</td><td data-label="Druh"><b>${esc(species)}</b></td><td data-label="Zbývá">${esc(left)}</td></tr>`).join("")}</tbody></table>` : ""}
      ${topBoards(data).some((b) => b.rows.length) ? `<h2 class="manage-h2">Nejúspěšnější rybáři${infoTip(TIPS.top)} <small class="muted-inline">${esc(`${data.revir}${speciesNote()}`)} · za zobrazené dny</small></h2>
        <div class="stat-top">${topBoards(data).map((b) => `<section class="stat-top-card"><h3>${esc(b.title)}</h3>${b.rows.length ? `<ol>${b.rows.map((r, i) => `<li><span class="stat-medal">${MEDALS[i]}</span><div class="stat-top-body"><div class="stat-top-line"><b class="stat-top-name">${esc(r.name)}</b><b class="stat-top-num">${esc(r.value)}</b></div><small class="stat-top-detail">${esc(r.detail)} · <span class="stat-code" title="Kód rybáře ve sloupci angler v exportu dat">${esc(r.angler)}</span></small></div></li>`).join("")}</ol>` : `<p class="muted">${esc(b.empty)}</p>`}</section>`).join("")}</div>` : ""}
      <details class="invite-box stat-table"><summary>Tabulka po dnech (hodnoty okna)</summary><div id="statTable"></div></details>`;
    for (const def of chartDefs(data)) charts.timeline(qs(`[data-chart="${def.key}"]`, out), def);

    if (data.stocking.length) {
      const box = qs("#statStocking");
      const draw = () => {
        box.innerHTML = `<table class="data-table"><thead><tr><th>Datum</th><th>Revír</th><th>Druh</th><th>Kat.</th><th>Množství</th></tr></thead><tbody>${pagerFor(box, "Stránky zarybnění", draw).slice(data.stocking).map((s) => `
          <tr><td data-label="Datum">${esc(formatCzDate(s.date))}</td><td data-label="Revír">${esc(s.revir)}${s.subdistrict ? ` · ${esc(s.subdistrict)}` : ""}</td><td data-label="Druh"><b>${esc(s.species)}</b></td><td data-label="Kat.">${esc(s.ageClass || "")}</td><td data-label="Množství">${esc(amount(s.kg, s.pieces))}</td></tr>`).join("")}</tbody></table>`;
      };
      draw();
    }
    // Tabulkové zobrazení grafů: hodnoty okna ve dnech, kdy okno něco obsahuje (nejnovější nahoře).
    const labels = labelsOf(points);
    const rows = points.map((p, i) => ({ p, label: labels[i].full })).filter(({ p }) => p.tickets || p.catches || p.stockingEvents).reverse();
    const table = qs("#statTable");
    const drawTable = () => {
      table.innerHTML = rows.length ? `<table class="data-table"><thead><tr><th>Den</th>${isDay ? "" : "<th>Okno od</th>"}<th>Místenky</th><th>Tlak</th><th>Odevzdané</th><th>Úspěšnost</th><th>Úlovky</th><th>Hmotnost</th><th>Ø délka</th><th>Medián</th><th>Min–max</th><th>Zarybnění ten den</th><th>Zbývá ryb</th><th>Počasí</th></tr></thead><tbody>${pagerFor(table, "Stránky tabulky statistik", drawTable).slice(rows).map(({ p, label }) => `
        <tr><td data-label="Den"><b>${esc(label)}</b></td>${isDay ? "" : `<td data-label="Okno od">${esc(formatCzDate(p.windowFrom))}</td>`}<td data-label="Místenky">${p.tickets}</td><td data-label="Tlak">${p.pressure === null ? "—" : `${esc(pressureLabel(p.pressure))} <small class="muted-inline">${esc(times(p.pressure))}</small>`}</td><td data-label="Odevzdané">${p.returned}</td><td data-label="Úspěšnost">${esc(pct(p.successRate))}</td>
        <td data-label="Úlovky">${p.catches}</td><td data-label="Hmotnost">${esc(kg(p.weightKg))}</td><td data-label="Ø délka">${esc(cm(p.avgLength))}</td><td data-label="Medián">${esc(cm(p.medianLength))}</td><td data-label="Min–max">${p.catches ? esc(`${num(p.minLength)}–${num(p.maxLength)} cm`) : "—"}</td><td data-label="Zarybnění">${p.stockingEvents ? esc(amount(p.stockingKg, p.stockingPieces) || `${p.stockingEvents}×`) : ""}</td><td data-label="Zbývá ryb">${p.remaining} ks</td><td data-label="Počasí">${weatherCell(p.weather)}</td></tr>`).join("")}</tbody></table>${points.some((p) => p.weather) ? WEATHER_SOURCE : ""}` : '<p class="muted">Žádná data.</p>';
    };
    drawTable();
  }

  // Nejúspěšnější rybáři: tři žebříčky (nejvíc ryb, největší ryba, nejefektivnější) – název, řádky { name, angler, value, detail }.
  const MEDALS = ["🥇", "🥈", "🥉"];
  const ticketsWord = (n) => (n === 1 ? "místenku" : n >= 2 && n <= 4 ? "místenky" : "místenek");
  function topBoards(data) {
    const t = data.topAnglers || {};
    const row = (a, value, detail) => ({ name: a.name, angler: a.angler, value, detail });
    return [
      { key: "catches", title: "Nejvíc ryb", empty: "Žádné úlovky.", rows: (t.mostCatches || []).map((a) => row(a, `${a.catches} ks`, [a.weightKg ? kg(a.weightKg) : "", `s úlovkem ${a.withCatch} z ${a.tickets}`].filter(Boolean).join(" · "))) },
      { key: "biggest", title: "Největší ryba", empty: "Žádné úlovky.", rows: (t.biggestFish || []).map((a) => row(a, cm(a.biggest.length), [a.biggest.species, a.biggest.weightKg ? kg(a.biggest.weightKg) : "", formatCzDate(a.biggest.date)].filter(Boolean).join(" · "))) },
      { key: "efficient", title: "Nejefektivnější", empty: `Nikdo s úlovkem nemá v období aspoň ${t.minTickets || 3} místenky.`, rows: (t.mostEfficient || []).map((a) => row(a, `Ø ${num(a.catchesPerTicket, 2)} ks`, `na místenku · ${a.catches} ks za ${a.tickets} ${ticketsWord(a.tickets)}`)) }
    ];
  }
  // Zbývající ryby podle revíru a druhu ke konci zobrazených dnů (jen nenulové): [revír, druh, „123 ks“].
  const remainingRows = (data) => (data.totals.remainingBySpecies || []).filter((x) => x.remaining > 0).map((x) => [x.revir, x.species, `${x.remaining} ks`]);

  // ---------- export do PDF ----------
  // Stejný obsah jako na stránce (souhrn, grafy, zarybnění) pro zobrazená data; grafy se pro PDF vykreslí mimo obrazovku
  // v pevné šířce, takže PDF vypadá stejně na mobilu i na širokém monitoru. Vše v prohlížeči (js/pdf.js).
  const MUTED = "#5f5e5a";
  const LINE = "#dedbd5";
  async function exportPdf() {
    const data = shown;
    if (!data) return;
    const button = qs("#statPdf");
    const label = button.textContent;
    Object.assign(button, { disabled: true, textContent: "Připravuji PDF…" });
    const stage = document.body.appendChild(Object.assign(document.createElement("div"), { className: "viz-root viz-stack stat-pdf-stage" }));
    stage.setAttribute("aria-hidden", "true");
    try {
      const pdf = window.MistenkaPdf;
      const org = config.organization?.name || "";
      const now = new Date();
      const doc = pdf.layout({ footer: `${org ? `${org} · ` : ""}Místenka · vytvořeno ${formatCzDate(todayIso())} ${now.toLocaleTimeString("cs-CZ", { hour: "2-digit", minute: "2-digit" })}` });

      // Hlavička: co je v PDF a jak je to nastavené.
      if (org) doc.text(org.toUpperCase(), { size: 8, weight: 700, color: "#1f6fd6", after: 2 });
      doc.text("Statistiky", { size: 22, weight: 700, after: 3 });
      doc.text(`${formatCzDate(data.from)} – ${formatCzDate(data.to)} · ${dayCount(data.from, data.to)} dní`, { size: 12, weight: 600, after: 4 });
      const range = qs("#statRange")?.selectedOptions[0]?.textContent || "Celá historie";
      doc.text(`Rozsah: ${range} · Revír: ${data.revir} · Druh: ${state.species || "všechny druhy"}`, { size: 9, color: MUTED, after: 1 });
      const [, windowLabel, windowText] = WINDOWS.find(([k]) => k === data.window);
      doc.text(`Okno výpočtu grafů: ${windowLabel} – ${windowText}`, { size: 9, color: MUTED, after: 12 });

      // Dlaždice po čtyřech.
      const cols = 4;
      const gap = 8;
      const tileW = (doc.width - gap * (cols - 1)) / cols;
      const tiles = tilesOf(data);
      for (let r = 0; r < tiles.length; r += cols) {
        const row = tiles.slice(r, r + cols);
        const hints = row.map(([, , hint]) => (hint ? doc.wrap(hint, 7.5, 400, tileW - 16) : []));
        const tileH = 42 + Math.max(0, ...hints.map((h) => h.length)) * 9.5;
        doc.ensure(tileH);
        row.forEach(([name, value], i) => {
          const x = doc.left + i * (tileW + gap);
          doc.roundRect(x, doc.y, tileW, tileH, 5, { fill: "#fbfbfa", stroke: LINE });
          doc.label(name.toUpperCase(), x + 8, doc.y + 8, { size: 7, color: MUTED });
          doc.label(value, x + 8, doc.y + 19, { size: 14, weight: 700 });
          hints[i].forEach((line, k) => doc.label(line, x + 8, doc.y + 38 + k * 9.5, { size: 7.5, color: MUTED }));
        });
        doc.y += tileH + gap;
      }

      // Grafy.
      doc.y += 8;
      doc.ensure(40);
      doc.text(`Vývoj v čase – okno ${windowName(data.window)}`, { size: 13, weight: 700, after: 8 });
      const css = getComputedStyle(stage);
      const color = (name) => css.getPropertyValue(name).trim();
      for (const def of chartDefs(data)) {
        const card = stage.appendChild(Object.assign(document.createElement("div"), { className: "viz-card" }));
        charts.timeline(card, def);
        await chartCard(doc, pdf, card.querySelector("svg"), def, color);
      }
      doc.text(`Čárkovaná ryska ▼ = skutečné zarybnění${state.species ? " zvoleného druhu" : ""} (ne plán).`, { size: 8, color: MUTED, after: 10 });

      if (data.stocking.length) pdfTable(doc, "Zarybnění v období", [["Datum", 0.14], ["Revír", 0.32], ["Druh", 0.22], ["Kat.", 0.08], ["Množství", 0.24]],
        data.stocking.map((s) => [formatCzDate(s.date), `${s.revir}${s.subdistrict ? ` · ${s.subdistrict}` : ""}`, s.species, s.ageClass || "", amount(s.kg, s.pieces)]), 2);
      for (const b of topBoards(data).filter((x) => x.rows.length)) {
        pdfTable(doc, `Nejúspěšnější rybáři – ${b.title.toLowerCase()}${speciesNote()}`, [["Pořadí", 0.08], ["Rybář", 0.3], ["", 0.2], ["", 0.42]], b.rows.map((r, i) => [`${i + 1}.`, r.name, r.value, r.detail]), 1);
      }
      if (remainingRows(data).length) pdfTable(doc, `Zbývající ryby podle druhu – odhad k ${formatCzDate(data.to)}`, [["Revír", 0.4], ["Druh", 0.36], ["Zbývá", 0.24]], remainingRows(data), 1);

      const blob = await doc.finish({ title: `Statistiky ${formatCzDate(data.from)} – ${formatCzDate(data.to)}` });
      pdf.download(blob, `statistiky-${data.from}-${data.to}.pdf`);
    } catch (error) {
      window.Mistenka.showToast(`PDF se nepodařilo vytvořit: ${error.message}`, "error");
    } finally {
      stage.remove();
      Object.assign(button, { disabled: !shown, textContent: label });
    }
  }

  // Jeden graf jako karta: název, legenda (vpravo, nebo pod názvem, když se nevejde) a SVG převedené na obrázek.
  async function chartCard(doc, pdf, svg, def, color) {
    const pad = 9;
    const inner = doc.width - 2 * pad;
    const legend = [...(def.series.length > 1 ? def.series.map((s) => ({ name: s.name, kind: s.kind, dash: s.dash, color: color(s.color) })) : []),
      ...(def.axes.left.reference?.label ? [{ name: def.axes.left.reference.label, kind: "reference", color: color("--text-secondary") }] : []),
      ...(def.markers.length ? [{ name: "Zarybnění", kind: "stock", color: color("--stock") }] : [])];
    const ctx = doc.ctx;
    ctx.font = doc.font(8);
    const legendW = legend.reduce((w, l) => w + 16 + ctx.measureText(l.name).width + 10, 0) - (legend.length ? 10 : 0);
    ctx.font = doc.font(10, 700);
    const below = legend.length && ctx.measureText(def.title).width + legendW + 16 > inner;
    const headH = below ? 30 : 19;
    const box = svg?.viewBox.baseVal;
    const imageH = box ? (inner * box.height) / box.width : 14;
    const cardH = pad + headH + imageH + pad;
    doc.ensure(cardH);
    const x0 = doc.left;
    const y0 = doc.y;
    doc.roundRect(x0, y0, doc.width, cardH, 6, { fill: color("--surface-1") || "#fcfcfb", stroke: LINE });
    doc.label(def.title, x0 + pad, y0 + pad, { size: 10, weight: 700 });
    let lx = below ? x0 + pad : x0 + doc.width - pad - legendW;
    const ly = y0 + pad + (below ? 14 : 1.5);
    for (const l of legend) {
      const c = doc.ctx;
      const my = ly + 4.5;
      c.fillStyle = l.color;
      c.strokeStyle = l.color;
      if (l.kind === "line" && l.dash) { c.lineWidth = 2; c.setLineDash([3, 2]); c.beginPath(); c.moveTo(lx, my); c.lineTo(lx + 12, my); c.stroke(); c.setLineDash([]); }
      else if (l.kind === "line") c.fillRect(lx, my - 1.25, 12, 2.5);
      else if (l.kind === "band") { c.globalAlpha = 0.25; c.fillRect(lx, my - 4, 12, 8); c.globalAlpha = 1; }
      else if (l.kind === "scatter") { c.globalAlpha = 0.45; c.beginPath(); c.arc(lx + 6, my, 2.5, 0, Math.PI * 2); c.fill(); c.globalAlpha = 1; }
      else if (l.kind === "reference") { c.globalAlpha = 0.7; c.lineWidth = 1; c.setLineDash([3, 2.5]); c.beginPath(); c.moveTo(lx, my); c.lineTo(lx + 12, my); c.stroke(); c.setLineDash([]); c.globalAlpha = 1; }
      else if (l.kind === "box") { c.lineWidth = 1.2; c.strokeRect(lx + 2, my - 4.5, 8, 9); }
      else if (l.kind === "dots") { c.globalAlpha = 0.55; c.beginPath(); c.arc(lx + 6, my, 2.5, 0, Math.PI * 2); c.fill(); c.globalAlpha = 1; }
      else if (l.kind === "stock") { c.lineWidth = 1.2; c.setLineDash([2, 1.5]); c.beginPath(); c.moveTo(lx + 6, my - 5); c.lineTo(lx + 6, my + 5); c.stroke(); c.setLineDash([]); }
      else c.fillRect(lx + 2.5, my - 3.5, 7, 7);
      lx += 16;
      lx += doc.label(l.name, lx, ly, { size: 8, color: MUTED }) + 10;
    }
    if (box) {
      const img = await pdf.svgImage(svg, Math.round(inner * doc.scale), Math.round(imageH * doc.scale));
      doc.ctx.drawImage(img, x0 + pad, y0 + pad + headH, inner, imageH);
    } else doc.label(def.emptyText, x0 + pad, y0 + pad + headH, { size: 9, color: MUTED });
    doc.y = y0 + cardH + 10;
  }

  // Tabulka do PDF (celá, ne po stránkách); na nové stránce se zopakuje záhlaví. cols = [název, podíl šířky].
  function pdfTable(doc, heading, cols, rows, boldColumn = -1) {
    const rowH = 16;
    const rule = () => { const c = doc.ctx; c.strokeStyle = LINE; c.lineWidth = 0.6; c.beginPath(); c.moveTo(doc.left, doc.y); c.lineTo(doc.left + doc.width, doc.y); c.stroke(); };
    const fit = (text, maxWidth, size, weight) => {
      doc.ctx.font = doc.font(size, weight);
      if (doc.ctx.measureText(text).width <= maxWidth) return text;
      let t = text;
      while (t.length > 1 && doc.ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
      return `${t}…`;
    };
    const head = () => {
      let x = doc.left;
      for (const [name, share] of cols) { doc.label(name, x + 4, doc.y, { size: 8, weight: 700, color: MUTED }); x += share * doc.width; }
      doc.y += 12;
      rule();
    };
    doc.y += 4;
    doc.ensure(24 + rowH * 2);
    doc.text(heading, { size: 13, weight: 700, after: 8 });
    head();
    for (const cells of rows) {
      const page = doc.ctx;
      doc.ensure(rowH);
      if (doc.ctx !== page) head();
      let x = doc.left;
      cells.forEach((value, i) => {
        const weight = i === boldColumn ? 700 : 400;
        doc.label(fit(String(value), cols[i][1] * doc.width - 8, 8.5, weight), x + 4, doc.y + 4, { size: 8.5, weight });
        x += cols[i][1] * doc.width;
      });
      doc.y += rowH;
      rule();
    }
    doc.y += 14;
  }

  window.MistenkaStatistics = { load };
})();
