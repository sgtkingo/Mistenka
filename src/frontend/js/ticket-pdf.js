// PDF místenky bez externích knihoven – stejný černobílý lístek jako tisk (data z Mistenka.slipData, common.js).
// Lístek se vykreslí na plátno (systémové písmo → plná česká diakritika) a vloží do jednostránkového PDF (A4) jako
// obrázek JPEG; šířkou odpovídá A6 (105 mm), aby šel vystřihnout. Bez klikacích odkazů – interaktivní informace
// (GPS, mapa, odkazy) jsou jen v e-mailu. Nad obrázkem je neviditelná textová vrstva (jako u PDF s OCR): každý text
// na stejném místě a se stejnými šířkami znaků, takže údaje jdou označit, kopírovat i vyhledat (Unicode přes ToUnicode).
(function () {
  const W = 1240; // A4 při ~150 DPI
  const H = 1754;
  const PT = 595 / W; // převod px plátna → body PDF
  const FONT = 'system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
  const MONO = 'ui-monospace, "Cascadia Mono", Consolas, "Courier New", monospace';
  const CARD = 340; // šířka lístku v px tisku (CSS)
  const SCALE = 620 / CARD; // 620 px plátna ≈ 105 mm (A6)

  let textRuns = []; // textová vrstva PDF: { chars: [[znak, šířka px]], x, y, size, m (transformace plátna) }
  function text(ctx, value, x, y, { size = 13, weight = 400, align = "left", spacing = 0, font = FONT, color = "#000" } = {}) {
    const str = String(value ?? "");
    ctx.font = `${weight} ${size}px ${font}`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = "alphabetic";
    if ("letterSpacing" in ctx) ctx.letterSpacing = `${spacing}px`;
    ctx.fillText(str, x, y);
    if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
    if (!str.trim()) return;
    // Šířky znaků pro textovou vrstvu (stejné písmo a proložení jako na plátně).
    const chars = Array.from(str).map((ch) => [ch, ctx.measureText(ch).width + spacing]);
    const width = chars.reduce((sum, [, w]) => sum + w, 0);
    const startX = align === "center" ? x - width / 2 : align === "right" ? x - width : x;
    const t = ctx.getTransform();
    textRuns.push({ chars, x: startX, y, size, m: [t.a, t.b, t.c, t.d, t.e, t.f] });
  }
  // Zalomení textu do šířky (y = účaří prvního řádku); vrátí účaří posledního řádku.
  function wrap(ctx, value, x, y, maxWidth, { size = 12, lineHeight = 1.4, weight = 400, spacing = 0 } = {}) {
    ctx.font = `${weight} ${size}px ${FONT}`;
    const measure = (str) => ctx.measureText(str).width + spacing * str.length;
    const lines = [];
    let line = "";
    for (const word of String(value).split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (measure(next) > maxWidth && line) { lines.push(line); line = word; } else line = next;
    }
    if (line) lines.push(line);
    lines.forEach((l, i) => text(ctx, l, x, y + i * size * lineHeight, { size, weight, spacing }));
    return y + (lines.length - 1) * size * lineHeight;
  }
  function rule(ctx, y, { width = 1.5, dotted = false } = {}) {
    ctx.save();
    ctx.strokeStyle = "#000";
    ctx.lineWidth = width;
    if (dotted) ctx.setLineDash([1, 2]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(CARD, y);
    ctx.stroke();
    ctx.restore();
  }

  // ticket = OwnerTicket; organization = { name, shortName }; testMode = testovací web (pruh „neplatí k lovu“).
  function drawTicket({ ticket, organization = {}, testMode = false }) {
    const { slipData, issuedSlipOptions, qrMatrix } = window.Mistenka;
    const d = slipData(ticket, { organization: organization.name || organization.shortName || "", testMode, ...issuedSlipOptions(ticket) });
    textRuns = [];
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    // Souřadnice lístku v px tisku (šířka 340), nahoře uprostřed stránky.
    ctx.translate((W - CARD * SCALE) / 2, 90);
    ctx.scale(SCALE, SCALE);
    const P = 16; // vodorovné odsazení

    // Hlavička
    let y = 12 + 10.5;
    y = wrap(ctx, d.organization.toUpperCase(), P, y, CARD - 2 * P, { size: 10.5, lineHeight: 1.35, spacing: 0.63 });
    y += 3 + 17;
    text(ctx, "Místenka k lovu", P, y, { size: 17, weight: 700, spacing: 0.34 });
    y += 10;
    rule(ctx, y);
    // Kód
    y += 12 + 10.5;
    text(ctx, "KÓD MÍSTENKY", CARD / 2, y, { size: 10.5, align: "center", spacing: 0.84 });
    y += 40;
    text(ctx, d.code, CARD / 2 + 3, y, { size: 38, weight: 700, align: "center", spacing: 6, font: MONO });
    y += 14;
    // Pruh se stavem (místenka neplatí k lovu / testovací web) – černý s bílým textem, kód zůstane čitelný.
    if (d.band) {
      y += 8;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, y, CARD, 24);
      text(ctx, d.band, CARD / 2, y + 16.5, { size: 12, weight: 700, align: "center", spacing: 1.44, color: "#fff" });
      y += 24;
    }
    // Údaje
    y += 8;
    for (const [label, value] of d.rows) {
      rule(ctx, y, { width: 1, dotted: true });
      const base = y + 5 + 13;
      text(ctx, label, P, base, { size: 13 });
      const last = wrap(ctx, value, CARD * 0.42 + P, base, CARD - CARD * 0.42 - 2 * P, { size: 13, weight: 600, lineHeight: 1.3 });
      y = last + 3 + 5;
    }
    y += 2;
    rule(ctx, y);
    // QR s vysvětlením
    const qrTop = y + 12;
    const QR = 118;
    const qr = qrMatrix(d.qr.url);
    const margin = 2;
    const cell = QR / (qr.size + 2 * margin);
    ctx.fillStyle = "#000";
    for (let r = 0; r < qr.size; r++) for (let c = 0; c < qr.size; c++) if (qr.isDark(r, c)) ctx.fillRect(P + (c + margin) * cell, qrTop + (r + margin) * cell, cell + 0.02, cell + 0.02);
    const tx = P + QR + 12;
    const tw = CARD - tx - P;
    // Text svisle na střed QR (odhad výšky: nadpis + řádky textu + adresa).
    ctx.font = `400 12px ${FONT}`;
    let lines = 1;
    let line = "";
    for (const word of d.qr.text.split(/\s+/)) { const next = line ? `${line} ${word}` : word; if (ctx.measureText(next).width > tw && line) { lines += 1; line = word; } else line = next; }
    const blockH = 13.5 + 3 + lines * 12 * 1.4 + 4 + 12 * 1.4;
    let ty = qrTop + Math.max(0, (QR - blockH) / 2) + 13.5;
    text(ctx, d.qr.title, tx, ty, { size: 13.5, weight: 700 });
    ty = wrap(ctx, d.qr.text, tx, ty + 3 + 12 * 1.1, tw, { size: 12 });
    text(ctx, d.site, tx, ty + 4 + 12 * 1.4, { size: 12, weight: 600 });
    y = qrTop + Math.max(QR, blockH) + 12;
    rule(ctx, y);
    // Odevzdání
    y += 10 + 13;
    text(ctx, d.returnTitle, P, y, { size: 13, weight: 700 });
    y = wrap(ctx, d.returnText, P, y + 12 * 1.45, CARD - 2 * P, { size: 12, lineHeight: 1.45 });
    y += 12;
    // Rámeček lístku
    ctx.save();
    ctx.strokeStyle = "#000";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(0.75, 0.75, CARD - 1.5, y, 8);
    ctx.stroke();
    ctx.restore();

    return { canvas, runs: textRuns, links: [] };
  }

  // Neviditelná textová vrstva: písmo s vlastním 8bitovým kódováním (kód → znak přes ToUnicode), text režim 3
  // (nevykresluje se), polohy a šířky znaků podle plátna (TJ s posunem každého znaku na změřenou šířku).
  function textLayer(runs) {
    const codes = new Map();
    for (const run of runs) for (const [ch] of run.chars) if (!codes.has(ch) && codes.size < 254) codes.set(ch, codes.size + 1);
    const hex = (n, len = 2) => n.toString(16).toUpperCase().padStart(len, "0");
    const utf16 = (ch) => Array.from(ch).map((c) => { const cp = c.codePointAt(0); if (cp < 0x10000) return hex(cp, 4); const v = cp - 0x10000; return hex(0xd800 + (v >> 10), 4) + hex(0xdc00 + (v & 0x3ff), 4); }).join("");
    const entries = [...codes].map(([ch, code]) => `<${hex(code)}> <${utf16(ch)}>`);
    let cmap = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Mistenka-UCS def /CMapType 2 def\n1 begincodespacerange <01> <FF> endcodespacerange\n";
    for (let i = 0; i < entries.length; i += 100) cmap += `${Math.min(100, entries.length - i)} beginbfchar\n${entries.slice(i, i + 100).join("\n")}\nendbfchar\n`;
    cmap += "endcmap CMapName currentdict /CMap defineresource pop end end";
    const n = Math.max(1, codes.size);
    const font = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 1 /LastChar ${n} /Widths [${Array(n).fill(500).join(" ")}] /Encoding << /Type /Encoding /Differences [1 ${Array.from({ length: n }, (_, i) => `/g${i + 1}`).join(" ")}] >> /ToUnicode TOUNICODE >>`;
    const f = (v) => (Math.round(v * 1000) / 1000).toString();
    let content = "BT 3 Tr\n";
    for (const run of runs) {
      const [a, b, c, d, e, g] = run.m;
      const px = (a * run.x + c * run.y + e) * PT;
      const py = 842 - (b * run.x + d * run.y + g) * PT;
      // Směr textu z plátna (osa y dolů) do PDF (osa y nahoru).
      content += `/F1 ${f(run.size * PT)} Tf ${f(a)} ${f(-b)} ${f(-c)} ${f(d)} ${f(px)} ${f(py)} Tm [`;
      for (const [ch, w] of run.chars) {
        const code = codes.get(ch);
        if (!code) continue;
        content += `<${hex(code)}>${f(500 - (w / run.size) * 1000)}`;
      }
      content += "] TJ\n";
    }
    content += "ET";
    return { font, cmap, content };
  }

  // Jednostránkové PDF s obrázkem JPEG (DCTDecode), neviditelnou textovou vrstvou a případnými odkazy (links).
  function buildPdf(jpegBytes, links, runs = []) {
    const enc = new TextEncoder();
    const parts = [];
    let length = 0;
    const offsets = [];
    const push = (part) => { const bytes = typeof part === "string" ? enc.encode(part) : part; parts.push(bytes); length += bytes.length; };
    const obj = (n, body) => { offsets[n] = length; push(`${n} 0 obj\n${body}\nendobj\n`); };
    const layer = textLayer(runs);
    const first = 8; // 6 = písmo, 7 = ToUnicode, od 8 odkazy
    const annots = links.map((_, i) => `${first + i} 0 R`).join(" ");
    push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 4 0 R >> /Font << /F1 6 0 R >> >> /Contents 5 0 R /Annots [${annots}] >>`);
    offsets[4] = length;
    push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`);
    push(jpegBytes);
    push("\nendstream\nendobj\n");
    const draw = `q 595 0 0 842 0 0 cm /Im1 Do Q\n${layer.content}`;
    obj(5, `<< /Length ${enc.encode(draw).length} >>\nstream\n${draw}\nendstream`);
    obj(6, layer.font.replace("TOUNICODE", "7 0 R"));
    obj(7, `<< /Length ${enc.encode(layer.cmap).length} >>\nstream\n${layer.cmap}\nendstream`);
    links.forEach((link, i) => {
      const x1 = (link.x * PT).toFixed(1);
      const y1 = (842 - (link.top ?? link.y) * PT - link.h * PT).toFixed(1);
      const x2 = ((link.x + link.w) * PT).toFixed(1);
      const y2 = (842 - (link.top ?? link.y) * PT).toFixed(1);
      obj(first + i, `<< /Type /Annot /Subtype /Link /Rect [${x1} ${y1} ${x2} ${y2}] /Border [0 0 0] /A << /S /URI /URI (${link.url.replace(/([\\()])/g, "\\$1")}) >> >>`);
    });
    const count = first + links.length;
    const xref = length;
    let table = `xref\n0 ${count}\n0000000000 65535 f \n`;
    for (let n = 1; n < count; n++) table += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
    push(`${table}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
    return new Blob(parts, { type: "application/pdf" });
  }

  async function download(options) {
    if (document.fonts?.ready) await document.fonts.ready;
    const { canvas, links, runs } = drawTicket(options);
    const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    const pdf = buildPdf(new Uint8Array(await jpeg.arrayBuffer()), links, runs);
    const url = URL.createObjectURL(pdf);
    const link = document.createElement("a");
    link.href = url;
    link.download = `mistenka-${options.ticket.code}.pdf`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  window.MistenkaPdf = { download, drawTicket, buildPdf };
})();
