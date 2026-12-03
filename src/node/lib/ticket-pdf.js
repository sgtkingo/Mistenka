"use strict";
// Místenka jako PDF (A5 na výšku) bez knihoven – stejný černobílý lístek jako tisk v prohlížeči (common.js
// printTicketSlip): kód, údaje, QR na kontrolu platnosti, odevzdání a poznámka o dokladu. Posílá se jako příloha
// e-mailu s vystavenou místenkou a stahuje tlačítkem „Stáhnout PDF“ (GET /orders/{code}/pdf). Stejně ve WordPressu
// (includes/TicketPdf.php).
//
// Vektorové PDF se standardními písmy (Helvetica, Helvetica-Bold, Courier-Bold – nevkládají se) a vlastním 8bitovým
// kódováním s českými a slovenskými znaky (Differences + ToUnicode, takže text jde kopírovat i vyhledat).
const zlib = require("node:zlib");
const qrcode = require("../../frontend/vendor/qrcode.js");

// ---------- písma ----------
// Šířky znaků 32–126 (WinAnsi, v tisícinách velikosti písma) podle metrik standardních písem PDF.
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELV_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
// Znaky nad ASCII: kód 128 a výš = [znak, název glyfu, šířka Helvetica, šířka Helvetica-Bold].
const EXTRA = [
  ["Á", "Aacute", 667, 722], ["á", "aacute", 556, 556], ["Č", "Ccaron", 722, 722], ["č", "ccaron", 500, 556], ["Ď", "Dcaron", 722, 722], ["ď", "dcaron", 643, 719],
  ["É", "Eacute", 667, 667], ["é", "eacute", 556, 556], ["Ě", "Ecaron", 667, 667], ["ě", "ecaron", 556, 556], ["Í", "Iacute", 278, 278], ["í", "iacute", 278, 278],
  ["Ň", "Ncaron", 722, 722], ["ň", "ncaron", 556, 611], ["Ó", "Oacute", 778, 778], ["ó", "oacute", 556, 611], ["Ř", "Rcaron", 722, 722], ["ř", "rcaron", 333, 389],
  ["Š", "Scaron", 667, 667], ["š", "scaron", 500, 556], ["Ť", "Tcaron", 611, 611], ["ť", "tcaron", 317, 389], ["Ú", "Uacute", 722, 722], ["ú", "uacute", 556, 611],
  ["Ů", "Uring", 722, 722], ["ů", "uring", 556, 611], ["Ý", "Yacute", 667, 667], ["ý", "yacute", 500, 556], ["Ž", "Zcaron", 611, 611], ["ž", "zcaron", 500, 500],
  ["Ä", "Adieresis", 667, 722], ["ä", "adieresis", 556, 556], ["Ö", "Odieresis", 778, 778], ["ö", "odieresis", 556, 611], ["Ü", "Udieresis", 722, 722], ["ü", "udieresis", 556, 611],
  ["Ô", "Ocircumflex", 778, 778], ["ô", "ocircumflex", 556, 611], ["Ľ", "Lcaron", 556, 611], ["ľ", "lcaron", 299, 400], ["Ĺ", "Lacute", 556, 611], ["ĺ", "lacute", 222, 278],
  ["Ŕ", "Racute", 722, 722], ["ŕ", "racute", 333, 389], ["„", "quotedblbase", 333, 500], ["“", "quotedblleft", 333, 500], ["”", "quotedblright", 333, 500],
  ["‚", "quotesinglbase", 222, 278], ["‘", "quoteleft", 222, 278], ["’", "quoteright", 222, 278], ["–", "endash", 556, 556], ["—", "emdash", 1000, 1000],
  ["…", "ellipsis", 1000, 1000], ["·", "periodcentered", 278, 278], ["×", "multiply", 584, 584], ["°", "degree", 400, 400], ["€", "Euro", 556, 556]
];
const EXTRA_CODE = new Map(EXTRA.map(([ch], i) => [ch, 128 + i]));
const SPACES = new Set([" ", " ", " ", "\t"]);
const FONTS = { regular: "F1", bold: "F2", mono: "F3" };

// Text → kódy písma (neznámý znak = „?“).
function encode(str) {
  const codes = [];
  for (const ch of String(str ?? "")) {
    const cp = ch.codePointAt(0);
    if (cp >= 32 && cp <= 126) codes.push(cp);
    else if (EXTRA_CODE.has(ch)) codes.push(EXTRA_CODE.get(ch));
    else if (SPACES.has(ch)) codes.push(32);
    else if (ch !== "\n" && ch !== "\r") codes.push(63);
  }
  return codes;
}
function charWidth(code, font) {
  if (font === "mono") return 600;
  if (code < 128) return (font === "bold" ? HELV_BOLD : HELV)[code - 32] ?? 556;
  const extra = EXTRA[code - 128];
  return extra ? extra[font === "bold" ? 3 : 2] : 556;
}
const textWidth = (str, { size, font = "regular", spacing = 0 }) => encode(str).reduce((sum, code) => sum + (charWidth(code, font) / 1000) * size + spacing, 0);

// ---------- lístek (souřadnice v px tisku, šířka CARD – jako common.js) ----------
const CARD = 340;
const P = 16; // vodorovné odsazení

function layout(slip) {
  const ops = [];
  const text = (str, x, y, { size = 13, font = "regular", align = "left", spacing = 0, color = 0 } = {}) => {
    const w = textWidth(str, { size, font, spacing });
    ops.push({ type: "text", str, x: align === "center" ? x - w / 2 : align === "right" ? x - w : x, y, size, font, spacing, color });
  };
  const wrap = (str, x, y, maxWidth, { size = 12, lineHeight = 1.4, font = "regular", spacing = 0 } = {}) => {
    const lines = [];
    let line = "";
    for (const word of String(str).split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (textWidth(next, { size, font, spacing }) > maxWidth && line) { lines.push(line); line = word; } else line = next;
    }
    if (line) lines.push(line);
    lines.forEach((l, i) => text(l, x, y + i * size * lineHeight, { size, font, spacing }));
    return { last: y + (lines.length - 1) * size * lineHeight, count: lines.length };
  };
  const rule = (y, { width = 1.5, dotted = false } = {}) => ops.push({ type: "line", x1: 0, y1: y, x2: CARD, y2: y, width, dotted });

  // Hlavička
  let y = 12 + 10.5;
  y = wrap(slip.organization.toUpperCase(), P, y, CARD - 2 * P, { size: 10.5, lineHeight: 1.35, spacing: 0.63 }).last;
  y += 3 + 17;
  text("Místenka k lovu", P, y, { size: 17, font: "bold", spacing: 0.34 });
  y += 10;
  rule(y);
  // Kód
  y += 12 + 10.5;
  text("KÓD MÍSTENKY", CARD / 2, y, { size: 10.5, align: "center", spacing: 0.84 });
  y += 40;
  text(slip.code, CARD / 2 + 3, y, { size: 38, font: "mono", align: "center", spacing: 6 });
  y += 14;
  // Pruh se stavem (místenka neplatí k lovu / testovací web) – černý s bílým textem.
  if (slip.band) {
    y += 8;
    ops.push({ type: "rect", x: 0, y, w: CARD, h: 24 });
    text(slip.band, CARD / 2, y + 16.5, { size: 12, font: "bold", align: "center", spacing: 1.44, color: 1 });
    y += 24;
  }
  // Údaje
  y += 8;
  for (const [label, value] of slip.rows) {
    rule(y, { width: 1, dotted: true });
    const base = y + 5 + 13;
    text(label, P, base, { size: 13 });
    const last = wrap(value, CARD * 0.42 + P, base, CARD - CARD * 0.42 - 2 * P, { size: 13, font: "bold", lineHeight: 1.3 }).last;
    y = last + 3 + 5;
  }
  y += 2;
  rule(y);
  // QR s vysvětlením
  const qrTop = y + 12;
  const QR = 118;
  const qr = qrcode(0, "M");
  qr.addData(slip.qr.url, "Byte");
  qr.make();
  const count = qr.getModuleCount();
  const margin = 2;
  const cell = QR / (count + 2 * margin);
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (!qr.isDark(r, c)) continue;
      let end = c;
      while (end + 1 < count && qr.isDark(r, end + 1)) end += 1; // souvislý úsek řádku = jeden obdélník
      ops.push({ type: "rect", x: P + (c + margin) * cell, y: qrTop + (r + margin) * cell, w: (end - c + 1) * cell, h: cell });
      c = end;
    }
  }
  const tx = P + QR + 12;
  const tw = CARD - tx - P;
  const lines = (str, size) => { let n = 1; let line = ""; for (const word of String(str).split(/\s+/)) { const next = line ? `${line} ${word}` : word; if (textWidth(next, { size }) > tw && line) { n += 1; line = word; } else line = next; } return n; };
  const blockH = 13.5 + 3 + lines(slip.qr.text, 12) * 12 * 1.4 + 4 + 12 * 1.4;
  let ty = qrTop + Math.max(0, (QR - blockH) / 2) + 13.5;
  text(slip.qr.title, tx, ty, { size: 13.5, font: "bold" });
  ty = wrap(slip.qr.text, tx, ty + 3 + 12 * 1.1, tw, { size: 12 }).last;
  text(slip.site, tx, ty + 4 + 12 * 1.4, { size: 12, font: "bold" });
  y = qrTop + Math.max(QR, blockH) + 12;
  rule(y);
  // Odevzdání
  y += 10 + 13;
  text(slip.returnTitle, P, y, { size: 13, font: "bold" });
  y = wrap(slip.returnText, P, y + 12 * 1.45, CARD - 2 * P, { size: 12, lineHeight: 1.45 }).last;
  y += 12;
  // Poznámka o dokladu
  if (slip.receipt) {
    rule(y, { width: 1, dotted: true });
    y = wrap(slip.receipt, P, y + 8 + 10, CARD - 2 * P, { size: 10, lineHeight: 1.35 }).last;
    y += 9;
  }
  ops.push({ type: "frame", x: 0.75, y: 0.75, w: CARD - 1.5, h: y, r: 8 });
  return { ops, height: y + 1.5 };
}

// ---------- PDF ----------
const PAGE_W = 420; // A5 v bodech
const PAGE_H = 595;
const MARGIN = 17; // 6 mm
const num = (n) => (Math.round(n * 100) / 100).toString();
const pdfString = (codes) => `(${codes.map((c) => (c === 40 || c === 41 || c === 92 ? `\\${String.fromCharCode(c)}` : c < 128 ? String.fromCharCode(c) : `\\${c.toString(8).padStart(3, "0")}`)).join("")})`;
const utf16Hex = (str) => `<FEFF${Array.from(Buffer.from(String(str), "utf16le").swap16()).map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}>`;

function content(ops, height) {
  const s = Math.min((PAGE_W - 2 * MARGIN) / CARD, (PAGE_H - 2 * MARGIN) / height);
  const ox = (PAGE_W - CARD * s) / 2;
  const oy = (PAGE_H - height * s) / 2; // uprostřed stránky
  const X = (x) => num(ox + x * s);
  const Y = (y) => num(PAGE_H - (oy + y * s));
  const out = ["0 g 0 G 1 J 1 j"];
  for (const op of ops) {
    if (op.type === "text") {
      out.push(`BT ${op.color ? "1 g" : "0 g"} /${FONTS[op.font]} ${num(op.size * s)} Tf ${num(op.spacing * s)} Tc ${X(op.x)} ${Y(op.y)} Td ${pdfString(encode(op.str))} Tj ET`);
    } else if (op.type === "rect") {
      out.push(`0 g ${X(op.x)} ${num(PAGE_H - (oy + (op.y + op.h) * s))} ${num(op.w * s)} ${num(op.h * s)} re f`);
    } else if (op.type === "line") {
      out.push(`${num(op.width * s)} w ${op.dotted ? `[${num(1 * s)} ${num(2 * s)}] 0 d 0 J` : "[] 0 d 0 J"} ${X(op.x1)} ${Y(op.y1)} m ${X(op.x2)} ${Y(op.y2)} l S`);
    } else if (op.type === "frame") {
      const k = 0.5523 * op.r;
      const [l, t, r, b] = [op.x, op.y, op.x + op.w, op.y + op.h];
      out.push(`${num(1.5 * s)} w [] 0 d ${X(l + op.r)} ${Y(t)} m ${X(r - op.r)} ${Y(t)} l ${X(r - op.r + k)} ${Y(t)} ${X(r)} ${Y(t + op.r - k)} ${X(r)} ${Y(t + op.r)} c`
        + ` ${X(r)} ${Y(b - op.r)} l ${X(r)} ${Y(b - op.r + k)} ${X(r - op.r + k)} ${Y(b)} ${X(r - op.r)} ${Y(b)} c ${X(l + op.r)} ${Y(b)} l`
        + ` ${X(l + op.r - k)} ${Y(b)} ${X(l)} ${Y(b - op.r + k)} ${X(l)} ${Y(b - op.r)} c ${X(l)} ${Y(t + op.r)} l ${X(l)} ${Y(t + op.r - k)} ${X(l + op.r - k)} ${Y(t)} ${X(l + op.r)} ${Y(t)} c h S`);
    }
  }
  return out.join("\n");
}

function toUnicodeCmap() {
  const hex = (n, len) => n.toString(16).toUpperCase().padStart(len, "0");
  const chars = EXTRA.map(([ch], i) => `<${hex(128 + i, 2)}> <${hex(ch.codePointAt(0), 4)}>`);
  return ["/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap", "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Mistenka-UCS def", "/CMapType 2 def", "1 begincodespacerange", "<00> <FF>", "endcodespacerange", "1 beginbfrange", "<20> <7E> <0020>", "endbfrange",
    `${chars.length} beginbfchar`, ...chars, "endbfchar", "endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end"].join("\n");
}

// slip = { organization, code, rows: [[popisek, hodnota]], qr: { url, title, text }, site, returnTitle, returnText, band, receipt }
function ticketPdf(slip) {
  const { ops, height } = layout(slip);
  const stream = (dict, data) => {
    const body = zlib.deflateSync(Buffer.from(data, "latin1"));
    return [Buffer.from(`<< ${dict} /Filter /FlateDecode /Length ${body.length} >>\nstream\n`, "latin1"), body, Buffer.from("\nendstream", "latin1")];
  };
  // Šířky znaků přímo v PDF (/Widths): některé prohlížeče u standardních písem neznají metriky znaků s háčky (č, ř …)
  // a kreslily by další písmeno přes ně.
  const last = 127 + EXTRA.length;
  const widths = (kind) => Array.from({ length: last - 31 }, (_, i) => (i + 32 === 127 ? 0 : charWidth(i + 32, kind))).join(" ");
  const font = (base, kind) => `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding 5 0 R /ToUnicode 6 0 R /FirstChar 32 /LastChar ${last} /Widths [${widths(kind)}] >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 7 0 R /F2 8 0 R /F3 9 0 R >> >> /Contents 4 0 R >>`,
    stream("", content(ops, height)),
    `<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [128 ${EXTRA.map(([, glyph]) => `/${glyph}`).join(" ")}] >>`,
    stream("", toUnicodeCmap()),
    font("Helvetica", "regular"), font("Helvetica-Bold", "bold"), font("Courier-Bold", "mono"),
    `<< /Title ${utf16Hex(`Místenka ${slip.code}`)} /Producer (Mistenka) >>`
  ];
  const parts = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let size = parts[0].length;
  const offsets = [];
  objects.forEach((obj, i) => {
    offsets.push(size);
    const chunks = [Buffer.from(`${i + 1} 0 obj\n`, "latin1"), ...(Array.isArray(obj) ? obj : [Buffer.from(obj, "latin1")]), Buffer.from("\nendobj\n", "latin1")];
    for (const chunk of chunks) { parts.push(chunk); size += chunk.length; }
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${size}\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

// ---------- obsah lístku (stejné texty jako common.js slipData / issuedSlipOptions) ----------
const MONTHS = ["ledna", "února", "března", "dubna", "května", "června", "července", "srpna", "září", "října", "listopadu", "prosince"];
const WEEKDAYS = ["neděle", "pondělí", "úterý", "středa", "čtvrtek", "pátek", "sobota"];
const czDayLong = (iso) => { const d = new Date(`${iso}T12:00:00Z`); return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()}. ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const pragueParts = (date) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Prague", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date).map((p) => [p.type, p.value]));
const czDateShort = (date) => { const p = pragueParts(date); return `${Number(p.day)}. ${Number(p.month)}. ${p.year}`; };
const czDateTime = (iso) => { const p = pragueParts(new Date(iso)); return `${Number(p.day)}. ${Number(p.month)}. ${p.year} ${p.hour}:${p.minute}`; };
const czk = (halere) => `${String(Math.trunc(halere / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, " ")}${halere % 100 ? `,${String(Math.abs(halere % 100)).padStart(2, "0")}` : ""} Kč`;
const STATES = { expired_returned: "ODEVZDANÁ", seized: "ZADRŽENÁ", cancelled: "ZRUŠENÁ", closed_unreturned: "NEODEVZDANÁ", payment_expired: "NEZAPLACENÁ", pending_payment: "ČEKÁ NA PLATBU" };

// Poznámka o dokladu (lístek, PDF, tisk) z řádku tabulky tickets; null = místenka ještě není vystavená.
function receiptOf(row) {
  if (!row.issued_at) return null;
  const free = !(row.amount_due_halere > 0);
  const how = row.voucher_code ? "uhrazeno poukazem" : free ? "zdarma" : `${czk(row.amount_due_halere)} ${row.variable_symbol ? "převodem" : "hotově"}`;
  return `${free ? "Doklad o vystavení" : "Doklad o zaplacení"} místenky ${row.code} · ${how} · vystaveno ${czDateTime(row.issued_at)}`;
}

// owner = tvar místenky pro majitele (service.ownerTicket); appUrl = adresa aplikace.
function slipOf(owner, { organization, appUrl, testMode }) {
  const revirName = [owner.revir?.name, owner.revir?.number ? `č. ${owner.revir.number}` : ""].filter(Boolean).join(" · ");
  const deadline = owner.returnDeadline ? czDateShort(new Date(Date.parse(owner.returnDeadline) - 1)) : "";
  return {
    organization: organization || "",
    code: owner.code,
    rows: [["Rybář", `${owner.firstName} ${owner.lastName}`], ["Č. legitimace", owner.memberId], ["Revír", revirName], ...(owner.subdistrict ? [["Podrevír", owner.subdistrict.label]] : []), ["Den lovu", czDayLong(owner.date)]],
    qr: { url: `${appUrl}/status.html?code=${encodeURIComponent(owner.code)}`, title: "Kontrola platnosti", text: "Po naskenování QR se zobrazí, zda místenka platí – slouží i porybnému při kontrole." },
    site: String(appUrl).replace(/^https?:\/\//, "").replace(/\/$/, ""),
    returnTitle: `Odevzdání úlovků${deadline ? ` do ${deadline}` : ""}`,
    returnText: owner.email
      ? "Po skončení lovu zapište ponechané ryby (i když jste nic neponechali) odkazem z e-mailu s místenkou, nebo na webu místenky zvolte „Vrátit místenku“ a zadejte kód a číslo legitimace."
      : "Po skončení lovu zapište ponechané ryby (i když jste nic neponechali): na webu místenky zvolte „Vrátit místenku“ a zadejte kód a číslo legitimace.",
    band: STATES[owner.status] ? `${STATES[owner.status]} · NEPLATÍ K LOVU` : testMode ? "TESTOVACÍ VERZE · NEPLATÍ K LOVU" : "",
    receipt: owner.receipt || ""
  };
}

module.exports = { ticketPdf, slipOf, receiptOf, encode, textWidth };
