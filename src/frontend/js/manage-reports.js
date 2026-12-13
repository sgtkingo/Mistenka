// Manažerský portál – Zarybnění a Přehledy (B6).
(function () {
  const { pagerFor, qs, qsa, esc, api, showToast, czDate, czk, czDateTime, parseCzDate, loadConfig, attachSpeciesSuggest, pressureLabel, fishSizeText } = window.Mistenka;
  const charts = window.MistenkaCharts;
  // Věkové kategorie násady (obecně pro všechny druhy; v databázi jen číslo).
  const AGE_LABELS = { 0: "0 (roček)", 1: "1 (jednoletá)", 2: "2 (dvouletá)", 3: "3 (tříletá)", 4: "4 (čtyřletá)" };
  const ageLabel = (a) => AGE_LABELS[a] || a || "";
  // Formáty hodnot pro grafy: plná hodnota v tooltipu, zkrácená na ose.
  const fmtCount = (v, axis) => (axis ? String(Math.round(v)) : `${Math.round(v)} ks`);
  const fmtKg = (v, axis) => (axis ? `${Math.round(v * 10) / 10}` : `${(Math.round(v * 100) / 100).toLocaleString("cs-CZ")} kg`);
  const fmtKc = (halere, axis) => (axis ? (halere >= 100000 ? `${(halere / 100000).toLocaleString("cs-CZ", { maximumFractionDigits: 1 })} tis.` : `${Math.round(halere / 100)}`) : czk(halere));
  // Nejvýš 8 položek, zbytek do „Ostatní“ (jedna řada, žádné barvy navíc).
  function topWithOther(rows, valueOf, labelOf, limit = 8) {
    const sorted = [...rows].sort((a, b) => valueOf(b) - valueOf(a));
    const top = sorted.slice(0, limit).map((r) => ({ label: labelOf(r), value: valueOf(r) }));
    const rest = sorted.slice(limit).reduce((sum, r) => sum + valueOf(r), 0);
    if (rest > 0) top.push({ label: "Ostatní", value: rest });
    return top;
  }
  function balanceChart(el, balance, title) {
    const rows = [...balance].sort((a, b) => Math.max(b.caughtKg, b.stockedKg) - Math.max(a.caughtKg, a.stockedKg)).slice(0, 8).filter((b) => b.caughtKg || b.stockedKg);
    charts.grouped(el, { title, categories: rows.map((b) => b.species), series: [{ name: "Nasazeno", values: rows.map((b) => b.stockedKg) }, { name: "Uloveno", values: rows.map((b) => b.caughtKg) }], format: fmtKg, emptyText: "Zatím bez úlovků s hmotností a bez zarybnění." });
  }
  let config = null;
  const short = (iso) => (iso ? `${Number(iso.slice(8))}. ${Number(iso.slice(5, 7))}. ${iso.slice(0, 4)}` : "");
  const MONTHS = ["leden", "únor", "březen", "duben", "květen", "červen", "červenec", "srpen", "září", "říjen", "listopad", "prosinec"];
  const monthName = (key) => `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
  const kg = (n) => `${(Math.round((n || 0) * 100) / 100).toLocaleString("cs-CZ")} kg`;
  const dateInput = (id, label) => {
    const raw = qs(`#${id}`).value.trim();
    const iso = parseCzDate(raw);
    if (!iso) throw new Error(`${label}: zadejte datum ve tvaru den.měsíc.rok.`);
    return iso;
  };
  const revirOptions = (all = true) => `${all ? '<option value="">Všechny revíry</option>' : ""}${config.reviry.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join("")}`;
  async function ensureConfig() { config ||= await loadConfig(); }

  // ---------- zarybnění ----------
  let year = String(new Date().getFullYear());
  let stocking = [];
  async function loadStocking() {
    await ensureConfig();
    const panel = qs("#stockingPanel");
    if (!qs("#stockYear")) {
      panel.innerHTML = `
        <div class="ticket-filters stock-filters"><select id="stockYear"></select><select id="stockRevir">${revirOptions()}</select></div>
        <form class="stock-notify" id="stockNotifyForm"><label class="checkbox-label settings-check"><input type="checkbox" id="stockNotify"> <span><b>Automaticky informovat rybáře o zarybnění</b> – po zapsání nasazení (ne plánu) dostanou e-mail rybáři, kteří si v účtu zapnuli novinky: revír, datum, druh, kategorie a množství, bez ceny, dodavatele a poznámky.${window.Mistenka.infoTip("E-mail odejde 15 minut po posledním uložení – do té doby jde zápis opravit nebo smazat. Víc nasazení najednou přijde v jednom e-mailu. Neposílá se u plánu ani u nasazení staršího než 14 dní. Odesílatele nastaví admin v Admin → Emailoví klienti, skupina Newsletter.")}</span></label>
          <small class="muted-inline" id="stockNotifyInfo"></small></form>
        <details class="invite-box" id="stockBox"><summary id="stockSummary">+ Zapsat zarybnění nebo plán</summary>
          <form id="stockForm" novalidate><input type="hidden" id="stId">
            <div class="form-three-col"><div><label class="field-label req" for="stRevir">Revír</label><select id="stRevir">${revirOptions(false)}</select></div><div><label class="field-label" for="stSub">Podrevír</label><select id="stSub"></select></div><div><label class="field-label req" for="stDate">Datum (u plánu předpokládané)</label><input id="stDate" class="date-input" inputmode="numeric" maxlength="10" placeholder="dd.mm.rrrr"></div></div>
            <div class="form-four-col"><div><label class="field-label req" for="stSpecies">Druh</label><div class="fish-field"><input id="stSpecies" autocomplete="off" placeholder="např. kapr"></div></div><div><label class="field-label" for="stAge">Věková kategorie</label><select id="stAge"></select></div><div><label class="field-label req" for="stKg">Hmotnost (kg)</label><input id="stKg" type="number" min="0" step="0.1"></div><div><label class="field-label req" for="stPieces">Počet kusů</label><input id="stPieces" type="number" min="0" step="1"></div></div>
            <div class="form-four-col"><div><label class="field-label" for="stAvgLength">Ø délka ryby (cm)</label><input id="stAvgLength" type="number" min="0" max="300" step="0.1"></div><div><label class="field-label" for="stCost">Cena (Kč)</label><input id="stCost" type="number" min="0" step="1"></div><div><label class="field-label" for="stSupplier">Dodavatel</label><input id="stSupplier" maxlength="120"></div><div><label class="field-label" for="stNote">Poznámka</label><input id="stNote" maxlength="500"></div></div>
            <p class="req-legend" id="stAvgWeight" hidden></p>
            <p class="req-legend"><span class="required">*</span> povinné údaje; z hmotnosti a počtu kusů stačí vyplnit jedno.</p>
            <label class="checkbox-label settings-check"><input type="checkbox" id="stPlanned"> <span>Jen plán (zatím nenasazeno)</span></label>
            <div class="resolve-actions"><button class="primary-button" type="submit" id="stSubmit">Uložit</button><button class="text-button" type="button" id="stCancel">Zrušit úpravu</button></div>
          </form></details>
        <div class="viz-root viz-grid-2"><div class="viz-card" id="chartBudget"></div><div class="viz-card" id="chartStocked"></div></div>
        <div id="budgetBox"></div>
        <h2 class="manage-h2">Nasazeno</h2><div id="stockActual"></div>
        <h2 class="manage-h2">Plán zarybnění</h2><div id="stockPlan"></div>
        <h2 class="manage-h2">Uloveno vs. nasazeno <small class="muted-inline">(podklad pro plán, za zvolený rok)</small></h2><div class="viz-root"><div class="viz-card" id="chartStockBalance"></div></div><div id="stockBalance"></div>`;
      const now = new Date().getFullYear();
      qs("#stockYear").innerHTML = [now + 1, now, now - 1, now - 2].map((y) => `<option${String(y) === year ? " selected" : ""}>${y}</option>`).join("");
      const firstPages = () => ["#stockActual", "#stockPlan"].forEach((id) => qs(id).pager?.reset());
      qs("#stockYear").addEventListener("change", (e) => { year = e.target.value; firstPages(); refreshStocking(); });
      qs("#stockRevir").addEventListener("change", () => { firstPages(); refreshStocking(); });
      qs("#stRevir").addEventListener("change", fillRevirFields);
      // Informování rybářů: nastavení organizace (stockingPolicy.notifyAnglers), uloží se hned po kliknutí.
      qs("#stockNotify").addEventListener("change", async (event) => {
        const box = event.target;
        box.disabled = true;
        try {
          const org = (await api("/manage/settings")).organization.data;
          await api("/manage/settings/organization", { method: "PUT", body: { data: { ...org, stockingPolicy: { ...(org.stockingPolicy || {}), notifyAnglers: box.checked } }, note: box.checked ? "Zarybnění: informovat rybáře" : "Zarybnění: neinformovat rybáře" } });
          showToast(box.checked ? "Rybáři s odběrem novinek dostanou e-mail o každém zapsaném nasazení." : "Informování rybářů o zarybnění je vypnuté.", "success");
          window.MistenkaHealth?.refresh();
        } catch (error) { box.checked = !box.checked; showToast(error.message, "error"); }
        finally { box.disabled = false; }
      });
      api("/manage/settings").then((s) => { qs("#stockNotify").checked = s.organization.data.stockingPolicy?.notifyAnglers === true; }).catch(() => {});
      qs("#stCancel").addEventListener("click", () => editStocking(null));
      qs("#stockForm").addEventListener("submit", saveStocking);
      ["#stKg", "#stPieces"].forEach((id) => qs(id).addEventListener("input", avgWeightHint));
      if (!qs("#stDate").value) qs("#stDate").value = short(`${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}-${String(new Date().getDate()).padStart(2, "0")}`);
      attachSpeciesSuggest(qs("#stSpecies"), () => (config.reviry.find((r) => r.id === qs("#stRevir").value) || config.reviry[0]).fishRules?.species);
      fillRevirFields();
    }
    refreshStocking();
  }
  function fillRevirFields() {
    const revir = config.reviry.find((r) => r.id === qs("#stRevir").value) || config.reviry[0];
    qs("#stSub").innerHTML = `<option value="">Celý revír</option>${(revir.subdistrictList || []).map((s) => `<option value="${esc(s.number)}">${esc(s.number)} – ${esc(s.name)}</option>`).join("")}`;
  }
  async function refreshStocking() {
    const revirId = qs("#stockRevir").value;
    try {
      const [{ stocking: rows, ageClasses, newsletter }, budget, stats] = await Promise.all([
        api("/manage/stocking", { query: Object.fromEntries(Object.entries({ year, revirId }).filter(([, v]) => v)) }),
        api("/manage/stocking/budget", { query: { year } }),
        api("/manage/stats", { query: Object.fromEntries(Object.entries({ from: `${year}-01-01`, to: `${year}-12-31`, revirId }).filter(([, v]) => v)) })
      ]);
      stocking = rows;
      if (newsletter) qs("#stockNotifyInfo").textContent = `Novinky odebírá ${newsletter.subscribers} ${newsletter.subscribers === 1 ? "rybář" : newsletter.subscribers >= 2 && newsletter.subscribers <= 4 ? "rybáři" : "rybářů"}.`;
      if (!qs("#stAge").options.length) qs("#stAge").innerHTML = `<option value="">—</option>${ageClasses.map((a) => `<option value="${esc(a)}">${esc(ageLabel(a))}</option>`).join("")}`;
      // Záznamy jsou načtené celé (za rok) – listování je jen překreslí.
      const table = (list, plan) => list.length ? `<table class="data-table"><thead><tr><th>${plan ? "Předpoklad" : "Datum"}</th><th>Revír</th><th>Druh</th><th>Kat.</th><th>Množství</th><th>Ø ryba</th><th>Cena</th><th>Dodavatel</th><th></th></tr></thead><tbody>${list.map((s) => `
        <tr><td data-label="Datum">${esc(short(s.date))}</td><td data-label="Revír">${esc(s.revir)}${s.subdistrict ? ` · ${esc(s.subdistrict)}` : ""}</td><td data-label="Druh"><b>${esc(s.species)}</b></td><td data-label="Kat.">${esc(ageLabel(s.ageClass))}</td>
        <td data-label="Množství">${[s.kg !== null ? kg(s.kg) : "", s.pieces !== null ? `${s.pieces} ks` : ""].filter(Boolean).join(" · ")}</td><td data-label="Ø ryba">${esc(fishSizeText(s))}</td><td data-label="Cena">${s.costHalere !== null ? esc(czk(s.costHalere)) : ""}</td><td data-label="Dodavatel">${esc(s.supplier)}</td>
        <td class="row-actions"><button class="text-button" type="button" data-edit="${s.id}">${plan ? "Upravit / nasadit" : "Upravit"}</button><button class="text-button" type="button" data-delete="${s.id}">Smazat</button></td></tr>`).join("")}</tbody></table>` : '<p class="muted">Žádné záznamy.</p>';
      const draw = (box, plan, label) => {
        box.innerHTML = table(pagerFor(box, label, () => draw(box, plan, label)).slice(rows.filter((s) => Boolean(s.planned) === plan)), plan);
        qsa("[data-edit]", box).forEach((b) => b.addEventListener("click", () => editStocking(stocking.find((s) => s.id === Number(b.dataset.edit)))));
        qsa("[data-delete]", box).forEach((b) => b.addEventListener("click", async () => {
          if (!window.confirm("Smazat záznam zarybnění?")) return;
          try { await api(`/manage/stocking/${b.dataset.delete}`, { method: "DELETE" }); refreshStocking(); } catch (error) { showToast(error.message, "error"); }
        }));
      };
      draw(qs("#stockActual"), false, "Stránky zarybnění");
      draw(qs("#stockPlan"), true, "Stránky plánu zarybnění");
      renderBudget(budget);
      qs("#stockBalance").innerHTML = balanceTable(stats.balance);
      charts.budget(qs("#chartBudget"), { title: `Čerpání rozpočtu ${year}`, rows: budget.budgets.filter((b) => !b.total).map((b) => ({ label: b.revir, spent: b.spentHalere, planned: b.plannedHalere, budget: b.amountHalere })), format: fmtKc });
      charts.bars(qs("#chartStocked"), { title: `Nasazeno ${year} podle druhů (kg)`, orientation: "horizontal", items: topWithOther(stats.stocking.bySpecies, (s) => s.kg, (s) => s.species), format: fmtKg, emptyText: "Zatím žádné zarybnění." });
      balanceChart(qs("#chartStockBalance"), stats.balance, "Uloveno vs. nasazeno (kg)");
    } catch (error) { qs("#stockActual").innerHTML = `<p class="status-error">${esc(error.message)}</p>`; }
  }
  function renderBudget(budget) {
    const left = (b) => (b.amountHalere === null ? null : b.amountHalere - b.spentHalere - b.plannedHalere);
    const leftCell = (b) => (left(b) === null ? "—" : `<b class="${left(b) < 0 ? "over-budget" : ""}">${esc(czk(left(b)))}</b>`);
    const rows = budget.budgets.filter((b) => !b.total);
    const total = budget.budgets.find((b) => b.total);
    qs("#budgetBox").innerHTML = `<h2 class="manage-h2">Rozpočet ${esc(budget.year)}</h2><table class="data-table budget-table"><thead><tr><th>Revír</th><th>Rozpočet (Kč)</th><th>Nasazeno</th><th>Plán</th><th>Zbývá</th><th></th></tr></thead><tbody>${rows.map((b) => `
      <tr><td data-label="Revír">${esc(b.revir)}</td><td data-label="Rozpočet"><input class="budget-input" data-revir="${esc(b.revirId)}" type="number" min="0" step="100" value="${b.amountHalere === null ? "" : b.amountHalere / 100}" placeholder="—"></td>
        <td data-label="Nasazeno">${esc(czk(b.spentHalere))}</td><td data-label="Plán">${esc(czk(b.plannedHalere))}</td><td data-label="Zbývá">${leftCell(b)}</td>
        <td><button class="text-button save-budget" type="button" data-revir="${esc(b.revirId)}">Uložit</button></td></tr>`).join("")}</tbody>
      ${total ? `<tfoot><tr class="total-row"><td data-label="Celkem">${esc(total.revir)} <small class="muted-inline">(součet)</small></td><td data-label="Rozpočet">${total.amountHalere === null ? "—" : esc(czk(total.amountHalere))}</td><td data-label="Nasazeno">${esc(czk(total.spentHalere))}</td><td data-label="Plán">${esc(czk(total.plannedHalere))}</td><td data-label="Zbývá">${leftCell(total)}</td><td></td></tr></tfoot>` : ""}</table>`;
    qsa(".save-budget").forEach((b) => b.addEventListener("click", async () => {
      const input = qs(`.budget-input[data-revir="${b.dataset.revir}"]`);
      try { renderBudget(await api("/manage/stocking/budget", { method: "PUT", body: { year: budget.year, revirId: b.dataset.revir, amountCzk: input.value === "" ? null : Number(input.value) } })); showToast("Rozpočet uložen.", "success"); } catch (error) { showToast(error.message, "error"); }
    }));
  }
  function editStocking(s) {
    qs("#stId").value = s ? s.id : "";
    qs("#stRevir").value = s ? s.revirId : config.reviry[0].id;
    fillRevirFields();
    qs("#stSub").value = s?.subdistrict || "";
    const now = new Date();
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    qs("#stDate").value = short(s?.date || todayIso);
    qs("#stSpecies").value = s?.species || "";
    qs("#stAge").value = s?.ageClass || "";
    qs("#stKg").value = s?.kg ?? "";
    qs("#stPieces").value = s?.pieces ?? "";
    qs("#stAvgLength").value = s?.avgLengthCm ?? "";
    avgWeightHint();
    qs("#stCost").value = s?.costHalere != null ? s.costHalere / 100 : "";
    qs("#stSupplier").value = s?.supplier || "";
    qs("#stNote").value = s?.note || "";
    qs("#stPlanned").checked = Boolean(s?.planned);
    qs("#stockSummary").textContent = s ? (s.planned ? "Úprava plánu (pro nasazení zrušte „Jen plán“ a doplňte skutečné údaje)" : "Úprava záznamu") : "+ Zapsat zarybnění nebo plán";
    qs("#stockBox").open = Boolean(s);
    if (s) qs("#stockBox").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  // Průměrná hmotnost kusu se nezadává – plyne z hmotnosti a počtu kusů.
  function avgWeightHint() {
    const kgValue = Number(qs("#stKg").value);
    const pieces = Number(qs("#stPieces").value);
    const hint = qs("#stAvgWeight");
    hint.textContent = kgValue > 0 && pieces > 0 ? `Ø hmotnost kusu ${fishSizeText({ avgWeightKg: kgValue / pieces }).replace("Ø ", "")}` : "";
    hint.hidden = !hint.textContent;
  }
  async function saveStocking(event) {
    event.preventDefault();
    const button = event.submitter;
    try {
      const id = qs("#stId").value;
      const body = { revirId: qs("#stRevir").value, subdistrict: qs("#stSub").value || null, date: dateInput("stDate", "Datum"), species: qs("#stSpecies").value.trim(), ageClass: qs("#stAge").value,
        kg: qs("#stKg").value, pieces: qs("#stPieces").value, avgLengthCm: qs("#stAvgLength").value, costCzk: qs("#stCost").value, supplier: qs("#stSupplier").value.trim(), note: qs("#stNote").value.trim(), planned: qs("#stPlanned").checked };
      button.disabled = true;
      await api(id ? `/manage/stocking/${id}` : "/manage/stocking", { method: id ? "PUT" : "POST", body });
      showToast(body.planned ? "Plán uložen." : "Zarybnění zapsáno.", "success");
      editStocking(null);
      refreshStocking();
    } catch (error) { showToast(error.message, "error"); } finally { button.disabled = false; }
  }

  // ---------- přehledy a uzávěrky ----------
  const sign = (n) => (n > 0 ? "pos" : n < 0 ? "neg" : "");
  const balanceTable = (rows) => rows.length ? `<table class="data-table"><thead><tr><th>Druh</th><th>Uloveno${window.Mistenka.infoTip("Hmotnost úlovků jen z vyplněných nebo dopočtených hodnot – skutečně odebrané množství může být vyšší.")}</th><th>Nasazeno</th><th>Rozdíl (kg)</th></tr></thead><tbody>${rows.map((b) => `
    <tr><td data-label="Druh"><b>${esc(b.species)}</b></td><td data-label="Uloveno">${esc(b.caughtCount)} ks · ${esc(kg(b.caughtKg))}</td><td data-label="Nasazeno">${b.stockedPieces ? `${esc(b.stockedPieces)} ks · ` : ""}${esc(kg(b.stockedKg))}</td>
    <td data-label="Rozdíl"><b class="bal-${sign(b.balanceKg) || "zero"}">${b.balanceKg > 0 ? "+" : ""}${esc(kg(b.balanceKg))}</b></td></tr>`).join("")}</tbody></table>` : '<p class="muted">Žádné úlovky ani zarybnění.</p>';
  const catchTable = (rows) => (rows.length ? `<table class="data-table"><thead><tr><th>Druh</th><th>Kusů</th><th>Hmotnost</th><th>Prům. délka</th><th>Max. délka</th></tr></thead><tbody>${rows.map((c) => `<tr><td data-label="Druh"><b>${esc(c.species)}</b></td><td data-label="Kusů">${esc(c.count)}</td><td data-label="Hmotnost">${esc(kg(c.weightKg))}${c.weighed < c.count ? ` <small class="muted-inline">(${esc(c.weighed)}/${esc(c.count)} vážených)</small>` : ""}</td><td data-label="Prům. délka">${esc(c.avgLength)} cm</td><td data-label="Max. délka">${esc(c.maxLength)} cm</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Žádné úlovky.</p>');
  // Úlovky a bilance po podrevírech (když data podrevíry mají), jinak jedna tabulka.
  const grouped = (s, render, whole) => (s.groups?.length ? s.groups.map((g) => `<h4 class="report-group">${esc(g.label)}</h4>${render(g)}`).join("") : whole);
  const seasonPeriod = (x) => `${short(x.opensOn)} – ${x.closesOn ? short(x.closesOn) : "probíhá"}`;
  // Z jaké sezony je přehled: navázaný na sezonu, nebo období (a sezony, do kterých zasahuje).
  const seasonInfo = (s) => (s.season
    ? `<div class="report-season">Sezona <b>${esc(s.season.name)}</b> · ${esc(s.season.revir)} · ${esc(seasonPeriod(s.season))}</div>`
    : `<div class="report-season period">Vlastní období ${esc(short(s.from))} – ${esc(short(s.to))} · ${s.seasons?.length ? `zasahuje do sezon: ${s.seasons.map((x) => `<b>${esc(x.name)}</b> (${esc(x.revir)}, ${esc(seasonPeriod(x))})`).join(", ")}` : "mimo sezony"}</div>`);
  function statsHtml(s, title) {
    const sum = s.summary;
    // Rybářský tlak vůči obvyklému (1 = jako obvykle); starší uzávěrky ho nemají.
    const pressureTile = sum.pressure === undefined ? [] : [["Rybářský tlak", pressureLabel(sum.pressure) || "—", "", sum.pressure === null ? "nejde spočítat" : `${czNumber(sum.pressure)}× obvyklého · průměr ${sum.pressureDays} ${sum.pressureDays === 1 ? "dne" : "dní"}`]];
    const tiles = [["Prodané místenky", sum.sold], ["Rybářů", sum.anglers], ...pressureTile, ["Tržby", czk(sum.revenueHalere)], ["Odevzdané", `${sum.returned}${sum.returnedLate ? ` (${sum.returnedLate} opožděně)` : ""}`], ["Čeká na odevzdání", sum.awaitingReturn ? `${sum.awaitingReturn} (do ${short(sum.returnDeadline)})` : 0], ["Neodevzdané (po lhůtě)", sum.unreturned], ["Úlovky", `${s.catches.total} ks · ${kg(s.catches.weightKg)}`], ["Zarybnění", czk(s.stocking.costHalere)], ["Poukazy · zadržené", `${sum.vouchers} · ${sum.seized}`]];
    // Dokud běží lhůta pro odevzdání, čísla se ještě mohou změnit.
    const pendingNote = sum.awaitingReturn ? `<div class="report-pending no-print">Uzávěrka zatím není konečná – ${sum.awaitingReturn} ${sum.awaitingReturn === 1 ? "místenku" : sum.awaitingReturn < 5 ? "místenky" : "místenek"} lze ještě odevzdat (nejpozději ${esc(short(sum.returnDeadline))}). Úlovky z nich se do čísel promítnou po odevzdání; automatická uzávěrka sezony vzniká až po této lhůtě.</div>` : "";
    // Bilance (zeleně/červeně); ostatní přehledové údaje zůstávají černé.
    const money = sum.revenueHalere - s.stocking.costHalere;
    const fishKg = s.balance.reduce((total, b) => total + b.balanceKg, 0);
    tiles.push(["Finanční bilance", `${money > 0 ? "+" : ""}${czk(money)}`, sign(money), "tržby − náklady na zarybnění"], ["Bilance ryb", `${fishKg > 0 ? "+" : ""}${kg(fishKg)}`, sign(fishKg), "nasazeno − uloveno"]);
    return `<div class="report-head"><div><span class="section-kicker">${esc(s.revir)}</span><h2>${esc(title || s.season?.name || `${short(s.from)} – ${short(s.to)}`)}</h2>${s.seasons ? seasonInfo(s) : ""}<small class="muted-inline report-meta">Období ${esc(short(s.from))} – ${esc(short(s.to))} · vytvořeno ${esc(czDateTime(s.generatedAt))}</small></div><div class="report-actions no-print"><button class="secondary-button" type="button" data-report-print>⎙ Tisk / PDF</button><button class="secondary-button" type="button" data-report-csv>↓ CSV</button></div></div>
      ${pendingNote}<div class="kpi-grid">${tiles.map(([label, value, tone, hint]) => `<div class="kpi${tone ? ` kpi-${tone}` : ""}"><small>${esc(label)}</small><b>${esc(value)}</b>${hint ? `<em>${esc(hint)}</em>` : ""}</div>`).join("")}</div>
      <div class="viz-root viz-grid-2"><div class="viz-card" data-chart="tickets"></div><div class="viz-card" data-chart="money"></div><div class="viz-card" data-chart="species"></div><div class="viz-card" data-chart="balance"></div></div>
      <h3>Úlovky podle druhů</h3>${grouped(s, (g) => catchTable(g.catches.bySpecies), catchTable(s.catches.bySpecies))}
      ${s.bySubdistrict?.length ? `<h3>Tržby</h3><table class="data-table"><thead><tr><th>Revír</th><th>Podrevír</th><th>Místenky</th><th>Tržby</th><th>Úlovky</th></tr></thead><tbody>${s.bySubdistrict.map((b) => `<tr><td data-label="Revír">${esc(b.revir)}</td><td data-label="Podrevír"><b>${esc(b.label)}</b></td><td data-label="Místenky">${esc(b.tickets)}</td><td data-label="Tržby">${esc(czk(b.revenueHalere))}</td><td data-label="Úlovky">${esc(b.catches)}</td></tr>`).join("")}</tbody></table>` : ""}
      <h3>Uloveno vs. nasazeno</h3>${grouped(s, (g) => balanceTable(g.balance), balanceTable(s.balance))}
      <h3>Po měsících</h3>${s.byMonth.length ? `<table class="data-table"><thead><tr><th>Měsíc</th><th>Místenky</th><th>Úlovky</th><th>Tržby</th><th>Zarybnění</th></tr></thead><tbody>${s.byMonth.map((m) => `<tr><td data-label="Měsíc">${esc(monthName(m.month))}</td><td data-label="Místenky">${esc(m.tickets)}</td><td data-label="Úlovky">${esc(m.catches)}</td><td data-label="Tržby">${esc(czk(m.revenueHalere))}</td><td data-label="Zarybnění">${esc(czk(m.stockingHalere))}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Žádná data.</p>'}`;
  }
  // ---------- tisk a CSV uzávěrky ----------
  // Stejná data jako na obrazovce, ale bez grafů: tisk = přehledné černobílé tabulky (v okně pro tisk / uložení
  // jako PDF), CSV = sekce pod sebou (středník, BOM, desetinná čárka – Excel v češtině).
  const reportTitle = (s, title) => title || s.season?.name || `${short(s.from)} – ${short(s.to)}`;
  const periodText = (s) => (s.season ? `Sezona: ${s.season.name} (${s.season.revir}, ${seasonPeriod(s.season)})` : `Vlastní období ${short(s.from)} – ${short(s.to)}${s.seasons?.length ? ` · sezony: ${s.seasons.map((x) => x.name).join(", ")}` : ""}`);
  // Jednotná data pro tisk i CSV: souhrn a tabulky { title, head, rows, numeric (indexy číselných sloupců) }.
  function reportTables(s) {
    const sum = s.summary;
    const money = sum.revenueHalere - s.stocking.costHalere;
    const fishKg = s.balance.reduce((total, b) => total + b.balanceKg, 0);
    const summary = [
      ["Prodané místenky", sum.sold, "count"], ["Rybářů", sum.anglers, "count"],
      ...(sum.pressure === undefined ? [] : [["Rybářský tlak (průměr dnů vůči obvyklému)", sum.pressure, "ratio"]]), ["Tržby", sum.revenueHalere, "czk"],
      ["Odevzdané místenky", sum.returned, "count"], ["– z toho opožděně", sum.returnedLate, "count"],
      ["Čeká na odevzdání", sum.awaitingReturn, "count"], ["Neodevzdané (po lhůtě)", sum.unreturned, "count"],
      ["Úlovky", s.catches.total, "pcs"], ["Hmotnost úlovků", s.catches.weightKg, "kg"], ["Náklady na zarybnění", s.stocking.costHalere, "czk"],
      ["Poukazy", sum.vouchers, "count"], ["Zadržené místenky", sum.seized, "count"]
    ];
    // Bilance zvlášť (v tisku samostatné rámečky s rozpisem): hodnota = první položka − druhá.
    const stockedKg = s.balance.reduce((total, b) => total + b.stockedKg, 0);
    const caughtKg = s.balance.reduce((total, b) => total + b.caughtKg, 0);
    const balances = [
      { title: "Finanční bilance", value: money, kind: "czk", hint: "tržby − zarybnění", parts: [["Tržby", sum.revenueHalere, "czk"], ["Náklady na zarybnění", s.stocking.costHalere, "czk"]] },
      { title: "Bilance ryb", value: fishKg, kind: "kg", hint: "nasazeno − uloveno", parts: [["Nasazeno", stockedKg, "kg"], ["Uloveno", caughtKg, "kg"]] }
    ];
    const groups = s.groups?.length ? s.groups : [{ label: "", catches: s.catches, balance: s.balance }];
    const withGroup = s.groups?.length > 0;
    const tables = [];
    tables.push({ title: "Úlovky podle druhů", head: [...(withGroup ? ["Revír / podrevír"] : []), "Druh", "Kusů", "Hmotnost (kg)", "Vážených ks", "Prům. délka (cm)", "Max. délka (cm)"],
      rows: groups.flatMap((g) => g.catches.bySpecies.map((c) => [...(withGroup ? [g.label] : []), c.species, c.count, c.weightKg, c.weighed, c.avgLength, c.maxLength])), numericFrom: withGroup ? 2 : 1 });
    if (s.bySubdistrict?.length) tables.push({ title: "Tržby po podrevírech", head: ["Revír", "Podrevír", "Místenky", "Tržby (Kč)", "Úlovky"],
      rows: s.bySubdistrict.map((b) => [b.revir, b.label, b.tickets, { czk: b.revenueHalere }, b.catches]), numericFrom: 2 });
    tables.push({ title: "Uloveno vs. nasazeno", head: [...(withGroup ? ["Revír / podrevír"] : []), "Druh", "Uloveno ks", "Uloveno (kg)", "Nasazeno ks", "Nasazeno (kg)", "Rozdíl (kg)"],
      rows: groups.flatMap((g) => g.balance.map((b) => [...(withGroup ? [g.label] : []), b.species, b.caughtCount, b.caughtKg, b.stockedPieces || 0, b.stockedKg, b.balanceKg])), numericFrom: withGroup ? 2 : 1 });
    tables.push({ title: "Po měsících", head: ["Měsíc", "Místenky", "Úlovky", "Tržby (Kč)", "Zarybnění (Kč)"],
      rows: s.byMonth.map((m) => [monthName(m.month), m.tickets, m.catches, { czk: m.revenueHalere }, { czk: m.stockingHalere }]), numericFrom: 1 });
    return { summary, balances, tables };
  }
  const czNumber = (n, digits = 2) => (Math.round((Number(n) || 0) * 10 ** digits) / 10 ** digits).toLocaleString("cs-CZ", { maximumFractionDigits: digits });
  function summaryText(value, kind) {
    if (kind === "czk") return czk(value);
    if (kind === "kg") return `${czNumber(value)} kg`;
    if (kind === "pcs") return `${czNumber(value, 0)} ks`;
    if (kind === "ratio") return value === null ? "—" : `${pressureLabel(value)} (${czNumber(value)}×)`;
    return czNumber(value, 0);
  }
  const cellText = (v) => (v && typeof v === "object" && "czk" in v ? czNumber(v.czk / 100) : typeof v === "number" ? czNumber(v) : String(v ?? ""));
  function printReport(s, title) {
    const w = window.open("", "_blank", "width=900,height=1000");
    if (!w) return showToast("Prohlížeč zablokoval okno pro tisk – povolte vyskakovací okna.", "error");
    const { summary, balances, tables } = reportTables(s);
    const sum = s.summary;
    const signed = (value, kind) => `${value > 0 ? "+" : ""}${summaryText(value, kind).replace(/^-/, "−")}`;
    const table = (t) => `<h2>${esc(t.title)}</h2>${t.rows.length ? `<table><thead><tr>${t.head.map((h, i) => `<th${i >= t.numericFrom ? ' class="num"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${t.rows.map((r) => `<tr>${r.map((v, i) => `<td${i >= t.numericFrom ? ' class="num"' : ""}>${esc(cellText(v))}</td>`).join("")}</tr>`).join("")}</tbody></table>` : '<p class="empty">Žádná data.</p>'}`;
    w.document.write(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><title>${esc(reportTitle(s, title))}</title><style>
      @page{size:A4;margin:14mm 14mm 16mm}
      *{box-sizing:border-box}
      body{font-family:system-ui,"Segoe UI",Arial,sans-serif;color:#000;margin:0;padding:16px;font-size:11.5px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      @media print{body{padding:0}}
      header{border-bottom:2px solid #000;padding-bottom:8px;margin-bottom:12px}
      .org{font-size:10px;text-transform:uppercase;letter-spacing:.06em}
      h1{font-size:20px;margin:3px 0 4px}
      .meta{font-size:11px;line-height:1.5}
      .note{border:1.5px solid #000;padding:6px 9px;margin:10px 0;font-size:11px}
      h2{font-size:13px;text-transform:uppercase;letter-spacing:.05em;margin:16px 0 5px;break-after:avoid}
      table{width:100%;border-collapse:collapse;break-inside:auto}
      tr{break-inside:avoid}
      th,td{padding:4px 7px;text-align:left;vertical-align:top;border-bottom:1px solid #000}
      thead th{border-top:1.5px solid #000;border-bottom:1.5px solid #000;font-weight:700;font-size:10.5px}
      td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
      .summary{width:auto;min-width:60%}
      .summary td:first-child{padding-right:28px}
      .summary td{border-bottom:1px dotted #000}
      .balances{display:grid;grid-template-columns:1fr 1fr;gap:12px;break-inside:avoid}
      .balance{border:1.5px solid #000;border-radius:6px;padding:9px 12px 8px}
      .balance .label{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
      .balance .hint{font-size:10px;font-weight:400;text-transform:none;letter-spacing:0}
      .balance .value{font-size:22px;font-weight:700;margin:3px 0 6px;font-variant-numeric:tabular-nums}
      .balance table td{border-bottom:1px dotted #000;padding:3px 0}
      .balance table tr:last-child td{border-bottom:0}
      .empty{margin:2px 0;font-style:italic}
      footer{margin-top:18px;border-top:1px solid #000;padding-top:5px;font-size:9.5px}
    </style></head><body>
      <header><div class="org">${esc(config.organization?.name || "")}</div><h1>${esc(reportTitle(s, title))}</h1>
        <div class="meta">Revír: <b>${esc(s.revir)}</b><br>${esc(periodText(s))}<br>Období ${esc(short(s.from))} – ${esc(short(s.to))} · data ze dne ${esc(czDateTime(s.generatedAt))}</div></header>
      ${sum.awaitingReturn ? `<div class="note"><b>Uzávěrka není konečná:</b> ${esc(sum.awaitingReturn)} místenek lze ještě odevzdat (nejpozději ${esc(short(sum.returnDeadline))}); úlovky z nich se do čísel promítnou po odevzdání.</div>` : ""}
      <h2>Souhrn</h2><table class="summary"><tbody>${summary.map(([label, value, kind]) => `<tr><td>${esc(label)}</td><td class="num"><b>${esc(summaryText(value, kind))}</b></td></tr>`).join("")}</tbody></table>
      <h2>Bilance</h2><div class="balances">${balances.map((b) => `<div class="balance"><div class="label">${esc(b.title)} <span class="hint">(${esc(b.hint)})</span></div><div class="value">${esc(signed(b.value, b.kind))}</div>
        <table><tbody>${b.parts.map(([label, value, kind], i) => `<tr><td>${i ? "− " : ""}${esc(label)}</td><td class="num">${esc(summaryText(value, kind))}</td></tr>`).join("")}</tbody></table></div>`).join("")}</div>
      ${tables.map(table).join("")}
      <footer>Hmotnost úlovků jen z vyplněných nebo dopočtených hodnot – skutečně odebrané množství může být vyšší. · Vytištěno ${esc(new Date().toLocaleString("cs-CZ", { timeZone: "Europe/Prague" }))}</footer>
    </body></html>`);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 300);
  }
  function downloadReportCsv(s, title) {
    const { summary, balances, tables } = reportTables(s);
    const csvCell = (v) => { const text = v && typeof v === "object" && "czk" in v ? (v.czk / 100).toFixed(2).replace(".", ",") : typeof v === "number" ? String(v).replace(".", ",") : String(v ?? ""); return /[;"\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text; };
    const summaryValue = (value, kind) => (kind === "czk" ? { czk: value } : value);
    const unit = { czk: " (Kč)", kg: " (kg)", pcs: " (ks)", count: "", ratio: "" };
    const lines = [
      ["Uzávěrka", reportTitle(s, title)], ["Organizace", config.organization?.name || ""], ["Revír", s.revir], ["Období", `${short(s.from)} – ${short(s.to)}`], ["", periodText(s)], ["Data ze dne", czDateTime(s.generatedAt)],
      [], ["Souhrn"], ["Ukazatel", "Hodnota"], ...summary.flatMap(([label, value, kind]) => (kind === "ratio"
        ? [[label, value === null ? "" : pressureLabel(value)], [`${label} (× obvyklého)`, value ?? ""]] : [[`${label}${unit[kind]}`, summaryValue(value, kind)]])),
      ...balances.map((b) => [`${b.title}${unit[b.kind]} – ${b.hint}`, summaryValue(b.value, b.kind)]),
      ...tables.flatMap((t) => [[], [t.title], t.head, ...t.rows])
    ];
    const csv = "﻿" + lines.map((row) => row.map(csvCell).join(";")).join("\r\n") + "\r\n";
    const slug = reportTitle(s, title).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "uzaverka";
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${slug}-${s.from}-${s.to}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function bindReportActions(root, s, title) {
    qs("[data-report-print]", root)?.addEventListener("click", () => printReport(s, title));
    qs("[data-report-csv]", root)?.addEventListener("click", () => downloadReportCsv(s, title));
  }
  function renderStatsCharts(s, root) {
    const el = (name) => qs(`[data-chart="${name}"]`, root);
    const months = s.byMonth;
    charts.bars(el("tickets"), { title: "Prodané místenky po měsících", items: months.map((m) => ({ label: monthName(m.month), short: `${Number(m.month.slice(5, 7))}/${m.month.slice(2, 4)}`, value: m.tickets })), format: fmtCount });
    charts.grouped(el("money"), { title: "Tržby a zarybnění po měsících (Kč)", categories: months.map((m) => monthName(m.month)), series: [{ name: "Tržby", values: months.map((m) => m.revenueHalere) }, { name: "Zarybnění", values: months.map((m) => m.stockingHalere) }], format: fmtKc });
    charts.bars(el("species"), { title: "Úlovky podle druhů (ks)", orientation: "horizontal", items: topWithOther(s.catches.bySpecies, (c) => c.count, (c) => c.species), format: fmtCount, emptyText: "Žádné úlovky." });
    balanceChart(el("balance"), s.balance, "Uloveno vs. nasazeno (kg)");
  }
  async function loadReports(reportId) {
    await ensureConfig();
    const panel = qs("#reportsPanel");
    if (!qs("#statsForm")) {
      const y = new Date().getFullYear();
      panel.innerHTML = `
        <form class="stats-filters no-print" id="statsForm" novalidate>
          <div class="stats-row"><span class="stats-label">Vlastní období</span><input id="sFrom" class="date-input" inputmode="numeric" maxlength="10" value="1. 1. ${y}" aria-label="Od"><input id="sTo" class="date-input" inputmode="numeric" maxlength="10" value="31. 12. ${y}" aria-label="Do"><select id="sRevir" aria-label="Revír">${revirOptions()}</select><button class="secondary-button" type="submit">Zobrazit období</button></div>
          <div class="stats-row"><span class="stats-label">Sezona</span><select id="sSeason" aria-label="Sezona"></select><button class="primary-button" type="button" id="saveReport">Uložit jako uzávěrku</button></div>
        </form>
        <div id="statsOut" class="report-body"></div>
        <h2 class="manage-h2 no-print">Uzávěrky</h2><p class="field-help no-print">Po skončení sezony (a lhůty pro odevzdání) se uzávěrka sezony vytvoří automaticky a příjemci upozornění dostanou e-mail. Ruční uzávěrku uložíte za vybranou sezonu, nebo za vlastní období (i přes více sezon).</p><div id="reportList" class="no-print"></div>`;
      await loadSeasonOptions();
      // Přehled je buď za sezonu (výběr), nebo za vlastní období (data nahoře, i přes více sezon); ukládá se ten zobrazený.
      qs("#sSeason").addEventListener("change", () => { statsMode = qs("#sSeason").value ? "season" : "period"; showStats(); });
      qs("#statsForm").addEventListener("submit", (e) => { e.preventDefault(); statsMode = "period"; showStats(); });
      qs("#saveReport").addEventListener("click", async (e) => {
        const button = e.currentTarget;
        try {
          const seasonId = statsMode === "season" ? qs("#sSeason").value : "";
          const seasonName = seasonId ? qs("#sSeason").selectedOptions[0].dataset.name : "";
          const name = window.prompt("Název uzávěrky:", seasonId ? `Uzávěrka – ${seasonName}` : `Uzávěrka ${qs("#sFrom").value} – ${qs("#sTo").value}`);
          if (name === null) return;
          button.disabled = true;
          const body = seasonId ? { name, seasonId: Number(seasonId) } : { name, from: dateInput("sFrom", "Od"), to: dateInput("sTo", "Do"), revirId: qs("#sRevir").value || null };
          const report = await api("/manage/reports", { method: "POST", body });
          showToast("Uzávěrka uložena.", "success");
          listReports();
          showReport(report.id);
        } catch (error) { showToast(error.message, "error"); } finally { button.disabled = false; }
      });
    }
    listReports();
    if (reportId) showReport(reportId); else showStats();
  }
  // Výběr přehledu: sezony (výchozí probíhající, jinak nejnovější), nebo vlastní období.
  let statsMode = "season";
  async function loadSeasonOptions() {
    const select = qs("#sSeason");
    let seasons = [];
    try { seasons = (await api("/manage/seasons")).seasons; } catch { /* bez sezon jen vlastní období */ }
    const current = seasons.find((x) => x.state === "open") || seasons[0];
    select.innerHTML = seasons.length ? seasons.map((x) => `<option value="${x.id}" data-name="${esc(x.name)}"${x === current ? " selected" : ""}>${esc(`${x.name} · ${x.revirName} · ${short(x.opensOn)} – ${x.closesOn ? short(x.closesOn) : "probíhá"}`)}</option>`).join("") : '<option value="">Zatím žádná sezona</option>';
    select.disabled = !seasons.length;
    statsMode = seasons.length ? "season" : "period";
  }
  async function showStats() {
    try {
      const seasonId = statsMode === "season" ? qs("#sSeason").value : "";
      const query = seasonId ? { seasonId } : Object.fromEntries(Object.entries({ from: dateInput("sFrom", "Od"), to: dateInput("sTo", "Do"), revirId: qs("#sRevir").value }).filter(([, v]) => v));
      const s = await api("/manage/stats", { query });
      qs("#statsOut").innerHTML = statsHtml(s);
      renderStatsCharts(s, qs("#statsOut"));
      bindReportActions(qs("#statsOut"), s);
    } catch (error) { qs("#statsOut").innerHTML = `<p class="status-error">${esc(error.message)}</p>`; }
  }
  async function listReports() {
    try {
      const { reports } = await api("/manage/reports");
      qs("#reportList").innerHTML = reports.length ? `<table class="data-table"><thead><tr><th>Název</th><th>Sezona</th><th>Revír</th><th>Období</th><th>Typ</th><th>Vytvořeno</th></tr></thead><tbody>${pagerFor(qs("#reportList"), "Stránky uzávěrek", listReports).slice(reports).map((r) => `
        <tr class="clickable" data-report="${r.id}"><td data-label="Název"><b>${esc(r.name)}</b></td><td data-label="Sezona">${r.season ? esc(r.season) : '<span class="muted-inline">vlastní období</span>'}</td><td data-label="Revír">${esc(r.revir)}</td><td data-label="Období">${esc(short(r.from))} – ${esc(short(r.to))}</td><td data-label="Typ">${r.kind === "season" ? '<span class="badge badge-info">sezona</span>' : "ruční"}</td><td data-label="Vytvořeno">${esc(czDateTime(r.createdAt))}</td></tr>`).join("")}</tbody></table>` : '<p class="muted">Zatím žádné uzávěrky.</p>';
      qsa("[data-report]").forEach((row) => row.addEventListener("click", () => showReport(row.dataset.report)));
    } catch (error) { qs("#reportList").innerHTML = `<p class="status-error">${esc(error.message)}</p>`; }
  }
  async function showReport(id) {
    try {
      const report = await api(`/manage/reports/${id}`);
      qs("#statsOut").innerHTML = `<div class="info-box no-print">Uložená uzávěrka – data ze dne vytvoření. <button class="text-button inline-link" type="button" id="backToStats">Zpět na aktuální přehled</button></div>${statsHtml(report.data, report.name)}`;
      renderStatsCharts(report.data, qs("#statsOut"));
      bindReportActions(qs("#statsOut"), report.data, report.name);
      qs("#backToStats").addEventListener("click", showStats);
      history.replaceState(null, "", `#reports/${id}`);
      qs("#statsOut").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) { showToast(error.message, "error"); }
  }

  window.MistenkaReports = { loadStocking, loadReports };
})();
