// Manažerský portál – Predikce na 1–3 dny dopředu (záložka sekce Statistiky a predikce). Data: GET /manage/prediction,
// přetrénování: POST /manage/prediction/train (docs/API.md). Modely a výpočet: src/node/lib/prediction.js.
// Karty dnů = šance na úlovek (fúze přímého modelu a odhadu z úlovků) + tlak, úlovky, délka; grafy = posledních 21 dní
// skutečnosti a čárkovaná předpověď s pásem obvyklé chyby z backtestu; tabulka kvality modelů; trénování.
(function () {
  const { qs, qsa, esc, api, loadConfig, parseCzDate, formatCzDate, infoTip, pressureLabel, PRESSURE_LEVELS, showToast, plural } = window.Mistenka;
  const charts = window.MistenkaCharts;
  const MODEL_KEY = "mistenkaPredModel";
  const REVIR_KEY = "mistenkaPredRevir";
  const WEEKDAYS = ["ne", "po", "út", "st", "čt", "pá", "so"];
  const DAY_NAMES = ["Zítra", "Pozítří", "Za 3 dny"];
  const FEATURES_TEXT = "poslední výsledky revíru a jejich klouzavý průměr, víkend, kolikátý den je revír v kuse otevřený, podíl ryb z nasazení za posledních 90 dní, které ještě zbývají, dny od zarybnění, lovné dny a rybáři od zarybnění, nasazené kusy za poslední týden, puls zarybnění (den nasazení a den po něm naplno, pak pokles s poločasem 3 dny) (u budoucích dnů plánované zarybnění), předprodané místenky na cílový den a počasí cílového dne (teplota a její změna, tlak vzduchu a jeho změna, vítr, srážky, oblačnost – dopředu předpověď Open-Meteo)";
  const MODEL_INFO = {
    ensemble: "Vážený průměr všech modelů. Váha modelu = jak přesně předpovídal v backtestu (pro každý horizont zvlášť: zítra, pozítří, za 3 dny). Obvykle nejspolehlivější volba. Do 2 dnů po zarybnění (i plánovaném) váží jen modely, které zarybnění vidí – průměr, poslední den a EWMA o něm nevědí.",
    mean: "Průměr všech dní v tréninku. Na nic nereaguje – je to laťka, kterou by měl překonat každý chytřejší model.",
    last: "Další dny budou jako poslední den s výsledkem. Laťka pro „dovednost“ (0 %).",
    ewma: "Klouzavý průměr posledních dní, novější dny mají větší váhu (každý den polovinu).",
    lr1: `Lineární regrese (ridge) ze všech vlivů: ${FEATURES_TEXT}. λ = 1: méně opatrná, sleduje data těsněji.`,
    lr10: `Lineární regrese (ridge) ze všech vlivů: ${FEATURES_TEXT}. λ = 10: opatrnější, menší výkyvy – hodí se, dokud je dat málo.`,
    tree: "Rozhodovací strom hloubky 2: rozdělí dny podle nejvýš dvou nejdůležitějších vlivů (např. „srážky nad 3 mm“) a vrátí průměr podobných dní.",
    gb: "Boosting pařezů: 15 malých stromů s jedním dělením, každý opravuje chybu předchozích. Zachytí i nelineární vlivy (např. práh teploty).",
    lrtree: "Nadstavba nad lineární regresí (λ = 10): strom hloubky 2 opraví její chyby (s poloviční vahou).",
    lrgb: "Nadstavba nad lineární regresí (λ = 10): 8 pařezů postupně opravuje její chyby."
  };
  const KIND_GROUPS = [["ensemble", "Doporučeno"], ["baseline", "Základní (laťky)"], ["linear", "Lineární"], ["tree", "Stromy"], ["hybrid", "Nadstavby nad LR"]];
  const TIPS = {
    success: "Šance na úlovek = pravděpodobnost, že odevzdaná místenka bude mít aspoň jednu rybu. Spojuje dva odhady: přímý model úspěšnosti a odhad z předpovězených úlovků na místenku (1 − e^(−úlovky), jako by ryby braly náhodně). Váhy podle toho, který z nich v backtestu chyboval méně. Rozpětí = obvyklá chyba modelu v backtestu.",
    pressure: "Kolikrát víc nebo míň rybářů bude, než bývá (1× = jako obvykle). Počítá s předprodanými místenkami – ty se přičítají až do dne lovu, proto je předpověď na zítřek přesnější. ≈ rybářů = tlak × obvyklý počet místenek toho dne.",
    since: "Od posledního zarybnění (u budoucích dnů i plánovaného): kolik dní uplyne do cílového dne, kolik dní se od něj na revíru opravdu lovilo (aspoň jedna místenka) a kolik místenek se za ně vystavilo – obojí jen do včerejška. Ryby ubývají spíš lovem než časem, proto model zná i lovné dny a rybáře.",
    cpue: "Kolik ryb v průměru uloví jeden rybář za den (na jednu odevzdanou místenku, všechny druhy). Rozpětí = obvyklá chyba modelu v backtestu. Klesá, jak ubývá nasazených ryb; po zarybnění roste.",
    length: "Průměrná délka úlovku v cm (všechny druhy dohromady).",
    quality: "Backtest: model se pro každý z posledních dní učil jen z dní, které už tehdy měly výsledek, a předpověděl 1–3 dny dopředu; porovnáno se skutečností. Chyba = průměrná odchylka (MAE) v jednotkách cíle – nižší je lepší. Dovednost = o kolik je chyba menší než u laťky „Poslední den“ (průměr přes cíle). Počasí se v backtestu bere skutečné, ostrá předpověď počasí přidá ještě svou chybu. Řádkem vyberete model.",
    train: "Bez vyplněného data se přetrénuje na celé historii (všechny dny od první místenky). Rozsah (stačí jen začátek nebo jen konec) se hodí, když starší data neodpovídají současnosti (jiné zarybnění, jiný revír). Den se počítá, když je odevzdaná aspoň ¾ místenek; trénink potřebuje aspoň 5 takových dní.",
    period: "Jak často se modely samy doučí na nových datech (stejný začátek rozsahu, data až do včerejška): ručně = jen tlačítkem, týdně = 7 dní po posledním tréninku, měsíčně = po 30 dnech, jednou za sezonu = při otevření nové sezony (naučí se i z celé minulé sezony).",
    enabled: "Vypnutá predikce nic nepočítá ani automaticky nedoučuje. Natrénované modely zůstanou uložené – po zapnutí se hned použijí."
  };
  const PERIODS = [["manual", "Ručně (jen tlačítkem)"], ["week", "Jednou týdně"], ["month", "Jednou za měsíc"], ["season", "Jednou za sezonu (při otevření)"]];
  const TARGETS = [["successFused", "Šance na úlovek", "p. b."], ["pressure", "Tlak", "×"], ["cpue", "Úlovky / místenku", "ks"], ["length", "Ø délka", "cm"]];

  const num = (n, digits = 1) => (Math.round((Number(n) || 0) * 10 ** digits) / 10 ** digits).toLocaleString("cs-CZ", { maximumFractionDigits: digits });
  const times = (n) => (n === null || n === undefined ? "—" : `${num(n, 2)}×`);
  const weekday = (iso) => WEEKDAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()];
  const shortDate = (iso) => `${Number(iso.slice(8, 10))}. ${Number(iso.slice(5, 7))}.`;
  const CONDITION_ICONS = { "bouřka": "⛈️", "sníh": "🌨️", "mrznoucí déšť": "🌧️", "déšť": "🌧️", "mrholení": "🌦️", "mlha": "🌫️" };
  const SKY_ICONS = { "slunečno": "☀️", "polojasno": "🌤️", "oblačno": "⛅", "zataženo": "☁️" };
  const isVal = (v) => v !== null && v !== undefined;
  const weatherText = (w) => (w ? `${CONDITION_ICONS[w.conditions] || SKY_ICONS[w.sky] || ""} ${isVal(w.tempMax) ? `${Math.round(w.tempMax)}°` : ""}${isVal(w.tempMin) ? ` / ${Math.round(w.tempMin)}°` : ""}`.trim() : "");
  const weatherTitle = (w) => (w ? [[w.sky, w.conditions].filter(Boolean).join(", "), isVal(w.windKmh) ? `vítr ${num(w.windKmh, 0)} km/h` : "", isVal(w.precipitationMm) && w.precipitationMm > 0 ? `srážky ${num(w.precipitationMm)} mm` : "", isVal(w.pressureHpa) ? `${num(w.pressureHpa, 0)} hPa` : ""].filter(Boolean).join(" · ") : "");

  let config = null;
  let data = null;
  let request = 0;
  const stored = (key, fallback) => { try { return localStorage.getItem(key) || fallback; } catch { return fallback; } };
  const remember = (key, value) => { try { localStorage.setItem(key, value); } catch { /* bez úložiště */ } };
  const state = { revirId: "", model: stored(MODEL_KEY, "ensemble") };

  async function load() {
    config ||= await loadConfig();
    const panel = qs("#predictionPanel");
    if (!qs("#predModel")) {
      const saved = stored(REVIR_KEY, "");
      state.revirId = config.reviry.some((r) => r.id === saved) ? saved : config.reviry[0]?.id || "";
      panel.innerHTML = `
        <div class="stat-controls">
          <div class="stat-field"${config.reviry.length > 1 ? "" : " hidden"}><label class="field-label" for="predRevir">Revír</label>
            <select id="predRevir">${config.reviry.map((r) => `<option value="${esc(r.id)}"${r.id === state.revirId ? " selected" : ""}>${esc(r.name)}</option>`).join("")}</select></div>
          <div class="stat-field" id="predModelField"><label class="field-label" for="predModel">Model<span id="predModelTip"></span></label><select id="predModel"></select></div>
          <div class="stat-field pred-switch"><label class="field-label" for="predEnabled">Predikce${infoTip(TIPS.enabled)}</label>
            <label class="switch"><input type="checkbox" id="predEnabled" disabled><span class="switch-track" aria-hidden="true"></span><span class="switch-text">Zapnuto</span></label></div>
        </div>
        <div id="predOut"><p class="muted">Načítám…</p></div>`;
      qs("#predRevir").addEventListener("change", (e) => { state.revirId = e.target.value; remember(REVIR_KEY, state.revirId); refresh(); });
      qs("#predModel").addEventListener("change", (e) => selectModel(e.target.value));
      qs("#predEnabled").addEventListener("change", (e) => saveSettings({ enabled: e.target.checked }, e.target.checked ? "Predikce zapnutá." : "Predikce vypnutá."));
    }
    refresh();
  }
  function selectModel(id) {
    state.model = id;
    remember(MODEL_KEY, id);
    qs("#predModel").value = id;
    if (data) render();
  }
  async function refresh() {
    const mine = ++request;
    try {
      const res = await api("/manage/prediction", { query: { revirId: state.revirId } });
      if (mine !== request) return;
      data = res;
      if (!data.models.some((m) => m.id === state.model)) state.model = "ensemble";
      qs("#predModel").innerHTML = KIND_GROUPS.map(([kind, label]) => {
        const list = data.models.filter((m) => m.kind === kind);
        return list.length ? `<optgroup label="${esc(label)}">${list.map((m) => `<option value="${esc(m.id)}"${m.id === state.model ? " selected" : ""}>${esc(m.label)}</option>`).join("")}</optgroup>` : "";
      }).join("");
      render();
    } catch (error) {
      if (mine === request) qs("#predOut").innerHTML = `<p class="status-error">${esc(error.message)}</p>`;
    }
  }

  async function saveSettings(body, message) {
    const toggle = qs("#predEnabled");
    toggle.disabled = true;
    try {
      await api("/manage/prediction/settings", { method: "PUT", body });
      showToast(message, "success");
      await refresh();
    } catch (error) {
      showToast(error.message, "error");
      await refresh();
    }
  }

  // ---------- vykreslení ----------
  function render() {
    const out = qs("#predOut");
    const s = data.status;
    const model = data.models.find((m) => m.id === state.model);
    const toggle = qs("#predEnabled");
    toggle.checked = data.enabled;
    toggle.disabled = false;
    toggle.parentElement.querySelector(".switch-text").textContent = data.enabled ? "Zapnuto" : "Vypnuto";
    qs("#predModelField").hidden = !data.enabled;
    if (!data.enabled) {
      out.innerHTML = `<div class="pred-empty"><b>Predikce je vypnutá.</b><p>Nic se nepočítá ani automaticky nedoučuje.${s.trainedAt ? " Natrénované modely zůstaly uložené – po zapnutí se hned použijí." : ""} Zapněte ji přepínačem nahoře.</p></div>`;
      return;
    }
    qs("#predModelTip").innerHTML = infoTip(MODEL_INFO[state.model] || "");
    if (!s.trainedAt) {
      out.innerHTML = `<div class="pred-empty"><b>Modely zatím nejsou natrénované.</b><p>Trénink potřebuje aspoň ${s.minDays} dní s odevzdanými místenkami. ${s.settings.period === "manual" ? "Spusťte ho tlačítkem níže." : "Spustí se sám (jednou denně to zkusí), nebo hned tlačítkem níže."}</p></div>${trainPanel()}`;
      bindTrain();
      return;
    }
    const rows = data.forecasts[state.model] || [];
    const few = s.days < 30;
    out.innerHTML = `
      ${few ? `<p class="pred-note status-warning"><span aria-hidden="true">!</span> Málo dat: modely znají jen ${s.days} ${plural(s.days, "den", "dny", "dní")} s výsledkem. Předpověď je orientační a pořadí modelů se bude s dalšími dny měnit.</p>` : ""}
      <h2 class="manage-h2 stat-h2">Výhled ${esc(data.revir)} <small class="muted-inline">${esc(model?.label || "")} · od ${esc(formatCzDate(data.today))}</small></h2>
      <div class="pred-days">${data.days.map((d, i) => dayCard(d, rows[i])).join("")}</div>
      <h2 class="manage-h2 stat-h2">Předpověď v grafech <small class="muted-inline">posledních ${data.history.length} dní a 3 dny dopředu</small></h2>
      <div class="viz-root viz-grid-2">
        <div class="viz-card" data-pred="successFused"></div>
        <div class="viz-card" data-pred="pressure"></div>
        <div class="viz-card" data-pred="cpue"></div>
        <div class="viz-card" data-pred="length"></div>
      </div>
      <p class="field-help">Plná čára = skutečnost, čárkovaná = předpověď, světlý pás = obvyklá chyba modelu (backtest). Zvýrazněný sloupec = dnes. Čárkovaná ryska ▼ = zarybnění (dopředu plánované).${data.days.some((d) => d.weather) ? ' Počasí: <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo.com</a> (CC BY 4.0).' : ""}</p>
      <h2 class="manage-h2 stat-h2">Kvalita modelů${infoTip(TIPS.quality)} <small class="muted-inline">backtest · ${esc(String(s.folds.cpue))} ${plural(s.folds.cpue, "den", "dny", "dní")} predikce</small></h2>
      ${qualityTable()}
      ${trainPanel()}`;
    for (const def of chartDefs()) charts.timeline(qs(`[data-pred="${def.key}"]`, out), def);
    qsa("[data-model-row]", out).forEach((tr) => {
      tr.addEventListener("click", () => selectModel(tr.dataset.modelRow));
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectModel(tr.dataset.modelRow); } });
    });
    bindTrain();
  }

  function dayCard(d, f) {
    const head = `<header><b>${esc(DAY_NAMES[d.h - 1] || `Za ${d.h} dny`)}</b><small>${esc(`${weekday(d.date)} ${shortDate(d.date)}`)}</small>${d.weather ? `<span class="pred-weather" title="${esc(weatherTitle(d.weather))}">${esc(weatherText(d.weather))}</span>` : ""}</header>`;
    const stocking = d.stocking.length ? `<p class="pred-stock"><i class="viz-swatch viz-swatch-stock"></i>${d.stocking.map((x) => `${x.planned ? "Plánované zarybnění" : "Zarybnění"}: ${esc(x.species)}${x.pieces ? ` ${x.pieces} ks` : x.kg ? ` ${num(x.kg)} kg` : ""}`).join("<br>")}</p>` : "";
    if (!d.open) return `<section class="pred-day pred-closed">${head}<div class="pred-hero"><b>Zavřeno</b><small>revír ten den není otevřený</small></div>${stocking}</section>`;
    if (!f) return `<section class="pred-day">${head}<p class="muted">Bez předpovědi.</p></section>`;
    const sf = f.successFused;
    const meter = sf ? `<div class="pred-meter" role="img" aria-label="${esc(`Šance na úlovek ${num(sf.value, 0)} %`)}">${sf.low !== null ? `<span class="pred-meter-band" style="left:${sf.low}%;width:${Math.max(0, sf.high - sf.low)}%"></span>` : ""}<span class="pred-meter-fill" style="width:${sf.value}%"></span></div>` : "";
    const facts = [
      ["Rybářský tlak", f.pressure ? `${esc(pressureLabel(f.pressure.value))} <small>(${times(f.pressure.value)}${f.tickets !== null ? `, ≈ ${num(f.tickets, 0)} ${plural(Math.round(f.tickets), "rybář", "rybáři", "rybářů")}` : ""})</small>` : "—"],
      ["Úlovky celkem", f.cpue && f.tickets !== null ? `<span title="úlovky na rybáře × odhadovaný počet rybářů">≈ ${num(f.cpue.value * f.tickets, 0)} ${plural(Math.round(f.cpue.value * f.tickets), "ryba", "ryby", "ryb")}</span>` : "—"],
      ["Ø délka", f.length ? `${num(f.length.value, 0)} cm` : "—"],
      ["Předprodáno", `${d.presold} ${plural(d.presold, "místenka", "místenky", "místenek")}`]
    ];
    const since = d.sinceStocking;
    if (since) {
      facts.push([`Od zarybnění${infoTip(TIPS.since)}`, since.days === 0 ? `v den zarybnění${since.planned ? " <small>(plánované)</small>" : ""}`
        : `${since.days} ${plural(since.days, "den", "dny", "dní")} <small>· ${since.fishedDays} ${plural(since.fishedDays, "lovný den", "lovné dny", "lovných dní")} · ${since.anglers} ${plural(since.anglers, "rybář", "rybáři", "rybářů")}${since.planned ? " · plánované" : ""}</small>`]);
    }
    // Podbarvení karty podle šance: 0 % červená → 50 % žlutá → 100 % zelená, matně do pozadí (číslo nese hodnotu i bez barvy).
    const tint = sf ? ` pred-tinted" style="--pred-hue:${Math.round(1.2 * Math.max(0, Math.min(100, sf.value)))}` : "";
    return `<section class="pred-day${tint}">${head}
      <div class="pred-heroes"><div class="pred-hero pred-hero-chance"><b>${sf ? `${num(sf.value, 0)} %` : "—"}</b><small>šance na úlovek${infoTip(TIPS.success)}</small></div>
        <div class="pred-hero pred-hero-cpue"><b>${f.cpue ? num(f.cpue.value, 1) : "—"}</b><small>úlovky na rybáře${infoTip(TIPS.cpue)}</small>${f.cpue && f.cpue.low !== null ? `<span class="pred-range">obvykle ${num(f.cpue.low, 1)}–${num(f.cpue.high, 1)}</span>` : ""}</div></div>
      ${meter}${sf && sf.low !== null ? `<p class="pred-range">obvykle ${num(sf.low, 0)}–${num(sf.high, 0)} %</p>` : ""}
      <dl class="pred-facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>${stocking}</section>`;
  }

  // Grafy: historie (plná čára) + předpověď (čárkovaně) s pásem obvyklé chyby; dnes zvýrazněný.
  function chartDefs() {
    const hist = data.history;
    const fc = data.forecasts[state.model] || [];
    const dates = [...hist.map((h) => h.date), ...data.days.map((d) => d.date)];
    const todayIndex = hist.length - 1;
    const labels = dates.map((date, i) => ({ short: i === todayIndex ? "dnes" : shortDate(date), full: `${weekday(date)} ${formatCzDate(date)}${i === todayIndex ? " (dnes)" : i > todayIndex ? " · předpověď" : ""}` }));
    const stockDates = new Map();
    for (const s of data.stocking) stockDates.set(s.date, [...(stockDates.get(s.date) || []), s]);
    const markers = dates.map((date, index) => (stockDates.has(date) ? { index } : null)).filter(Boolean);
    const stockTip = (date) => (stockDates.get(date) || []).map((s) => `<br><i class="viz-swatch viz-swatch-stock"></i>${s.planned ? "Plánované zarybnění" : "Zarybnění"}: ${esc(s.species)}${s.pieces ? ` ${s.pieces} ks` : ""}`).join("");
    const histKey = { successFused: "success", pressure: "pressure", cpue: "cpue", length: "length" };
    const fmt = { successFused: (v) => `${num(v, 0)} %`, pressure: (v) => times(v), cpue: (v) => `${num(v, 2)} ks`, length: (v) => `${num(v, 1)} cm` };
    const modelLabel = data.models.find((m) => m.id === state.model)?.label || "";
    const def = (key, title, info, axis) => {
      const actual = [...hist.map((h) => h[histKey[key]]), ...data.days.map(() => null)];
      const predicted = [...hist.map(() => null), ...fc.map((f) => (f && f[key] ? f[key].value : null))];
      const band = [...hist.map(() => null), ...fc.map((f) => (f && f[key] && f[key].low !== null ? { low: f[key].low, high: f[key].high } : null))];
      const tip = (i) => {
        const head = `<b>${esc(labels[i].full)}</b>`;
        if (i <= todayIndex) {
          const h = hist[i];
          const v = actual[i];
          const extra = key === "pressure" ? (h.open ? `Místenek: ${h.tickets}` : "Zavřeno") : h.returned ? `Odevzdáno ${h.returned} z ${h.tickets} místenek` : h.tickets ? `Zatím odevzdáno 0 z ${h.tickets}` : h.open ? "Bez místenek" : "Zavřeno";
          return `${head}<br>${v === null ? "Bez výsledku" : `Skutečnost: <b>${esc(fmt[key](v))}</b>${key === "pressure" ? ` (${esc(pressureLabel(v))})` : ""}`}<br><small>${esc(extra)}</small>${stockTip(dates[i])}`;
        }
        const f = fc[i - hist.length];
        const d = data.days[i - hist.length];
        if (!d.open) return `${head}<br>Revír je zavřený${stockTip(dates[i])}`;
        if (!f || !f[key]) return `${head}<br>Bez předpovědi`;
        const r = f[key];
        const lines = [`Předpověď (${esc(modelLabel)}): <b>${esc(fmt[key](r.value))}</b>${key === "pressure" ? ` (${esc(pressureLabel(r.value))})` : ""}`];
        if (r.low !== null) lines.push(`Obvykle ${esc(fmt[key](r.low))} – ${esc(fmt[key](r.high))}`);
        if (key === "successFused") lines.push(`<small>Přímý model ${num(r.direct, 0)} % · z úlovků ${num(r.fromCatches, 0)} % (váha přímého ${num(r.directWeight * 100, 0)} %)</small>`);
        if (key === "pressure") lines.push(`<small>Předprodáno ${d.presold} · obvykle ${num(d.expectedTickets)} místenek</small>`);
        if (d.weather) lines.push(`<small>${esc(weatherText(d.weather))} ${esc(weatherTitle(d.weather))}</small>`);
        return `${head}<br>${lines.join("<br>")}${stockTip(dates[i])}`;
      };
      return { key, title, info, labels, markers, highlight: todayIndex, labelGap: 44, tip, axes: { left: axis },
        series: [
          { name: "Obvyklá chyba", kind: "band", axis: "left", color: "--series-1", values: band },
          { name: "Skutečnost", kind: "line", axis: "left", color: "--series-1", values: actual },
          { name: "Předpověď", kind: "line", dash: true, axis: "left", color: "--series-1", values: predicted }
        ],
        emptyText: "Zatím žádná data." };
    };
    const pressureValues = [...hist.map((h) => h.pressure || 0), ...fc.map((f) => (f?.pressure ? f.pressure.high ?? f.pressure.value : 0))];
    const pressureTop = Math.max(2, Math.ceil(Math.max(0, ...pressureValues) * 2) / 2);
    return [
      def("successFused", "Šance na úlovek (%)", TIPS.success, { unit: "%", format: (v) => num(v, 0), max: 100, ticks: [0, 25, 50, 75, 100] }),
      def("pressure", "Rybářský tlak (vůči obvyklému)", TIPS.pressure, { unit: "×", format: (v) => num(v, 1), reference: { value: 1, label: "obvyklý tlak" }, max: pressureTop,
        ticks: [0, ...PRESSURE_LEVELS.slice(0, -1).map(([max]) => max), pressureTop],
        bands: PRESSURE_LEVELS.map(([max, , short], i) => ({ from: i ? PRESSURE_LEVELS[i - 1][0] : 0, to: Math.min(max, pressureTop), label: short, shade: i === 2 })) }),
      def("cpue", "Úlovky na místenku", TIPS.cpue, { unit: "ks", format: (v) => num(v, 1) }),
      def("length", "Průměrná délka úlovku", TIPS.length, { unit: "cm", format: (v) => num(v, 0), fit: true })
    ];
  }

  function qualityTable() {
    const ids = data.models.map((m) => m.id);
    const best = Object.fromEntries(TARGETS.map(([t]) => [t, Math.min(...ids.map((id) => data.quality[id]?.[t]?.mae ?? Infinity))]));
    const skillOf = (id) => { const list = TARGETS.map(([t]) => data.quality[id]?.[t]?.skill).filter((v) => v !== null && v !== undefined); return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null; };
    const fmtErr = (t, v) => (v === null || v === undefined ? "—" : t === "pressure" || t === "cpue" ? num(v, 2) : num(v, 1));
    return `<table class="data-table pred-quality"><thead><tr><th>Model</th>${TARGETS.map(([, label, unit]) => `<th title="Průměrná chyba v ${esc(unit)}">${esc(label)} <small class="muted-inline">± ${esc(unit)}</small></th>`).join("")}<th>Dovednost</th></tr></thead><tbody>${data.models.map((m) => {
      const skill = skillOf(m.id);
      return `<tr data-model-row="${esc(m.id)}" tabindex="0" class="${m.id === state.model ? "is-selected" : ""}" title="${esc(MODEL_INFO[m.id] || "")}"><td data-label="Model">${m.id === state.model ? "▸ " : ""}<b>${esc(m.label)}</b></td>${TARGETS.map(([t]) => {
        const v = data.quality[m.id]?.[t]?.mae;
        return `<td data-label="${esc(TARGETS.find((x) => x[0] === t)[1])}">${v !== null && v !== undefined && v === best[t] ? `<b>${fmtErr(t, v)}</b>` : fmtErr(t, v)}</td>`;
      }).join("")}<td data-label="Dovednost">${skill === null ? "—" : `${skill >= 0 ? "+" : "−"}${num(Math.abs(skill) * 100, 0)} %`}</td></tr>`;
    }).join("")}</tbody></table>
    <p class="field-help">Tučně = nejmenší chyba ve sloupci. Chyba šance na úlovek je v procentních bodech.</p>`;
  }

  function trainPanel() {
    const s = data.status;
    const modeText = { auto: "automaticky (týdenní doučení)", full: "ručně na celé historii", range: "ručně na rozsahu" }[s.mode] || "";
    const range = s.from || s.to ? ` · rozsah ${s.from ? formatCzDate(s.from) : "od začátku"} – ${s.to ? formatCzDate(s.to) : "do včerejška"}` : "";
    const nextText = s.settings.period === "manual" ? "automatické doučení vypnuto (jen ručně)"
      : s.nextAuto ? `další automatické doučení ${formatCzDate(s.nextAuto)}${s.settings.period === "season" ? " (otevření sezony)" : ""}`
      : s.settings.period === "season" ? "další doučení při otevření příští sezony (zatím není založená)" : "";
    const when = s.trainedAt ? new Date(s.trainedAt).toLocaleString("cs-CZ", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
    return `<section class="pred-train">
      <h2 class="manage-h2">Trénování modelů${infoTip(TIPS.train)}</h2>
      ${s.trainedAt ? `<p class="pred-train-status">Natrénováno <b>${esc(when)}</b> · ${esc(modeText)}${esc(range)}<br>
        <small>Data ${esc(formatCzDate(s.dataFrom))} – ${esc(formatCzDate(s.dataTo))}: ${s.days} ${plural(s.days, "den", "dny", "dní")} s výsledkem, ${s.samples.cpue} vzorků (den × horizont)${nextText ? ` · ${esc(nextText)}` : ""}</small></p>` : ""}
      <div class="stat-field pred-period"><label class="field-label" for="predPeriod">Automatické doučení${infoTip(TIPS.period)}</label>
        <select id="predPeriod">${PERIODS.map(([k, label]) => `<option value="${k}"${k === s.settings.period ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></div>
      <span class="field-label" id="predRangeLabel">Rozsah dat <small class="muted-inline">nevyplněno = celá historie</small></span>
      <div class="pred-train-actions" role="group" aria-labelledby="predRangeLabel">
        <div class="stat-dates"><input id="predFrom" class="date-input" inputmode="numeric" maxlength="10" placeholder="od začátku" aria-label="Od" value="${esc(s.from ? formatCzDate(s.from) : "")}"><span>–</span><input id="predTo" class="date-input" inputmode="numeric" maxlength="10" placeholder="do včerejška" aria-label="Do" value="${esc(s.to ? formatCzDate(s.to) : "")}"></div>
        <button class="primary-button" type="button" id="predTrain">Přetrénovat</button>
      </div></section>`;
  }
  function bindTrain() {
    qs("#predPeriod").addEventListener("change", (e) => saveSettings({ period: e.target.value }, `Automatické doučení: ${PERIODS.find(([k]) => k === e.target.value)[1].toLowerCase()}.`));
    // Prázdná data = celá historie, jinak rozsah (stačí jedna mez).
    qs("#predTrain").addEventListener("click", (e) => {
      const fromText = qs("#predFrom").value.trim();
      const toText = qs("#predTo").value.trim();
      const from = fromText ? parseCzDate(fromText) : null;
      const to = toText ? parseCzDate(toText) : null;
      if ((fromText && !from) || (toText && !to)) return showToast("Zadejte datum ve tvaru den.měsíc.rok.", "error");
      if (from && to && to < from) return showToast("Konec rozsahu musí být po začátku.", "error");
      train(e.currentTarget, from || to ? { from, to } : {});
    });
  }
  async function train(button, body) {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = "Trénuji…";
    try {
      const res = await api("/manage/prediction/train", { method: "POST", body });
      showToast(`Modely natrénované (${res.status.days} ${plural(res.status.days, "den", "dny", "dní")} s výsledkem).`, "success");
      await refresh();
    } catch (error) {
      showToast(error.message, "error");
      button.textContent = label;
      button.disabled = false;
    }
  }

  window.MistenkaPrediction = { load };
})();
