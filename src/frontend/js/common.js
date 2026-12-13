// Sdílené funkce všech stránek Místenky.
(function () {
  const API_BASE = (window.MISTENKA_ENV && window.MISTENKA_ENV.apiBase) || "/api";
  const MONTHS = ["ledna", "února", "března", "dubna", "května", "června", "července", "srpna", "září", "října", "listopadu", "prosince"];
  const WEEKDAYS = ["neděle", "pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota"];
  const WEEKDAYS_SHORT = ["ne", "po", "út", "st", "čt", "pá", "so"];

  const qs = (selector, root = document) => root.querySelector(selector);
  const qsa = (selector, root = document) => [...root.querySelectorAll(selector)];

  // Escapování všeho, co se vkládá do HTML (jména, kódy, texty z konfigurace).
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

  class ApiError extends Error {
    constructor(message, status, code) { super(message); this.status = status; this.code = code; }
  }

  // ---------- přihlášený uživatel ----------
  // Relace je v HttpOnly cookie; měnící požadavky nesou CSRF token z GET /auth/me.
  let sessionPromise = null;
  let csrfToken = null;
  function loadSession(force = false) {
    if (force || !sessionPromise) {
      sessionPromise = rawApi("/auth/me").then((data) => { csrfToken = data.csrf; return data.user; }).catch(() => { csrfToken = null; return null; });
    }
    return sessionPromise;
  }
  // Po přihlášení / odhlášení: odpověď { user, csrf }.
  function setSession(data) {
    csrfToken = data?.csrf || null;
    sessionPromise = Promise.resolve(data?.user || null);
    renderUserMenu(data?.user || null);
  }
  // Změna údajů uživatele ve stejné relaci (CSRF token zůstává).
  function setSessionUser(user) {
    sessionPromise = Promise.resolve(user);
    renderUserMenu(user);
  }
  const hasRole = (user, role) => Boolean(user?.roles?.includes(role));
  const isStaff = (user) => hasRole(user, "manager") || hasRole(user, "admin");

  // Volání API. Prefix může obsahovat "?" (WordPress: /?rest_route=/mistenka/v1), proto se query skládá ručně.
  async function api(path, options = {}) {
    const method = options.method || "GET";
    if (method === "GET") return rawApi(path, options);
    await loadSession();
    try {
      return await rawApi(path, options);
    } catch (error) {
      if (error.code !== "csrf_failed") throw error;
      await loadSession(true); // relace se mezitím změnila (jiná záložka) – jeden nový pokus
      return rawApi(path, options);
    }
  }
  async function rawApi(path, { method = "GET", body, token, memberId, query } = {}) {
    const started = Date.now();
    const logApi = (result) => logEvent("api", `${method} ${maskPath(path)} → ${result} (${Date.now() - started} ms)`);
    let url = API_BASE + path;
    if (query) {
      const params = new URLSearchParams(query).toString();
      if (params) url += (url.includes("?") ? "&" : "?") + params;
    }
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers["X-Mistenka-Token"] = token;
    if (memberId) headers["X-Mistenka-Member-Id"] = memberId;
    if (method !== "GET" && csrfToken) headers["X-Mistenka-Csrf"] = csrfToken;
    let response;
    try {
      response = await fetch(url, { method, headers, credentials: "same-origin", body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      logApi("síť nedostupná");
      throw new ApiError("Server je nedostupný. Zkontrolujte připojení a zkuste to znovu.", 0, "network");
    }
    let data = null;
    try { data = await response.json(); } catch { /* prázdná nebo neplatná odpověď */ }
    logApi(response.ok ? response.status : `${response.status} ${data?.code || "error"}`);
    if (!response.ok) throw new ApiError(data?.error || "Požadavek se nepodařilo dokončit.", response.status, data?.code || "error");
    return data;
  }
  // Stažení souboru z API (PDF místenky) se stejnými přihlašovacími údaji jako api(); uloží ho pod filename.
  async function downloadFile(path, { token, memberId, filename } = {}) {
    const headers = {};
    if (token) headers["X-Mistenka-Token"] = token;
    if (memberId) headers["X-Mistenka-Member-Id"] = memberId;
    let response;
    try { response = await fetch(API_BASE + path, { headers, credentials: "same-origin" }); } catch { throw new ApiError("Server je nedostupný. Zkontrolujte připojení a zkuste to znovu.", 0, "network"); }
    logEvent("api", `GET ${maskPath(path)} → ${response.status}`);
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ApiError(data?.error || "Soubor se nepodařilo stáhnout.", response.status, data?.code || "error");
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = filename || "soubor";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  let configPromise = null;
  function loadConfig() {
    configPromise ||= api("/config").then((config) => { if (config.testMode) showTestModeStrip(config); return config; });
    return configPromise;
  }
  // Testovací režim: pruh nahoře na každé stránce (web běží nad testovací databází, místenky neplatí).
  function showTestModeStrip(config) {
    const show = () => {
      if (document.getElementById("testModeStrip")) return;
      const strip = document.createElement("div");
      strip.id = "testModeStrip";
      strip.className = "test-mode-strip";
      strip.setAttribute("role", "status");
      strip.innerHTML = `<b>Testovací režim</b> – místenky z tohoto webu neopravňují k lovu. ${config.payment?.mode === "fio" ? "<b>Platby jsou skutečné – peníze se opravdu převádějí.</b>" : "Platby se jen simulují."}`;
      document.body.prepend(strip);
    };
    if (document.body) show(); else document.addEventListener("DOMContentLoaded", show);
  }

  // Výběr revíru: ?revir=<id>, jinak jediný revír v konfiguraci.
  function selectedRevir(config) {
    const id = new URLSearchParams(location.search).get("revir");
    if (id) return config.reviry.find((revir) => revir.id === id) || null;
    return config.reviry.length === 1 ? config.reviry[0] : null;
  }
  function revirUrl(page, revir, config) {
    return config.reviry.length > 1 && revir ? `${page}?revir=${encodeURIComponent(revir.id)}` : page;
  }

  // ---------- formátování ----------
  const parseIso = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d, 12)); };
  function czDate(iso, { weekday = false, year = true } = {}) {
    const date = parseIso(iso);
    const text = `${date.getUTCDate()}. ${MONTHS[date.getUTCMonth()]}${year ? ` ${date.getUTCFullYear()}` : ""}`;
    return weekday ? `${WEEKDAYS[date.getUTCDay()]} ${text}` : text;
  }
  function dayInfo(iso, todayIso) {
    const date = parseIso(iso);
    const diff = Math.round((date - parseIso(todayIso)) / 86400000);
    const name = WEEKDAYS[date.getUTCDay()];
    return {
      label: diff === 0 ? "Dnes" : diff === 1 ? "Zítra" : name.charAt(0).toUpperCase() + name.slice(1),
      short: `${WEEKDAYS_SHORT[date.getUTCDay()]} ${date.getUTCDate()}. ${date.getUTCMonth() + 1}.`
    };
  }
  const czk = (halere) => `${(halere / 100).toLocaleString("cs-CZ", { maximumFractionDigits: 2 })} Kč`;
  const czDateTime = (iso) => new Date(iso).toLocaleString("cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
  function fishingHours(revir, iso) {
    const month = Number(iso.slice(5, 7));
    const rule = (revir.fishingHours || []).find((item) => item.months.includes(month));
    return rule ? `${rule.from}–${rule.to}` : "";
  }
  // Datum narození v českém tvaru (d.m.rrrr) – nativní <input type=date> se řídí jazykem prohlížeče, ne stránky.
  function parseCzDate(value) {
    const m = String(value || "").trim().match(/^(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*(\d{4})$/);
    if (!m) return "";
    const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    const d = new Date(`${iso}T12:00:00Z`);
    return d.getUTCDate() === Number(m[1]) && d.getUTCMonth() + 1 === Number(m[2]) ? iso : "";
  }
  const formatCzDate = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso || "") ? `${Number(iso.slice(8))}. ${Number(iso.slice(5, 7))}. ${iso.slice(0, 4)}` : "");
  // Kalendářní výběr pro všechna textová data (.date-input): text zůstává v českém tvaru, tlačítko otevře nativní kalendář.
  function attachDatePicker(input) {
    if (input.dataset.picker || input.autocomplete === "bday" || input.dataset.noPicker !== undefined || input.type !== "text" && input.type !== "") return;
    input.dataset.picker = "1";
    const wrap = document.createElement("span");
    wrap.className = "date-wrap";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const native = document.createElement("input");
    native.type = "date";
    native.tabIndex = -1;
    native.className = "date-native";
    native.setAttribute("aria-hidden", "true");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "date-pick";
    button.title = "Vybrat v kalendáři";
    button.setAttribute("aria-label", "Vybrat datum v kalendáři");
    button.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
    wrap.append(native, button);
    button.addEventListener("click", () => {
      if (input.disabled || input.readOnly) return;
      native.value = parseCzDate(input.value) || "";
      try { native.showPicker(); } catch { native.focus(); native.click(); }
    });
    native.addEventListener("change", () => {
      if (!native.value) return;
      input.value = formatCzDate(native.value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  function enhanceDateInputs(root = document) { root.querySelectorAll?.("input.date-input").forEach(attachDatePicker); }
  if (typeof document !== "undefined") {
    const start = () => {
      enhanceDateInputs();
      new MutationObserver((list) => list.forEach((m) => m.addedNodes.forEach((n) => { if (n.nodeType === 1) { if (n.matches("input.date-input")) attachDatePicker(n); else enhanceDateInputs(n); } }))).observe(document.body, { childList: true, subtree: true });
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
    // Automatické tečky při psaní data (.date-input): „02“ → „02.“, „2.03“ → „2.03.“, třetí číslice bez tečky ji
    // doplní („020“ → „02.0“), vložené „02031985“ → „02.03.1985“, tečka navíc po automatické se sloučí. Jen při psaní
    // na konec pole (mazání a úpravy uprostřed nechává být). Zachycení ve fázi capture – ostatní posluchače už vidí
    // upravenou hodnotu.
    document.addEventListener("input", (event) => {
      const input = event.target;
      if (!input.matches?.("input.date-input") || !String(event.inputType || "").startsWith("insert")) return;
      const value = input.value;
      if (input.selectionStart !== value.length) return;
      let next = value.replace(/^(\d{2})(\d{2})(\d{4})$/, "$1.$2.$3").replace(/^(\d{2})(\d)$/, "$1.$2").replace(/^(\d{1,2}\.)(\d{2})(\d)$/, "$1$2.$3").replace(/\.\.$/, ".");
      if (/^\d{2}$|^\d{1,2}\.\d{2}$/.test(next)) next += ".";
      if (next !== value) { input.value = next; input.setSelectionRange(next.length, next.length); }
    }, true);
  }
  // Heslo: alespoň 8 znaků a shoda s potvrzením. Vrátí chybovou zprávu, nebo "".
  const PASSWORD_MIN = 8;
  function passwordProblem(password, confirmation) {
    if (password.length < PASSWORD_MIN) return `Heslo musí mít alespoň ${PASSWORD_MIN} znaků.`;
    if (password !== confirmation) return "Hesla se neshodují.";
    return "";
  }
  // Číslo členské legitimace: 8 číslic pod čárovým kódem, mezery se ignorují.
  const normalizeMemberId = (value) => String(value || "").replace(/\s+/g, "");
  const isMemberId = (value) => /^\d{8}$/.test(normalizeMemberId(value));
  // ---------- pravidla druhů ryb (stejná logika jako server, viz docs/API.md) ----------
  function findSpecies(rules, name) {
    const key = String(name || "").trim().toLowerCase();
    if (!key || !rules) return null;
    return rules.species.find((s) => s.name.toLowerCase() === key || (s.aliases || []).some((alias) => alias.toLowerCase() === key)) || null;
  }
  const czMonthDay = (md) => `${Number(md.slice(3))}. ${Number(md.slice(0, 2))}.`;
  const seasonText = (season) => (season.from === "01-01" && season.to === "12-31" ? "celoročně" : `${czMonthDay(season.from)}–${czMonthDay(season.to)}`);
  function inClosedSeason(species, isoDate) {
    const md = isoDate.slice(5);
    return (species.closedSeasons || []).find(({ from, to }) => (from <= to ? md >= from && md <= to : md >= from || md <= to)) || null;
  }
  function catchProblem(species, length, fishingDate) {
    const season = inClosedSeason(species, fishingDate);
    if (season) return season.from === "01-01" && season.to === "12-31" ? "Celoročně hájen – vraťte zpět" : `V době hájení (${seasonText(season)}) – vraťte zpět`;
    if (species.minLength && length && length < species.minLength) return `Podměrečná ryba (minimum ${species.minLength} cm)`;
    if (species.releaseFromLength && length >= species.releaseFromLength) return `Od ${species.releaseFromLength} cm se musí vrátit`;
    return "";
  }
  // Hlídání nereálných měr a vah (rules.plausibility, stejná logika jako server): odlehlé pozorování = délka nad
  // obvyklým maximem druhu, nebo zapsaná hmotnost víc než weightTolerance× (a o víc než 0,5 kg) mimo odhad z délky.
  const czNum = (n) => String(n).replace(".", ",");
  function catchOutlier(rules, species, length, weight, weightEstimated) {
    const p = rules?.plausibility;
    if (!species || !p?.enabled || !(length > 0)) return "";
    if (species.maxLength && length > species.maxLength) return `Neobvyklá délka – obvyklé maximum druhu je ${czNum(species.maxLength)} cm`;
    if (weight > 0 && !weightEstimated && species.weightFactor) {
      const expected = species.weightFactor * length ** 3 / 100000;
      const ratio = weight / expected;
      if ((ratio > p.weightTolerance || ratio < 1 / p.weightTolerance) && Math.abs(weight - expected) > 0.5) return `Hmotnost neodpovídá délce – obvykle kolem ${czNum(Math.round(expected * 10) / 10)} kg`;
    }
    return "";
  }
  // Obecná horní hranice délky a hmotnosti jedné ryby (při vypnutém hlídání jen technická hranice 1000).
  const catchLimits = (rules) => (rules?.plausibility?.enabled ? { maxLength: rules.plausibility.maxLength, maxWeight: rules.plausibility.maxWeight } : { maxLength: 1000, maxWeight: 1000 });
  // Podrevír místenky (vybraný při nákupu), u starších místenek podrevíry revíru (ticketSubdistricts), např. "1 – Petr 1".
  function subdistrictLabel(revir, ticket = null) {
    if (ticket?.subdistrict) return ticket.subdistrict.label;
    const numbers = Array.isArray(revir?.ticketSubdistricts) ? revir.ticketSubdistricts : [];
    return numbers.map((number) => {
      const item = (revir.subdistrictList || []).find((s) => String(s.number) === String(number));
      return item?.name ? `${number} – ${item.name}` : String(number);
    }).join(", ");
  }
  // ---------- GPS a místo lovu ----------
  // Revír bez podrevírů má společnou GPS; s podrevíry má GPS každý podrevír (společná je jen záložní).
  const hasGps = (gps) => Boolean(gps) && Number.isFinite(Number(gps.lat)) && Number.isFinite(Number(gps.lon));
  const gpsText = (gps) => gps.label || `${Number(gps.lat).toFixed(5)}, ${Number(gps.lon).toFixed(5)}`;
  const mapyUrl = (lat, lon, zoom = 16) => `https://mapy.cz/zakladni?source=coor&id=${encodeURIComponent(lon)}%2C${encodeURIComponent(lat)}&x=${encodeURIComponent(lon)}&y=${encodeURIComponent(lat)}&z=${zoom}`;
  const gpsLink = (gps, zoom = 16) => `<a href="${esc(mapyUrl(gps.lat, gps.lon, zoom))}" target="_blank" rel="noreferrer">${esc(gpsText(gps))} ↗</a>`;
  // Místo lovu místenky: vybraný podrevír s jeho GPS (bez ní záložní GPS revíru), jinak celý revír a GPS revíru.
  function fishingPlace(revir, number) {
    if (number !== undefined && number !== null && number !== "") {
      const item = (revir?.subdistrictList || []).find((s) => String(s.number) === String(number));
      const label = item?.name ? `${number} – ${item.name}` : String(number);
      return { subdistrict: true, label, title: `Podrevír ${label}`, gps: hasGps(item?.gps) ? item.gps : hasGps(revir?.gps) ? revir.gps : null };
    }
    return { subdistrict: false, label: revir?.name || "", title: `Celý revír ${revir?.name || ""}`, gps: hasGps(revir?.gps) ? revir.gps : null };
  }
  // GPS k zobrazení u revíru: s podrevíry GPS jednotlivých podrevírů, jinak (nebo když je žádný nemá) společná GPS.
  function gpsPlaces(revir) {
    const sale = (revir?.ticketSubdistricts || []).map(String);
    const subs = (revir?.subdistrictList || []).filter((s) => hasGps(s.gps));
    if (subs.length) return subs.map((s) => ({ label: s.name ? `${s.number} – ${s.name}` : String(s.number), gps: s.gps, closed: sale.length > 0 && !sale.includes(String(s.number)) }));
    return hasGps(revir?.gps) ? [{ label: "", gps: revir.gps, closed: false }] : [];
  }
  // Ikona prutu s plovákem: zelená = na podrevír lze koupit místenku, červená přeškrtnutá = místenka není.
  const rodIcon = (closed, size = 22) => `<svg class="sub-rod${closed ? " closed" : ""}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="${closed ? "Na tomto podrevíru místenka není" : "Na tento podrevír lze zakoupit místenku"}"><title>${closed ? "Na tomto podrevíru místenka není!" : "Na tento podrevír lze zakoupit místenku"}</title><path d="M3 21 16 3"/><path d="M16 3c2 3 3 6 3 9"/><ellipse cx="19" cy="15" rx="2" ry="3"/><path d="M11 21c1.3-1 2.7-1 4 0s2.7 1 4 0"/>${closed ? '<path d="M3 3l18 18" stroke-width="2.4"/>' : ""}</svg>`;
  const gpsListHtml = (revir) => gpsPlaces(revir).map((p) => `<span class="gps-line">${p.label ? `<b>${esc(p.label)}</b> ` : ""}${gpsLink(p.gps)}${p.label ? ` ${rodIcon(p.closed, 16)}` : ""}</span>`).join("");
  const subdistrictTitle = (revir, ticket = null) => (!ticket?.subdistrict && (revir?.ticketSubdistricts || []).length > 1 ? "Podrevíry" : "Podrevír");
  // Rybářský tlak slovně podle poměru k obvyklému (API pressure): pásma pro portál, účet rybáře, tisk i grafy.
  // [horní mez, název, krátký název do grafu]; meze 0,3 a 0,8 patří do vyššího pásma, 1,2 a 1,6 do nižšího.
  const PRESSURE_LEVELS = [[0.3, "Ani noha", "Ani noha"], [0.8, "Slabší", "Slabší"], [1.2, "Obvyklý tlak", "Obvyklý"], [1.6, "Silný tlak", "Silný"], [Infinity, "Extrémní tlak", "Extrémní"]];
  const pressureLabel = (ratio) => (ratio === null || ratio === undefined ? null
    : PRESSURE_LEVELS.find(([max], i) => (i < 2 ? ratio < max : ratio <= max))[1]);
  const plural = (n, one, few, many) => (n === 1 ? one : n >= 2 && n <= 4 ? few : many);

  // ---------- přístup držitele ----------
  // Token z odkazu (#t=...) má přednost; uloží se, aby fungoval i po obnovení stránky.
  const TOKENS_KEY = "mistenkaTokens";
  function readTokens() { try { return JSON.parse(localStorage.getItem(TOKENS_KEY) || "{}"); } catch { return {}; } }
  function saveToken(code, token) {
    try { const tokens = readTokens(); tokens[code] = token; localStorage.setItem(TOKENS_KEY, JSON.stringify(tokens)); } catch { /* bez úložiště */ }
  }
  function credentialsFor(code) {
    const hashToken = new URLSearchParams(location.hash.slice(1)).get("t");
    if (hashToken) {
      saveToken(code, hashToken);
      history.replaceState(null, "", location.pathname + location.search);
      return { token: hashToken };
    }
    const token = readTokens()[code];
    let memberId = "";
    try { memberId = sessionStorage.getItem(`mistenkaMemberId:${code}`) || ""; } catch { /* bez úložiště */ }
    return { token: token || "", memberId };
  }
  function rememberMemberId(code, memberId) {
    try { sessionStorage.setItem(`mistenkaMemberId:${code}`, memberId); } catch { /* bez úložiště */ }
  }

  // ---------- QR kódy (knihovna vendor/qrcode.js) ----------
  function qrMatrix(text) {
    const qr = window.qrcode(0, "M");
    qr.addData(text, "Byte");
    qr.make();
    const size = qr.getModuleCount();
    return { size, isDark: (row, col) => qr.isDark(row, col) };
  }
  function qrSvg(text, label) {
    const { size, isDark } = qrMatrix(text);
    const margin = 2;
    let path = "";
    for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) if (isDark(row, col)) path += `M${col + margin},${row + margin}h1v1h-1z`;
    const total = size + margin * 2;
    return `<svg class="qr-svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="${esc(label || "QR kód")}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
  }
  // ---------- tisk a PDF místenky (lístek, černobílý) ----------
  // Jeden vzhled pro tisk (printTicketSlip) i PDF (server: src/node/lib/ticket-pdf.js, includes/TicketPdf.php –
  // stažení i příloha e-mailu) – místenka z webu i ručně vystavená bez e-mailu:
  // kód, údaje, QR s krátkým vysvětlením a jen adresa webu (žádné dlouhé odkazy), termín a postup odevzdání.
  // Interaktivní informace (GPS, mapa, odkazy) jsou jen v e-mailu. qr = { url, title, text }; returnText = jak odevzdat.
  // Pruh pod kódem pro místenku, která neplatí k lovu (stav), nebo z testovacího webu.
  const SLIP_STATES = { expired_returned: "ODEVZDANÁ", seized: "ZADRŽENÁ", cancelled: "ZRUŠENÁ", closed_unreturned: "NEODEVZDANÁ", payment_expired: "NEZAPLACENÁ", pending_payment: "ČEKÁ NA PLATBU" };
  function slipData(ticket, { organization = "", qr, returnText, testMode = false }) {
    const deadline = ticket.returnDeadline ? new Date(Date.parse(ticket.returnDeadline) - 1).toLocaleDateString("cs-CZ", { timeZone: "Europe/Prague" }) : "";
    const revirName = [ticket.revir?.name, ticket.revir?.number ? `č. ${ticket.revir.number}` : ""].filter(Boolean).join(" · ");
    return {
      organization, code: ticket.code, qr, returnText,
      site: new URL(".", location.href).href.replace(/^https?:\/\//, "").replace(/\/$/, ""),
      rows: [["Rybář", `${ticket.firstName} ${ticket.lastName}`], ["Č. legitimace", ticket.memberId], ["Revír", revirName], ...(ticket.subdistrict ? [["Podrevír", ticket.subdistrict.label]] : []), ["Den lovu", czDate(ticket.date, { weekday: true })]],
      returnTitle: `Odevzdání úlovků${deadline ? ` do ${deadline}` : ""}`,
      band: SLIP_STATES[ticket.status] ? `${SLIP_STATES[ticket.status]} · NEPLATÍ K LOVU` : testMode ? "TESTOVACÍ VERZE · NEPLATÍ K LOVU" : "",
      receipt: ticket.receipt || "" // poznámka o dokladu (server, receiptOf)
    };
  }
  // Místenka z webu: QR na kontrolu platnosti (porybný ji ověří, rybář vidí stav) – bez přístupového odkazu, aby
  // vytištěný papír nikomu nedovolil odevzdat za rybáře.
  function issuedSlipOptions(ticket) {
    return {
      qr: { url: ticketCheckUrl(ticket.code), title: "Kontrola platnosti", text: "Po naskenování QR se zobrazí, zda místenka platí – slouží i porybnému při kontrole." },
      returnText: ticket.email
        ? "Po skončení lovu zapište ponechané ryby (i když jste nic neponechali) odkazem z e-mailu s místenkou, nebo na webu místenky zvolte „Vrátit místenku“ a zadejte kód a číslo legitimace."
        : "Po skončení lovu zapište ponechané ryby (i když jste nic neponechali): na webu místenky zvolte „Vrátit místenku“ a zadejte kód a číslo legitimace."
    };
  }
  // Tisk v novém okně. Vrací false, když prohlížeč okno zablokoval.
  function printTicketSlip(ticket, options) {
    const d = slipData(ticket, options);
    const w = window.open("", "_blank", "width=480,height=760");
    if (!w) { showToast("Prohlížeč zablokoval okno pro tisk – povolte vyskakovací okna.", "error"); return false; }
    w.document.write(`<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Místenka ${esc(d.code)}</title><style>
      @page{size:A5 portrait;margin:8mm}
      *{box-sizing:border-box}
      body{font-family:system-ui,"Segoe UI",Arial,sans-serif;color:#000;margin:16px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .card{border:1.5px solid #000;border-radius:8px;max-width:340px;overflow:hidden}
      .head{padding:12px 16px 10px;border-bottom:1.5px solid #000}
      .org{font-size:10.5px;text-transform:uppercase;letter-spacing:.06em;line-height:1.35}
      h1{font-size:17px;margin:3px 0 0;letter-spacing:.02em}
      .code-box{padding:12px 16px 4px;text-align:center}
      .label{font-size:10.5px;text-transform:uppercase;letter-spacing:.08em}
      .code{font:700 38px/1.1 ui-monospace,"Cascadia Mono",Consolas,monospace;letter-spacing:6px;margin:2px 0 0;padding-left:6px}
      .band{background:#000;color:#fff;text-align:center;font-size:12px;font-weight:700;letter-spacing:.12em;padding:5px 8px;margin-top:8px}
      table{width:100%;border-collapse:collapse;margin:8px 0 2px;font-size:13px}
      th,td{padding:5px 16px;border-top:1px dotted #000;text-align:left;vertical-align:top}
      th{font-weight:400;width:42%;white-space:nowrap}td{font-weight:600}
      .qr-box{display:flex;gap:12px;align-items:center;padding:12px 16px;border-top:1.5px solid #000}
      .qr-box svg{width:118px;height:118px;flex:none;display:block}
      .qr-box b{display:block;font-size:13.5px;margin-bottom:3px}
      .qr-box p{font-size:12px;line-height:1.4;margin:0}
      .site{font-weight:600;word-break:break-all;margin-top:4px!important}
      .return{padding:10px 16px 12px;border-top:1.5px solid #000;font-size:12px;line-height:1.45}
      .return b{font-size:13px}
      .receipt{padding:7px 16px 9px;border-top:1px dotted #000;font-size:10px;line-height:1.35}
      @media print{body{margin:0}.card{margin:0 auto;zoom:var(--fit,1)}}
    </style></head><body><div class="card">
      <div class="head"><div class="org">${esc(d.organization)}</div><h1>Místenka k lovu</h1></div>
      <div class="code-box"><div class="label">Kód místenky</div><div class="code">${esc(d.code)}</div></div>${d.band ? `<div class="band">${esc(d.band)}</div>` : ""}
      <table>${d.rows.map(([label, value]) => `<tr><th>${esc(label)}</th><td>${esc(value)}</td></tr>`).join("")}</table>
      <div class="qr-box">${qrSvg(d.qr.url, "QR kód místenky")}
        <div><b>${esc(d.qr.title)}</b><p>${esc(d.qr.text)}</p><p class="site">${esc(d.site)}</p></div></div>
      <div class="return"><b>${esc(d.returnTitle)}</b><br>${esc(d.returnText)}</div>${d.receipt ? `<div class="receipt">${esc(d.receipt)}</div>` : ""}
    </div></body></html>`);
    w.document.close();
    // Tisk na A5: lístek (340 px) zvětšit, aby vyplnil stránku – na šířku i na výšku (tisknutelná plocha 132 × 194 mm).
    const card = w.document.querySelector(".card");
    const mm = 96 / 25.4;
    const fit = Math.min((132 * mm) / card.offsetWidth, (194 * mm) / card.offsetHeight) * 0.97;
    w.document.documentElement.style.setProperty("--fit", fit.toFixed(3));
    w.focus();
    setTimeout(() => w.print(), 300);
    return true;
  }
  const printIssuedTicket = (ticket, organization, testMode = false) => printTicketSlip(ticket, { organization, testMode, ...issuedSlipOptions(ticket) });
  // ---------- čtečka QR kódu místenky (kamera) ----------
  // Dekódování: vestavěné BarcodeDetector (Chrome/Edge na Androidu, macOS), jinde knihovna jsQR (vendor/jsqr.js,
  // načte se až při prvním skenování) – funguje tak i v Safari na iPhonu a ve Firefoxu. Kamera vyžaduje HTTPS.
  const qrScanSupported = () => Boolean(navigator.mediaDevices?.getUserMedia) && window.isSecureContext;
  let jsQrPromise = null;
  function loadJsQr() {
    jsQrPromise ||= new Promise((resolve, reject) => {
      if (window.jsQR) return resolve(window.jsQR);
      const script = document.createElement("script");
      // Stejný adresář jako common.js (funguje i ve WordPress pluginu).
      script.src = new URL("../vendor/jsqr.js", document.currentScript?.src || qs('script[src*="common.js"]')?.src || location.href).href;
      script.onload = () => resolve(window.jsQR);
      script.onerror = () => { jsQrPromise = null; reject(new Error("Čtečku QR se nepodařilo načíst.")); };
      document.head.append(script);
    });
    return jsQrPromise;
  }
  // Vrátí funkci, která ze snímku videa přečte QR kódy jako [{ text, format }] (tvar, který čeká scanWithCamera).
  async function qrDecoder(video) {
    if ("BarcodeDetector" in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats?.();
        if (!formats || formats.includes("qr_code")) {
          const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
          return async () => (await detector.detect(video)).map((r) => ({ text: r.rawValue, format: "qr_code" }));
        }
      } catch { /* přejde na jsQR */ }
    }
    const jsQR = await loadJsQr();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    return async () => {
      if (!video.videoWidth) return [];
      const scale = Math.min(1, 640 / video.videoWidth); // menší snímek = rychlejší dekódování na mobilu
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const result = jsQR(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: "dontInvert" });
      return result ? [{ text: result.data, format: "qr_code" }] : [];
    };
  }
  // Z textu QR vytáhne kód místenky: odkaz …status.html?code=KÓD, nebo samotný kód.
  function codeFromQr(text) {
    const value = String(text || "").trim();
    try {
      const fromUrl = new URL(value).searchParams.get("code");
      if (fromUrl && /^[A-Z0-9]{6}$/i.test(fromUrl)) return fromUrl.toUpperCase();
    } catch { /* není odkaz */ }
    return /^[A-Z0-9]{6}$/i.test(value) ? value.toUpperCase() : "";
  }
  // ---------- 2FA: klíč, záložní kódy ----------
  const formatRecoveryCode = (raw) => { const c = raw.slice(0, 10); return c.length > 5 ? `${c.slice(0, 5)}-${c.slice(5)}` : c; };
  // Pole kódu 2FA: šestimístný kód z aplikace, nebo záložní kód „abcde-fghjk“ (přepínač pod polem).
  function setRecoveryMode(input, on) {
    input.dataset.mode = on ? "recovery" : "";
    input.inputMode = on ? "text" : "numeric";
    input.maxLength = on ? 11 : 6;
    input.placeholder = on ? "abcde-fghjk" : "123456";
    input.autocomplete = on ? "off" : "one-time-code";
    const toggle = document.querySelector(`[data-recovery-for="${input.id}"]`);
    if (toggle) toggle.textContent = on ? "Použít kód z aplikace" : RECOVERY_TOGGLE;
  }
  const RECOVERY_TOGGLE = "Nemáte aplikaci u sebe? Použít záložní kód";
  const recoveryToggle = (inputId) => `<button class="text-button recovery-toggle" type="button" data-recovery-for="${inputId}">${RECOVERY_TOGGLE}</button>`;
  document.addEventListener("click", (event) => {
    const toggle = event.target.closest?.("[data-recovery-for]");
    const input = toggle && document.getElementById(toggle.dataset.recoveryFor);
    if (!input) return;
    setRecoveryMode(input, input.dataset.mode !== "recovery");
    input.value = "";
    input.focus();
  });
  document.addEventListener("click", async (event) => {
    const button = event.target.closest?.("[data-copy]");
    if (!button) return;
    try { await navigator.clipboard.writeText(button.dataset.copy); showToast("Zkopírováno.", "success"); }
    catch { showToast("Kopírování se nepovedlo – označte text a zkopírujte ho ručně.", "warning"); }
  });

  // Klíč pro ruční zadání do ověřovací aplikace a nápověda pro ty, kdo nemají chytrý telefon.
  const twoFactorKeyHtml = (secret) => `<p>1. Přidejte účet do ověřovací aplikace – v telefonu naskenujte QR kód (Google Authenticator, Microsoft Authenticator, Aegis…), jinde zadejte klíč ručně:</p>
    <div class="secret-row"><code class="secret">${esc(secret.replace(/(.{4})/g, "$1 ").trim())}</code><button class="text-button" type="button" data-copy="${esc(secret)}">Kopírovat klíč</button></div>
    <details class="no-phone"><summary>Nemáte chytrý telefon?</summary>
      <p>Ověřovací aplikace nemusí být v telefonu. Stačí jedna z těchto možností – v každé zvolte ruční přidání účtu a vložte klíč výše:</p>
      <ul>
        <li><b>Klíčenka YubiKey 5 + aplikace <a href="https://www.yubico.com/products/yubico-authenticator/" target="_blank" rel="noopener">Yubico Authenticator</a></b> (Windows, macOS, Linux; klíčenka cca 1 500 Kč) – nejbezpečnější: klíč zůstane v klíčence a kód se ukáže, jen když je zasunutá.</li>
        <li><b><a href="https://keepassxc.org/" target="_blank" rel="noopener">KeePassXC</a></b> (zdarma) – správce hesel v počítači; u záznamu zvolte <i>TOTP → Nastavit TOTP</i>.</li>
        <li><b>Rozšíření prohlížeče <a href="https://authenticator.cc/" target="_blank" rel="noopener">Authenticator</a></b> (zdarma; Chrome, Edge, Firefox) – kód se ukáže po kliknutí na ikonu rozšíření.</li>
      </ul>
      <p class="field-help">Klíč nikomu neposílejte – kdo ho zná, vytvoří si stejné kódy. Po zapnutí dostanete i záložní kódy pro případ ztráty zařízení.</p>
    </details>`;

  // Záložní kódy se ukážou jen jednou (server ukládá jen jejich otisk) – stáhnout, vytisknout, zkopírovat.
  function recoveryCodesHtml(codes, { doneLabel = "", replaced = false } = {}) {
    return `<div class="recovery-codes">
      <p class="recovery-title"><b>Záložní kódy</b> – uložte si je hned, znovu se nezobrazí.</p>
      <p class="field-help">Každý kód platí jednou. Zadáte ho místo kódu z aplikace, když nemáte po ruce telefon, počítač ani klíčenku s ověřovací aplikací. Vytiskněte si je, nebo je uložte jinam než do zařízení s aplikací.${replaced ? " <b>Dřívější záložní kódy tímto přestaly platit.</b>" : ""}</p>
      <ol class="recovery-list">${codes.map((code) => `<li><code>${esc(code)}</code></li>`).join("")}</ol>
      <div class="recovery-actions"><button class="secondary-button" type="button" data-recovery-action="download">Stáhnout (.txt)</button><button class="secondary-button" type="button" data-recovery-action="print">Vytisknout</button><button class="secondary-button" type="button" data-copy="${esc(codes.join("\n"))}">Kopírovat</button></div>
      ${doneLabel ? `<label class="recovery-saved"><input type="checkbox" data-recovery-saved> Kódy mám bezpečně uložené</label><button class="primary-button" type="button" data-recovery-done disabled>${esc(doneLabel)}</button>` : ""}
    </div>`;
  }
  function bindRecoveryCodes(root, codes, { account = "", onDone = null } = {}) {
    const org = document.title.split("·").pop().trim();
    const lines = [`Místenka – záložní kódy dvoufázového ověření${account ? ` (${account})` : ""}`, `Vytvořeno: ${new Date().toLocaleString("cs-CZ")}`,
      "Každý kód lze použít jen jednou, místo kódu z ověřovací aplikace.", "", ...codes.map((code, i) => `${String(i + 1).padStart(2, " ")}. ${code}`)];
    root.querySelector('[data-recovery-action="download"]')?.addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([`${lines.join("\r\n")}\r\n`], { type: "text/plain;charset=utf-8" }));
      a.download = "mistenka-zalozni-kody.txt";
      document.body.append(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    });
    root.querySelector('[data-recovery-action="print"]')?.addEventListener("click", () => {
      const w = window.open("", "_blank", "width=520,height=700");
      if (!w) return showToast("Prohlížeč zablokoval okno pro tisk – povolte vyskakovací okna.", "warning");
      w.document.write(`<!doctype html><meta charset="utf-8"><title>Záložní kódy</title><style>body{font:14px/1.5 sans-serif;margin:24px}h1{font-size:18px;margin:0 0 4px}ol{font:16px/2 monospace}p{margin:0 0 6px;color:#444}</style><h1>Místenka – záložní kódy</h1><p>${esc(account || org)}</p><p>${esc(lines[1])}</p><p>${esc(lines[2])}</p><ol>${codes.map((code) => `<li>${esc(code)}</li>`).join("")}</ol>`);
      w.document.close();
      w.focus();
      w.print();
    });
    const saved = root.querySelector("[data-recovery-saved]");
    const done = root.querySelector("[data-recovery-done]");
    saved?.addEventListener("change", () => { done.disabled = !saved.checked; });
    done?.addEventListener("click", () => onDone?.());
  }

  // Nápověda ⓘ po najetí / fokusu (doplňující vysvětlení k poli, sloupci nebo nadpisu).
  const infoTip = (text) => `<span class="info-tip" tabindex="0" role="img" aria-label="${esc(text)}" data-tip="${esc(text)}">i</span>`;
  // Vložení do pole kódu místenky / jednorázového kódu: z PDF se kód kopíruje s mezerami („C C R 3 D 8“),
  // které by se započítaly do maxlength a kód uřízly. Vezmou se jen písmena a číslice (u odkazu kód z ?code=).
  // Do pole kódu 2FA lze vložit i záložní kód (10 znaků, písmena) – pole se samo přepne.
  document.addEventListener("paste", (event) => {
    const input = event.target.closest?.(".code-input, .otp-input");
    if (!input) return;
    const text = event.clipboardData?.getData("text") || "";
    let cleaned;
    if (input.classList.contains("otp-input")) {
      const raw = text.toLowerCase().replace(/[^a-z0-9]/g, "");
      const recovery = input.dataset.mode === "recovery" || /[a-z]/.test(raw) || raw.length === 10;
      if (recovery) setRecoveryMode(input, true);
      cleaned = recovery ? formatRecoveryCode(raw) : raw.slice(0, 6);
    } else cleaned = codeFromQr(text) || text.replace(/[^A-Za-z0-9]/g, "").slice(0, 6).toUpperCase();
    if (!cleaned) return;
    event.preventDefault();
    input.value = cleaned;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const CAMERA_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 4 7.2 6H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-3.2L15 4H9Zm3 4.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Zm0 2a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/></svg>';
  // Společný dialog s kamerou: decoderFactory(video) vrací funkci → [{ text, format }], parse(text) → hodnota nebo "".
  // onMiss(text, format) může vrátit nápovědu, když se načte kód, který nevyhovuje.
  function scanWithCamera({ title, hint, wide = false, decoderFactory, parse, onMiss = () => "" }) {
    const overlay = document.createElement("div");
    overlay.className = "qr-scan-overlay";
    overlay.innerHTML = `<div class="qr-scan-box" role="dialog" aria-label="${esc(title)}"><div class="qr-scan-video${wide ? " barcode" : ""}"><video playsinline muted></video><span class="qr-scan-frame"></span></div>
      <p class="qr-scan-hint">${esc(hint)}</p><button type="button" class="secondary-button">Zrušit</button></div>`;
    document.body.append(overlay);
    const video = overlay.querySelector("video");
    const hintEl = overlay.querySelector(".qr-scan-hint");
    let stream = null;
    let stopped = false;
    const stop = () => { stopped = true; stream?.getTracks().forEach((t) => t.stop()); overlay.remove(); };
    return new Promise((resolve) => {
      const finish = (result) => { stop(); resolve(result); };
      overlay.querySelector("button").addEventListener("click", () => finish(null));
      overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(null); });
      (async () => {
        try {
          // Vyšší rozlišení pomáhá u tenkých čar čárového kódu.
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: wide ? 1920 : 1280 } }, audio: false });
          if (stopped) return stream.getTracks().forEach((t) => t.stop());
          video.srcObject = stream;
          await video.play();
          const decode = await decoderFactory(video);
          const tick = async () => {
            if (stopped) return;
            try {
              for (const { text, format } of await decode()) {
                const value = parse(text);
                if (value) return finish({ value, format });
                const miss = onMiss(text, format);
                if (miss) hintEl.textContent = miss;
              }
            } catch { /* snímek ještě není připravený */ }
            setTimeout(tick, 200);
          };
          tick();
        } catch (error) {
          finish(null);
          showToast(error.name === "NotAllowedError" ? "Přístup ke kameře byl zamítnut. Povolte ho v prohlížeči, nebo údaj opište." : error.message?.startsWith("Čtečku") ? error.message : "Kameru se nepodařilo spustit. Údaj opište ručně.", "error");
        }
      })();
    });
  }
  async function scanQr() {
    const result = await scanWithCamera({ title: "Načíst QR kód místenky", hint: "Namiřte kameru na QR kód místenky.", decoderFactory: qrDecoder, parse: codeFromQr });
    return result?.value || "";
  }

  // ---------- čárový kód členské legitimace (8 číslic pod čárovým kódem) ----------
  // Legitimace ČRS má čárový kód Code 128 s 8 číslicemi (ověřeno skenem skutečné legitimace 11/2026).
  // Dekódování: BarcodeDetector, jinak knihovna ZXing (vendor/zxing.min.js, načte se až při prvním skenování –
  // Safari na iPhonu, Firefox).
  const BARCODE_FORMATS = ["code_128"];
  const FORMAT_LABELS = { code_128: "Code 128", code_39: "Code 39", code_93: "Code 93", ean_8: "EAN-8", ean_13: "EAN-13", itf: "ITF (2 z 5 prokládaný)", codabar: "Codabar", upc_a: "UPC-A", upc_e: "UPC-E", qr_code: "QR" };
  const formatLabel = (format) => FORMAT_LABELS[String(format || "").toLowerCase()] || String(format || "neznámý formát");
  let zxingPromise = null;
  function loadZxing() {
    zxingPromise ||= new Promise((resolve, reject) => {
      if (window.ZXing) return resolve(window.ZXing);
      const script = document.createElement("script");
      script.src = new URL("../vendor/zxing.min.js", document.currentScript?.src || qs('script[src*="common.js"]')?.src || location.href).href;
      script.onload = () => resolve(window.ZXing);
      script.onerror = () => { zxingPromise = null; reject(new Error("Čtečku čárových kódů se nepodařilo načíst.")); };
      document.head.append(script);
    });
    return zxingPromise;
  }
  async function barcodeDecoder(video) {
    if ("BarcodeDetector" in window) {
      try {
        const supported = (await window.BarcodeDetector.getSupportedFormats?.()) || BARCODE_FORMATS; // bez Code 128 → ZXing
        const formats = BARCODE_FORMATS.filter((f) => supported.includes(f));
        if (formats.length) {
          const detector = new window.BarcodeDetector({ formats });
          return async () => (await detector.detect(video)).map((r) => ({ text: r.rawValue, format: r.format }));
        }
      } catch { /* přejde na ZXing */ }
    }
    const ZXing = await loadZxing();
    const F = ZXing.BarcodeFormat;
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [F.CODE_128]);
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    const reader = new ZXing.MultiFormatReader();
    reader.setHints(hints);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    return async () => {
      if (!video.videoWidth) return [];
      // Jen prostřední pás snímku (rámeček v dialogu) – rychlejší a přesnější.
      const sw = video.videoWidth;
      const sh = Math.round(video.videoHeight * 0.4);
      const sy = Math.round((video.videoHeight - sh) / 2);
      const scale = Math.min(1, 1280 / sw);
      canvas.width = Math.round(sw * scale);
      canvas.height = Math.round(sh * scale);
      ctx.drawImage(video, 0, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      try {
        const result = reader.decodeWithState(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(canvas))));
        return [{ text: result.getText(), format: String(F[result.getBarcodeFormat()] || "").toLowerCase() }];
      } catch { return []; }
    };
  }
  const memberIdFromBarcode = (text) => { const digits = String(text || "").replace(/\D/g, ""); return /^\d{8}$/.test(digits) && String(text).replace(/[\s-]/g, "").length === 8 ? digits : ""; };
  async function scanMemberId() {
    return scanWithCamera({
      title: "Načíst číslo členské legitimace", hint: "Namiřte kameru na čárový kód na titulní straně legitimace, kód držte vodorovně v rámečku.", wide: true,
      decoderFactory: barcodeDecoder, parse: memberIdFromBarcode,
      onMiss: (text, format) => `Načten kód ${formatLabel(format)} „${String(text).slice(0, 20)}“ – to není 8místné číslo legitimace. Zkuste to znovu.`
    });
  }
  // Ikona kamery u pole s číslem legitimace; po načtení vyplní číslo a ukáže formát kódu.
  function attachMemberIdScanner(input) {
    if (!input || input.dataset.scanner || !qrScanSupported()) return;
    input.dataset.scanner = "1";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "qr-scan-button";
    button.title = "Načíst čárový kód legitimace kamerou";
    button.setAttribute("aria-label", "Načíst číslo členské legitimace kamerou");
    button.innerHTML = CAMERA_ICON;
    const wrap = document.createElement("span");
    wrap.className = "qr-input-wrap member-scan-wrap";
    input.before(wrap);
    wrap.append(input, button);
    button.addEventListener("click", async () => {
      const result = await scanMemberId();
      if (!result) return;
      input.value = result.value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("blur"));
      showToast(`Číslo legitimace ${result.value} načteno (${formatLabel(result.format)}).`, "success");
    });
  }
  // Všechna pole s číslem legitimace (memberId, regMemberId, pMemberId, …) dostanou čtečku automaticky.
  const attachMemberIdScanners = () => qsa("input").filter((el) => /^(memberId|[a-zA-Z]+MemberId)$/.test(el.id)).forEach(attachMemberIdScanner);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", attachMemberIdScanners); else attachMemberIdScanners();
  // Přidá ikonu kamery k poli s kódem místenky; po načtení vyplní kód a zavolá onCode(code).
  function attachQrScanner(input, onCode) {
    if (!input || !qrScanSupported()) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "qr-scan-button";
    button.title = "Načíst QR kód kamerou";
    button.setAttribute("aria-label", "Načíst QR kód místenky kamerou");
    button.innerHTML = CAMERA_ICON;
    const wrap = document.createElement("span");
    wrap.className = "qr-input-wrap";
    input.before(wrap);
    wrap.append(input, button);
    button.addEventListener("click", async () => {
      const code = await scanQr();
      if (!code) return;
      input.value = code;
      input.dispatchEvent(new Event("input"));
      onCode(code);
    });
  }

  const ticketCheckUrl = (code) => new URL(`status.html?code=${encodeURIComponent(code)}`, location.href).href;

  // Barva podle typu: info (modrá), success (zelená), warning (oranžová – chybějící/špatný údaj),
  // error (červená – akce selhala). Varování a chyby zůstanou déle, ať se dají dočíst.
  const TOAST_TONES = ["info", "success", "warning", "error"];
  function showToast(message, tone = "info") {
    if (!TOAST_TONES.includes(tone)) tone = "info";
    logEvent("toast", tone === "info" ? message : `${tone}: ${message}`);
    const toast = qs("#toast");
    if (!toast) return window.alert(message);
    toast.textContent = message;
    toast.dataset.tone = tone;
    toast.setAttribute("role", tone === "error" || tone === "warning" ? "alert" : "status");
    toast.classList.add("show");
    window.clearTimeout(showToast.timer);
    showToast.timer = window.setTimeout(() => toast.classList.remove("show"), tone === "info" || tone === "success" ? 3200 : 5500);
  }

  // Stav místenky pro seznamy (klientská zóna, správa). Podrobné texty má status.js.
  const TICKET_STATES = {
    pending_payment: ["Čeká na platbu", "warn"], payment_expired: ["Nezaplacená", "off"], cancelled: ["Zrušená", "off"],
    future: ["Budoucí", "info"], active: ["Aktivní", "ok"], expired_unreturned: ["K odevzdání", "warn"],
    closed_unreturned: ["Neodevzdaná", "bad"], expired_returned: ["Odevzdaná", "ok"], seized: ["Zadržená", "bad"]
  };
  function ticketState(ticket) {
    const [label, tone] = TICKET_STATES[ticket.status] || [ticket.status, "off"];
    // Barvy: zelená = v pořádku, oranžová = varování, červená = vážné, modrá / šedá = informace.
    if (ticket.status === "expired_returned" && ticket.late) return { label: "Odevzdaná opožděně", tone: "mild" };
    return { label, tone };
  }
  // Limity úlovků (B3): přehled pro rybáře, porybného i správce.
  // mode "notable" = jen dosažené nebo překročené limity (upozornění), "all" = všechny s počtem.
  const PERIOD_NAMES = { day: "Den", week: "Týden", month: "Měsíc" };
  function limitPeriod(limit) {
    if (limit.period === "day") return "Tento den";
    const short = (iso) => `${Number(iso.slice(8))}. ${Number(iso.slice(5, 7))}.`;
    return `${PERIOD_NAMES[limit.period]} ${short(limit.from)}–${short(limit.to)}`;
  }
  function limitsHtml(limits, { mode = "notable", title = "Limity úlovků" } = {}) {
    const list = (limits || []).filter((l) => mode === "all" || l.count >= l.maxCount);
    if (!list.length) return "";
    const exceeded = list.some((l) => l.exceeded);
    return `<div class="limits-box${exceeded ? " limits-exceeded" : ""}"><strong>${esc(title)}</strong><ul>${list.map((l) => `<li class="${l.exceeded ? "over" : l.count >= l.maxCount ? "full" : ""}"><span>${esc(limitPeriod(l))}: ${esc(l.label)}</span><b>${esc(l.count)} / ${esc(l.maxCount)} ks${l.exceeded ? " · překročeno" : l.count >= l.maxCount ? " · vyčerpáno" : ""}</b></li>`).join("")}</ul><small>Podle místenek v Místence. Limity platí na všech revírech svazu dohromady – úlovky z jiných revírů zde nevidíme.</small></div>`;
  }
  // Našeptávač druhů ryb (vlastní, nativní <datalist> se v prohlížečích vykresluje nespolehlivě).
  // input musí být v obalu s position:relative (.fish-field); getSpecies() vrací seznam druhů z pravidel revíru.
  // Nahlásit chybu: popis nejvýše 250 znaků; bez snímku obrazovky aspoň 10 znaků (stejně kontroluje server).
  const BUG_TEXT_MAX = 250;
  const BUG_TEXT_MIN = 10;
  // Jediná implementace pro celou aplikaci (odevzdání, zarybnění, oprava úlovků): filtruje podle názvu i aliasů,
  // ovládání šipkami, Enter vybere, Esc zavře. hint(species) = volitelný doplněk u položky (např. „min. 40 cm“).
  function attachSpeciesSuggest(input, getSpecies, onChoose = () => {}, { hint = () => "" } = {}) {
    const box = document.createElement("div");
    box.className = "fish-suggestions";
    box.setAttribute("role", "listbox");
    input.after(box);
    input.setAttribute("autocomplete", "off");
    let active = -1;
    const hide = () => { box.classList.remove("visible"); active = -1; };
    const choose = (name) => { input.value = name; hide(); onChoose(name); };
    const render = () => {
      const query = input.value.trim().toLowerCase();
      const matches = (getSpecies() || []).filter((s) => !query || s.name.toLowerCase().includes(query) || (s.aliases || []).some((a) => a.toLowerCase().includes(query)));
      box.innerHTML = matches.map((s) => { const extra = hint(s); return `<button type="button" role="option" data-name="${esc(s.name)}">${esc(s.name)}${extra ? ` <small>${esc(extra)}</small>` : ""}</button>`; }).join("");
      box.classList.toggle("visible", matches.length > 0);
      active = -1;
      qsa("button", box).forEach((button) => button.addEventListener("mousedown", (event) => { event.preventDefault(); choose(button.dataset.name); }));
    };
    input.addEventListener("focus", render);
    input.addEventListener("input", render);
    input.addEventListener("blur", () => window.setTimeout(hide, 120));
    input.addEventListener("keydown", (event) => {
      const buttons = qsa("button", box);
      if (!box.classList.contains("visible") || !buttons.length) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        active = event.key === "ArrowDown" ? (active + 1) % buttons.length : (active - 1 + buttons.length) % buttons.length;
        buttons.forEach((button, index) => button.classList.toggle("active", index === active));
        buttons[active].scrollIntoView({ block: "nearest" });
      } else if (event.key === "Enter" && active >= 0) {
        event.preventDefault();
        choose(buttons[active].dataset.name);
      } else if (event.key === "Escape") hide();
    });
  }
  const ROLE_LABELS = { member: "Rybář", warden: "Porybný", manager: "Správce", admin: "Admin" };
  // Funkce člena mají v celém systému stejné barvy (styles.css: .role-badge.role-*): Admin oranžová,
  // Správce červená, Porybný modrá, Rybář zelená. Pořadí zobrazení: Admin, Správce, Porybný, Rybář.
  const ROLE_ORDER = ["admin", "manager", "warden", "member"];
  const roleBadge = (role) => `<span class="role-badge role-${esc(role)}">${esc(ROLE_LABELS[role] || role)}</span>`;
  const roleBadges = (roles = [], { member = true } = {}) => ROLE_ORDER.filter((role) => roles.includes(role) && (member || role !== "member")).map(roleBadge).join(" ");

  // Odkaz na účet v hlavičce ([data-account-link]) a do správy ([data-manage-link]).
  function renderUserMenu(user) {
    qsa("[data-account-link]").forEach((el) => {
      el.textContent = user ? `${user.firstName} ${user.lastName}` : "Přihlásit se";
      el.title = user ? "Můj účet" : "Přihlášení a registrace";
      el.href = "account.html";
      // Rychlé odhlášení vpravo vedle jména.
      let quick = el.nextElementSibling?.classList.contains("logout-quick") ? el.nextElementSibling : null;
      if (!quick) {
        quick = document.createElement("button");
        quick.type = "button";
        quick.className = "login-button logout-quick hidden";
        quick.title = "Odhlásit se";
        quick.innerHTML = `${icon("logout")}<span>Odhlásit</span>`;
        quick.addEventListener("click", async () => {
          quick.disabled = true;
          try { await api("/auth/logout", { method: "POST" }); } catch { /* odhlásit lokálně i při chybě */ }
          setSession(null);
          location.href = "./";
        });
        el.after(quick);
      }
      quick.classList.toggle("hidden", !user);
    });
    qsa("[data-manage-link]").forEach((el) => el.classList.toggle("hidden", !isStaff(user)));
  }
  async function initUserMenu() {
    const user = await loadSession();
    renderUserMenu(user);
    return user;
  }

  // Hlavička, patička a kontakt podle konfigurace MO.
  function applyBranding(config) {
    const org = config.organization;
    qsa("[data-org-short]").forEach((el) => { el.textContent = org.shortName; });
    qsa("[data-org-web]").forEach((el) => { if (org.web) { el.href = org.web; el.hidden = false; } else el.hidden = true; });
    qsa("[data-privacy]").forEach((el) => { el.href = org.privacyUrl || "privacy.html"; el.hidden = false; });
  }

  // Drobné ikony (Lucide-like, stroke = currentColor).
  const ICONS = {
    fast: '<path d="M13 19l7-7-7-7"/><path d="M4 19l7-7-7-7"/>',
    doc: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
    phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 1.9.7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.8.7a2 2 0 0 1 1.7 2z"/>',
    water: '<path d="M2 12c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0"/><path d="M2 17c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0"/><path d="M2 7c2-1.5 4-1.5 6 0s4 1.5 6 0 4-1.5 6 0"/>',
    map: '<path d="M9 4L3 6v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/>',
    bug: '<rect x="8" y="6" width="8" height="14" rx="4"/><path d="M9 3l1.5 3M15 3l-1.5 3M12 10v10M3 13h5M16 13h5M4 8l4 2M20 8l-4 2M4 19l4-2M20 19l-4-2"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    ticket: '<path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a3 3 0 0 0 0 6v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a3 3 0 0 0 0-6z"/><path d="M13 5v2M13 11v2M13 17v2"/>',
    fish: '<path d="M2 12c3-5 9-6.5 14-3l5-3v12l-5-3c-5 3.5-11 2-14-3z"/><path d="M7.5 11h.01"/>',
    target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12h.01"/>',
    chart: '<path d="M3 21h18M6 17v-5M11 17V7M16 17v-8M21 17v-3"/>',
    trophy: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M7 6H4v1a3 3 0 0 0 3 3M17 6h3v1a3 3 0 0 1-3 3"/>',
    weight: '<circle cx="12" cy="5" r="2.2"/><path d="M6.5 8h11l2.5 13H4z"/>',
    star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    ruler: '<rect x="2" y="8" width="20" height="8" rx="1.5"/><path d="M6 8v3M10 8v4M14 8v3M18 8v4"/>',
    people: '<circle cx="9" cy="8" r="3"/><path d="M3 20a6 6 0 0 1 12 0"/><circle cx="17" cy="9" r="2.5"/><path d="M15.5 14.2A5 5 0 0 1 21 19"/>'
  };
  const icon = (name, size = 16) => `<svg class="ico" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  // ---------- hlášení chyb ----------
  // Záznam posledních událostí (stránky, volání API, chyby, hlášky) v sessionStorage – přikládá se k hlášení.
  // Bez osobních údajů: jen cesta bez parametrů a kotvy, kódy místenek zamaskované, žádná těla požadavků.
  function maskPath(path) { return String(path).split(/[?#]/)[0].replace(/\/[A-Z0-9]{6}(?=\/|$)/g, "/******"); }
  function logEvent(type, message) {
    try {
      const list = JSON.parse(sessionStorage.getItem("mistenka.log") || "[]");
      list.push({ at: new Date().toISOString(), type, message: String(message ?? "").slice(0, 300), page: location.pathname });
      sessionStorage.setItem("mistenka.log", JSON.stringify(list.slice(-60)));
    } catch { /* bez úložiště se záznam nevede */ }
  }
  const readLog = () => { try { return JSON.parse(sessionStorage.getItem("mistenka.log") || "[]"); } catch { return []; } };
  logEvent("page", "stránka načtena");
  window.addEventListener("error", (e) => logEvent("error", `${e.message || "chyba skriptu"}${e.filename ? ` (${e.filename.split("/").pop()}:${e.lineno})` : ""}`));
  window.addEventListener("unhandledrejection", (e) => logEvent("error", `nezachycená chyba: ${e.reason?.message || e.reason}`));

  // Snímek obrazovky: zmenšit a převést na JPEG, aby se vešel do limitu (~1,5 MB).
  function shrinkImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(img.src);
        for (const [maxW, quality] of [[1600, 0.82], [1280, 0.7], [1000, 0.6]]) {
          const scale = Math.min(1, maxW / img.width);
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          const data = canvas.toDataURL("image/jpeg", quality);
          if (data.length < 1_900_000) return resolve(data);
        }
        reject(new Error("Snímek je příliš velký."));
      };
      img.onerror = () => reject(new Error("Soubor není obrázek."));
      img.src = URL.createObjectURL(file);
    });
  }
  async function openBugReport() {
    let dialog = qs("#bugDialog");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "bugDialog";
      dialog.className = "bug-dialog";
      document.body.append(dialog);
    }
    const user = await loadSession().catch(() => null);
    const log = readLog();
    let screenshot = null;
    dialog.innerHTML = `<form method="dialog" class="bug-form" novalidate>
      <div class="bug-head"><span class="bug-title">${icon("bug", 20)} Nahlásit chybu</span><button class="bug-x bug-close" type="button" aria-label="Zavřít">×</button></div>
      <label class="field-label" for="bugText">Co se stalo?</label>
      <textarea id="bugText" rows="5" maxlength="${BUG_TEXT_MAX}" placeholder="Popište, co jste dělali a co se pokazilo (např. po kliknutí na Zaplatit se nic nestalo)."></textarea>
      <div class="bug-counter"><span class="field-help">Bez snímku obrazovky aspoň ${BUG_TEXT_MIN} znaků, se snímkem může zůstat prázdné.</span><span id="bugCount">0 / ${BUG_TEXT_MAX}</span></div>
      ${user ? `<p class="field-help">Hlášení odešle ${esc(`${user.firstName} ${user.lastName}`)} – odpovíme na e-mail účtu.</p>` : '<label class="field-label" for="bugEmail">E-mail pro odpověď <span class="optional">(nepovinný)</span></label><input id="bugEmail" type="email" maxlength="200" autocomplete="email">'}
      <label class="field-label" for="bugFile">Snímek obrazovky <span class="optional">(nepovinný)</span></label>
      <div class="bug-shot"><label class="secondary-button bug-file-button">${icon("doc")} Přiložit snímek…<input id="bugFile" type="file" accept="image/*" hidden></label><span class="field-help">nebo ho vložte ze schránky (Ctrl+V)</span></div>
      <div class="bug-preview hidden" id="bugPreview"><img alt="Náhled snímku obrazovky"><button class="text-button" type="button" id="bugRemoveShot">Odebrat snímek</button></div>
      <details class="bug-log"><summary>Přiloží se čas, stránka, prohlížeč a záznam posledních ${log.length} událostí</summary><pre>${esc(log.map((e) => `${e.at.slice(11, 19)} ${e.type} ${e.page} ${e.message}`).join("\n") || "žádné události")}</pre></details>
      <div class="bug-actions"><button class="secondary-button bug-close" type="button">Zrušit</button><button class="primary-button" type="submit" id="bugSend">Odeslat hlášení</button></div>
    </form>`;
    const setShot = (data) => {
      screenshot = data;
      qs("#bugPreview", dialog).classList.toggle("hidden", !data);
      if (data) qs("#bugPreview img", dialog).src = data;
    };
    const useFile = async (file) => { try { setShot(await shrinkImage(file)); } catch (error) { showToast(error.message, "error"); } };
    qs("#bugFile", dialog).addEventListener("change", (e) => { if (e.target.files[0]) useFile(e.target.files[0]); });
    dialog.onpaste = (e) => { const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/")); if (item) { e.preventDefault(); useFile(item.getAsFile()); } };
    qs("#bugRemoveShot", dialog).addEventListener("click", () => { setShot(null); qs("#bugFile", dialog).value = ""; });
    qsa(".bug-close", dialog).forEach((b) => b.addEventListener("click", () => dialog.close()));
    const counter = () => { const n = qs("#bugText", dialog).value.length; const el = qs("#bugCount", dialog); el.textContent = `${n} / ${BUG_TEXT_MAX}`; el.classList.toggle("near-limit", n >= BUG_TEXT_MAX - 20); };
    qs("#bugText", dialog).addEventListener("input", counter);
    qs("form", dialog).addEventListener("submit", async (event) => {
      event.preventDefault();
      const description = qs("#bugText", dialog).value.trim();
      if (!screenshot && description.length < BUG_TEXT_MIN) { qs("#bugText", dialog).focus(); return showToast(`Popište prosím, co se stalo (aspoň ${BUG_TEXT_MIN} znaků), nebo přiložte snímek obrazovky.`, "warning"); }
      const button = qs("#bugSend", dialog);
      button.disabled = true;
      try {
        const { id } = await api("/bug-reports", { method: "POST", body: {
          description, contactEmail: qs("#bugEmail", dialog)?.value.trim() || "", url: location.pathname, userAgent: navigator.userAgent,
          viewport: `${window.innerWidth}x${window.innerHeight}`, clientTime: new Date().toISOString(), log: readLog(), screenshot
        } });
        dialog.close();
        showToast(`Děkujeme, chyba je nahlášená (č. ${id}).`, "success");
      } catch (error) { showToast(error.message, "error"); button.disabled = false; }
    });
    dialog.showModal();
    qs("#bugText", dialog).focus();
  }
  // Tlačítko s broukem v horním panelu, nalevo od přihlášení.
  function addBugButton() {
    const hosts = qsa(".user-menu").length ? qsa(".user-menu") : qsa(".site-header");
    hosts.forEach((host) => {
      if (qs(".bug-button", host)) return;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "login-button bug-button";
      button.title = "Nahlásit chybu";
      button.innerHTML = `${icon("bug")}<span>Nahlásit chybu</span>`;
      button.addEventListener("click", openBugReport);
      host.prepend(button);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addBugButton); else addBugButton();

  // ---------- stránkování seznamů ----------
  const PAGE_SIZE = 25;
  // Čísla stránek: první, poslední a okolí aktuální; null = vynechané stránky (…).
  function pageNumbers(page, pages) {
    const shown = [...new Set([1, page - 1, page, page + 1, pages])].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
    return shown.flatMap((n, i) => {
      const gap = i ? n - shown[i - 1] : 1;
      return gap === 2 ? [n - 1, n] : gap > 2 ? [null, n] : [n];
    });
  }
  // Stránkovač pod seznamem (jeden na prvek, při dalším volání se vrátí stejný). onChange znovu načte nebo vykreslí
  // seznam. Seznam ze serveru: load(); seznam načtený celý: slice(). Vejde-li se na jednu stránku, stránkovač se skryje.
  function pagerFor(list, label, onChange) {
    if (list.pager) { list.pager.onChange = onChange; return list.pager; }
    const nav = document.createElement("nav");
    nav.className = "pager hidden";
    nav.setAttribute("aria-label", label);
    list.after(nav);
    let request = 0;
    const offset = () => (pager.page - 1) * PAGE_SIZE;
    // false = stránka už neexistuje (položek ubylo), pager.page se posunul na poslední.
    const update = (total) => {
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (pager.page > pages) { pager.page = pages; return false; }
      const { page } = pager;
      pager.range = pages > 1 ? `${offset() + 1}–${Math.min(offset() + PAGE_SIZE, total)}` : "";
      nav.classList.toggle("hidden", pages < 2);
      nav.innerHTML = pages < 2 ? "" : `<button class="pager-button" type="button" data-page="${page - 1}" aria-label="Předchozí stránka"${page <= 1 ? " disabled" : ""}>‹<span class="pager-word"> Předchozí</span></button>
        ${pageNumbers(page, pages).map((n) => (n === null ? '<span class="pager-gap" aria-hidden="true">…</span>' : `<button class="pager-button" type="button" data-page="${n}" aria-label="Stránka ${n}"${n === page ? ' aria-current="page"' : ""}>${n}</button>`)).join("")}
        <button class="pager-button" type="button" data-page="${page + 1}" aria-label="Další stránka"${page >= pages ? " disabled" : ""}><span class="pager-word">Další </span>›</button>
        <span class="pager-info">${pager.range} z ${total}</span>`;
      return true;
    };
    const pager = {
      page: 1, range: "", onChange,
      reset() { pager.page = 1; },
      // Aktuální stránka ze serveru: fetchPage({ limit, offset }) vrátí odpověď s total. null = mezitím se načítá jiná.
      async load(fetchPage) {
        const id = ++request;
        try {
          const data = await fetchPage({ limit: PAGE_SIZE, offset: offset() });
          if (id !== request) return null;
          return update(data.total) ? data : pager.load(fetchPage);
        } catch (error) {
          if (id !== request) return null;
          throw error;
        }
      },
      // Položky aktuální stránky ze seznamu, který je načtený celý.
      slice(rows) {
        if (!update(rows.length)) update(rows.length);
        return rows.slice(offset(), offset() + PAGE_SIZE);
      }
    };
    nav.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-page]");
      if (!button) return;
      pager.page = Number(button.dataset.page);
      await pager.onChange();
      qs('[aria-current="page"]', nav)?.focus({ preventScroll: true });
      // Začátek nové stránky, když je nad okrajem obrazovky.
      const top = list.getBoundingClientRect().top;
      if (top < 0) window.scrollTo({ top: Math.max(0, window.scrollY + top - 40), behavior: "smooth" });
    });
    list.pager = pager;
    nav.pager = pager;
    return pager;
  }

  // Průměrná ryba zarybnění: „Ø 35 cm · Ø 1,25 kg“ (pod 1 kg v gramech); prázdné, když nic neznáme.
  function fishSizeText(s) {
    const parts = [];
    if (s?.avgLengthCm) parts.push(`Ø ${s.avgLengthCm.toLocaleString("cs-CZ", { maximumFractionDigits: 1 })} cm`);
    if (s?.avgWeightKg) parts.push(s.avgWeightKg < 1 ? `Ø ${Math.round(s.avgWeightKg * 1000)} g` : `Ø ${s.avgWeightKg.toLocaleString("cs-CZ", { maximumFractionDigits: 2 })} kg`);
    return parts.join(" · ");
  }

  window.Mistenka = { PRESSURE_LEVELS, pressureLabel, pagerFor, downloadFile, twoFactorKeyHtml, recoveryCodesHtml, bindRecoveryCodes, recoveryToggle, infoTip, icon, rodIcon, hasGps, gpsText, mapyUrl, gpsLink, fishingPlace, gpsPlaces, gpsListHtml, openBugReport, logEvent, qs, qsa, esc, api, ApiError, loadConfig, selectedRevir, revirUrl, czDate, dayInfo, czk, czDateTime, fishingHours, subdistrictLabel, subdistrictTitle, plural, findSpecies, catchProblem, catchOutlier, catchLimits, seasonText, normalizeMemberId, isMemberId, credentialsFor, saveToken, rememberMemberId, qrMatrix, qrSvg, ticketCheckUrl, printTicketSlip, printIssuedTicket, slipData, issuedSlipOptions, showToast, applyBranding, loadSession, setSession, setSessionUser, hasRole, isStaff, renderUserMenu, initUserMenu, ticketState, ROLE_LABELS, parseCzDate, formatCzDate, passwordProblem, limitsHtml, attachSpeciesSuggest, attachQrScanner, attachMemberIdScanner, codeFromQr, memberIdFromBarcode, roleBadge, roleBadges, fishSizeText };
})();

// Pole s číslem členské legitimace (max. 8 znaků): ponechá jen číslice, aby vložené „1234 5678“ nepřišlo o číslici.
document.addEventListener("input", (event) => {
  const el = event.target;
  if (!(el instanceof HTMLInputElement) || !/^(memberId|[a-zA-Z]+MemberId)$/.test(el.id)) return;
  const digits = el.value.replace(/\D/g, "").slice(0, 8);
  if (digits !== el.value) el.value = digits;
}, true);
// Vložení ze schránky: mezery a pomlčky se odstraní ještě před oříznutím na maxlength.
document.addEventListener("paste", (event) => {
  const el = event.target;
  if (!(el instanceof HTMLInputElement) || !/^(memberId|[a-zA-Z]+MemberId)$/.test(el.id)) return;
  event.preventDefault();
  const pasted = (event.clipboardData?.getData("text") || "").replace(/\D/g, "");
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  el.value = (el.value.slice(0, start) + pasted + el.value.slice(end)).replace(/\D/g, "").slice(0, 8);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}, true);
