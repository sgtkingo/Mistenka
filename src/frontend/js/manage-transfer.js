// Manažerský portál – Admin → Import/Export: celé nastavení (organizace, platby, revíry, pravidla druhů, mapy)
// do souboru JSON a zpět. Import nejdřív ukáže přehled změn (zkouška na serveru), uloží až po potvrzení.
(function () {
  const { qs, qsa, esc, api, showToast, czDateTime } = window.Mistenka;
  const PARTS = [
    { key: "organization", label: "Organizace", help: "název a kontakty, pravidla prodeje a odevzdání, kontroly, limity a blokace, ochrana údajů" },
    { key: "payment", label: "Platební údaje", help: "číslo účtu, příjemce, rezervace před platbou (token Fio se nepřenáší)" },
    { key: "reviry", label: "Revíry", help: "podrevíry, ceny a místa, doba lovu, texty a pravidla" },
    { key: "species", label: "Míry, váhy a hájení", help: "pravidla druhů ryb" },
    { key: "maps", label: "Mapy revírů", help: "zakreslené hranice, úseky a místa" }
  ];
  const STORE_KEY = "mistenka.transferParts";
  let view = null; // /manage/settings – názvy revírů a počty pro popisky
  let pending = null; // { pkg, fileName, parts, result }
  let bound = false;

  function storedParts() {
    try {
      const list = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
      if (Array.isArray(list)) return PARTS.map((p) => p.key).filter((key) => list.includes(key));
    } catch { /* bez úložiště = vše */ }
    return PARTS.map((p) => p.key);
  }
  function storeParts(list) { try { localStorage.setItem(STORE_KEY, JSON.stringify(list)); } catch { /* jen pohodlí */ } }

  async function load() {
    renderImport();
    if (!bound) bind();
    try { view = await api("/manage/settings"); } catch (error) { view = null; showToast(error.message); }
    renderExportParts();
  }

  // ---------- export ----------
  function counts() {
    if (!view) return {};
    return {
      reviry: `${view.reviry.length} ${plural(view.reviry.length, "revír", "revíry", "revírů")}`,
      species: `${view.species.length} ${plural(view.species.length, "sada", "sady", "sad")} pravidel`,
      maps: `${view.maps.filter((m) => m.data).length} ${plural(view.maps.filter((m) => m.data).length, "mapa", "mapy", "map")}`
    };
  }
  const plural = (n, one, few, many) => (n === 1 ? one : n >= 2 && n <= 4 ? few : many);
  function renderExportParts() {
    const chosen = storedParts();
    const count = counts();
    qs("#transferParts").innerHTML = `${PARTS.map((p) => `<label class="transfer-part"><input type="checkbox" value="${p.key}"${chosen.includes(p.key) ? " checked" : ""}>
        <span><b>${esc(p.label)}</b>${count[p.key] ? ` <span class="transfer-count">${esc(count[p.key])}</span>` : ""}<small>${esc(p.help)}</small></span></label>`).join("")}
      <div class="transfer-part-tools"><button class="text-button" type="button" data-parts="all">Vybrat vše</button><button class="text-button" type="button" data-parts="none">Zrušit výběr</button></div>`;
    qsa("#transferParts input").forEach((input) => input.addEventListener("change", () => { storeParts(exportParts()); exportSummary(); }));
    qsa("#transferParts [data-parts]").forEach((b) => b.addEventListener("click", () => {
      qsa("#transferParts input").forEach((input) => { input.checked = b.dataset.parts === "all"; });
      storeParts(exportParts());
      exportSummary();
    }));
    exportSummary();
  }
  const exportParts = () => qsa("#transferParts input:checked").map((input) => input.value);
  function exportSummary() {
    const n = exportParts().length;
    qs("#transferExportHint").textContent = n === PARTS.length ? "Celé nastavení do souboru JSON" : n ? `Vybráno ${n} z ${PARTS.length} částí` : "Vyberte, co exportovat";
    qs("#transferExport").disabled = !n;
    qs("#transferConfigState").textContent = n === PARTS.length ? "vše" : `${n} z ${PARTS.length}`;
  }
  async function doExport() {
    const parts = exportParts();
    if (!parts.length) { qs("#transferConfig").open = true; return showToast("Vyberte, co exportovat."); }
    const button = qs("#transferExport");
    button.disabled = true;
    try {
      const pkg = await api("/manage/settings/export", { query: { parts: parts.join(",") } });
      const slug = String(view?.organization?.data?.organization?.shortName || "mistenka").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "mistenka";
      const url = URL.createObjectURL(new Blob([JSON.stringify(pkg, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `nastaveni-${slug}-${pkg.exportedAt.slice(0, 10)}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Nastavení je stažené.");
    } catch (error) { showToast(error.message); } finally { exportSummary(); }
  }

  // ---------- import ----------
  async function readFile(file) {
    let pkg;
    try { pkg = JSON.parse(await file.text()); } catch { return showToast("Soubor není platný JSON."); }
    if (pkg?.format !== "mistenka-settings" || !pkg.data) return showToast("Soubor není export nastavení Místenky.");
    const parts = PARTS.map((p) => p.key).filter((key) => pkg.data[key] !== undefined);
    if (!parts.length) return showToast("Soubor neobsahuje žádné nastavení.");
    pending = { pkg, fileName: file.name, parts, result: null };
    await preview();
  }
  async function preview() {
    const panel = qs("#transferImportPanel");
    if (!pending.parts.length) { pending.result = null; return renderImport(); }
    panel.querySelector("[data-import-go]")?.setAttribute("disabled", "");
    try {
      pending.result = await api("/manage/settings/import", { method: "POST", body: { package: pending.pkg, parts: pending.parts, dryRun: true } });
      pending.error = "";
    } catch (error) { pending.result = null; pending.error = error.message; }
    renderImport();
  }
  function scopeLabel(scope) {
    const id = scope.slice(scope.indexOf(":") + 1);
    const revirName = () => pending.pkg.data.reviry?.find((r) => r.id === id)?.name || view?.reviry.find((r) => r.id === id)?.data.name || id;
    if (scope.startsWith("revir:")) return revirName();
    if (scope.startsWith("map:")) return revirName();
    if (scope.startsWith("species:")) return pending.pkg.data.species?.[id]?.name || id;
    return "";
  }
  const STATUS = { new: "nový", changed: "změna", same: "beze změny", skipped: "přeskočeno – revír tu není" };
  function partChanges(key) {
    const prefix = { organization: "organization", payment: "payment", reviry: "revir:", species: "species:", maps: "map:" }[key];
    return (pending.result?.changes || []).filter((c) => (prefix.endsWith(":") ? c.scope.startsWith(prefix) : c.scope === prefix));
  }
  function partSummary(key) {
    if (!pending.parts.includes(key)) return "neimportuje se";
    const list = partChanges(key);
    if (!pending.result) return "";
    const n = (status) => list.filter((c) => c.status === status).length;
    const bits = [n("changed") && `${n("changed")} ${plural(n("changed"), "změna", "změny", "změn")}`, n("new") && `${n("new")} ${plural(n("new"), "nový", "nové", "nových")}`, n("skipped") && `${n("skipped")} přeskočeno`].filter(Boolean);
    return bits.length ? bits.join(", ") : "beze změny";
  }
  function renderImport() {
    const panel = qs("#transferImportPanel");
    if (!pending) { panel.innerHTML = ""; return; }
    const { pkg } = pending;
    const changed = (pending.result?.changes || []).filter((c) => c.status === "new" || c.status === "changed");
    const paymentChange = changed.some((c) => c.scope === "payment");
    const available = PARTS.filter((p) => pkg.data[p.key] !== undefined);
    panel.innerHTML = `<div class="transfer-import">
      <div class="transfer-import-head"><div><h3>Import ze souboru</h3>
        <p class="muted-inline"><b>${esc(pending.fileName)}</b>${pkg.organization ? ` · ${esc(pkg.organization)}` : ""}${pkg.exportedAt ? ` · exportováno ${esc(czDateTime(pkg.exportedAt))}` : ""}</p></div>
        <button class="text-button" type="button" data-import-cancel>Zrušit</button></div>
      <p class="field-help">Vyberte části k importu. Uloží se jen to, co se liší od současného nastavení – každá část jako nová verze, kterou lze v historii vrátit. Nic se nemaže (revír, který v souboru chybí, zůstane).</p>
      <div class="transfer-import-parts">${available.map((p) => {
        const list = pending.parts.includes(p.key) ? partChanges(p.key).filter((c) => c.status !== "same" && c.scope.includes(":")) : [];
        const summary = partSummary(p.key);
        const isChange = partChanges(p.key).some((c) => c.status === "new" || c.status === "changed");
        return `<label class="transfer-part"><input type="checkbox" value="${p.key}"${pending.parts.includes(p.key) ? " checked" : ""}>
          <span><b>${esc(p.label)}</b> <span class="transfer-count${pending.parts.includes(p.key) && isChange ? " is-change" : ""}">${esc(summary)}</span>
          ${list.length ? `<small>${list.map((c) => `${esc(scopeLabel(c.scope))} <i>(${esc(STATUS[c.status])})</i>`).join(", ")}</small>` : ""}</span></label>`;
      }).join("")}</div>
      ${pending.error ? `<p class="status-error">${esc(pending.error)}</p>` : ""}
      ${paymentChange ? '<div class="info-box info-warning"><b>Mění se platební údaje:</b> nové objednávky se budou platit podle importovaných údajů a všichni admini dostanou e-mail.</div>' : ""}
      <div class="settings-footer"><input id="transferNote" maxlength="200" value="${esc(`Import: ${pending.fileName}`.slice(0, 200))}" aria-label="Poznámka k importu">
        <button class="primary-button" type="button" data-import-go${changed.length && !pending.error ? "" : " disabled"}>${changed.length ? `Importovat ${changed.length} ${plural(changed.length, "část", "části", "částí")}` : "Není co importovat"}</button></div>
    </div>`;
    qsa(".transfer-import-parts input", panel).forEach((input) => input.addEventListener("change", () => {
      pending.parts = qsa(".transfer-import-parts input:checked", panel).map((i) => i.value);
      preview();
    }));
    qs("[data-import-cancel]", panel).addEventListener("click", () => { pending = null; renderImport(); });
    qs("[data-import-go]", panel).addEventListener("click", doImport);
  }
  async function doImport() {
    const changed = pending.result.changes.filter((c) => c.status === "new" || c.status === "changed");
    if (!window.confirm(`Importovat ${changed.length} ${plural(changed.length, "část", "části", "částí")} nastavení ze souboru ${pending.fileName}? Každou změnu lze vrátit v historii dané části.`)) return;
    const button = qs("[data-import-go]");
    button.disabled = true;
    try {
      const result = await api("/manage/settings/import", { method: "POST", body: { package: pending.pkg, parts: pending.parts, note: qs("#transferNote").value.trim() } });
      pending = null;
      renderImport();
      view = result.settings || view;
      renderExportParts();
      showToast(`Importováno: ${result.imported} ${plural(result.imported, "část", "části", "částí")} nastavení.`);
    } catch (error) { button.disabled = false; showToast(error.message); }
  }

  function bind() {
    bound = true;
    qs("#transferExport").addEventListener("click", doExport);
    qs("#transferImport").addEventListener("click", () => qs("#transferFile").click());
    qs("#transferFile").addEventListener("change", (event) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (file) readFile(file);
    });
  }

  window.MistenkaTransfer = { load };
})();
