"use strict";
// Místenka jako PDF (A5 na výšku) bez knihoven – stejný černobílý lístek jako tisk v prohlížeči (common.js
// printTicketSlip): kód, údaje, QR na kontrolu platnosti, odevzdání a poznámka o dokladu. Posílá se jako příloha
// e-mailu s vystavenou místenkou a stahuje tlačítkem „Stáhnout PDF“ (GET /orders/{code}/pdf). Stejně ve WordPressu
// (includes/TicketPdf.php).
//
// Vektorové PDF s vloženými písmy Mistenka Sans / Mistenka Mono (zmenšené Liberation Fonts, SIL OFL – src/node/fonts,
// scripts/build-fonts.py): Type0 / CIDFontType2, kódování Identity-H (glyfy písma), ToUnicode pro kopírování a hledání.
// Standardní písma PDF nestačí – mobilní prohlížeče (Adobe Reader) v nich nemají č, ř, ů … a kreslí je přes sebe.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const qrcode = require("../../frontend/vendor/qrcode.js");

// ---------- písma ----------
const FONT_DIR = path.join(__dirname, "..", "fonts");
const FONT_FILES = { regular: "sans", bold: "sans-bold", mono: "mono-bold" };
const FONTS = { regular: "F1", bold: "F2", mono: "F3" };
let fontCache = null;
// Metriky a soubory písem (načtou se jednou): glyphs = { znak: [glyf, šířka v tisícinách] }.
function fonts() {
  if (fontCache) return fontCache;
  const metrics = JSON.parse(fs.readFileSync(path.join(FONT_DIR, "metrics.json"), "utf8"));
  fontCache = Object.fromEntries(Object.entries(FONT_FILES).map(([kind, file]) => [kind, { ...metrics[file], file: fs.readFileSync(path.join(FONT_DIR, `${file}.ttf`)) }]));
  return fontCache;
}
const SPACES = new Set(["\u00a0", "\u202f", "\u2009", "\t"]);

// Text → [glyf, šířka] (mezery sjednotí, neznámý znak = „?“).
function glyphs(str, font = "regular") {
  const map = fonts()[font].glyphs;
  const out = [];
  for (let ch of String(str ?? "")) {
    if (ch === "\n" || ch === "\r") continue;
    if (SPACES.has(ch) && !map[ch]) ch = " ";
    out.push(map[ch] || map["?"]);
  }
  return out;
}
const textWidth = (str, { size, font = "regular", spacing = 0 }) => glyphs(str, font).reduce((sum, [, w]) => sum + (w / 1000) * size + spacing, 0);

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
const hex4 = (n) => n.toString(16).toUpperCase().padStart(4, "0");
const pdfString = (str, font) => `<${glyphs(str, font).map(([gid]) => hex4(gid)).join("")}>`; // Identity-H: dvoubajtové glyfy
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
      out.push(`BT ${op.color ? "1 g" : "0 g"} /${FONTS[op.font]} ${num(op.size * s)} Tf ${num(op.spacing * s)} Tc ${X(op.x)} ${Y(op.y)} Td ${pdfString(op.str, op.font)} Tj ET`);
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

// ToUnicode: glyf → znak (kopírování a vyhledávání textu).
function toUnicodeCmap(font) {
  const pairs = Object.entries(font.glyphs).filter(([ch]) => ch.codePointAt(0) <= 0xffff).sort((a, b) => a[1][0] - b[1][0] || a[0].codePointAt(0) - b[0].codePointAt(0))
    .map(([ch, [gid]]) => `<${hex4(gid)}> <${hex4(ch.codePointAt(0))}>`);
  const blocks = [];
  for (let i = 0; i < pairs.length; i += 100) blocks.push(`${pairs.slice(i, i + 100).length} beginbfchar`, ...pairs.slice(i, i + 100), "endbfchar");
  return ["/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap", "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Mistenka-UCS def", "/CMapType 2 def", "1 begincodespacerange", "<0000> <FFFF>", "endcodespacerange", ...blocks, "endcmap",
    "CMapName currentdict /CMap defineresource pop", "end", "end"].join("\n");
}

// slip = { organization, code, rows: [[popisek, hodnota]], qr: { url, title, text }, site, returnTitle, returnText, band, receipt }
function ticketPdf(slip) {
  const { ops, height } = layout(slip);
  const stream = (dict, data) => {
    const body = zlib.deflateSync(Buffer.isBuffer(data) ? data : Buffer.from(data, "latin1"));
    return [Buffer.from(`<< ${dict}/Filter /FlateDecode /Length ${body.length} >>\nstream\n`, "latin1"), body, Buffer.from("\nendstream", "latin1")];
  };
  // Objekty: 1 katalog, 2 stránky, 3 stránka, 4 obsah, pak pro každé písmo 5 objektů (Type0, CIDFont, popis,
  // soubor písma, ToUnicode), nakonec informace o dokumentu.
  const kinds = ["regular", "bold", "mono"];
  const fontObjects = kinds.flatMap((kind, i) => {
    const f = fonts()[kind];
    const base = 5 + i * 5;
    const name = `MSTKA${"ABC"[i]}+${f.name}`; // značka podmnožiny písma + jméno
    const widths = Object.values(f.glyphs).map(([gid, w]) => [gid, w]).sort((a, b) => a[0] - b[0]).map(([gid, w]) => `${gid} [${w}]`).join(" ");
    return [
      `<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [${base + 1} 0 R] /ToUnicode ${base + 4} 0 R >>`,
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${base + 2} 0 R /DW ${f.missingWidth} /W [${widths}] /CIDToGIDMap /Identity >>`,
      `<< /Type /FontDescriptor /FontName /${name} /Flags ${kind === "mono" ? 33 : 32} /FontBBox [${f.bbox.join(" ")}] /ItalicAngle 0 /Ascent ${f.ascent} /Descent ${f.descent} /CapHeight ${f.capHeight} /StemV ${f.stemV} /FontFile2 ${base + 3} 0 R >>`,
      stream(`/Length1 ${f.file.length} `, f.file),
      stream("", toUnicodeCmap(f))
    ];
  });
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 5 0 R /F2 10 0 R /F3 15 0 R >> >> /Contents 4 0 R >>`,
    stream("", content(ops, height)),
    ...fontObjects,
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

module.exports = { ticketPdf, slipOf, receiptOf, textWidth };
