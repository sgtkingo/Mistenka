// PDF v prohlížeči bez knihovny: stránky A4 se vysází na canvas (text, rámečky, grafy ze SVG) a každá se do PDF vloží
// jako jeden obrázek přes celou stránku (bezztrátově Flate přes CompressionStream, jinak JPEG). Jednotka sazby = bod PDF.
(function () {
  const A4 = [595.28, 841.89];
  const enc = new TextEncoder();
  // Textový řetězec PDF v UTF-16BE (diakritika v titulku dokumentu).
  const pdfText = (text) => `<FEFF${Array.from({ length: text.length }, (_, i) => text.charCodeAt(i).toString(16).padStart(4, "0")).join("")}>`;
  const pad = (n) => String(n).padStart(2, "0");

  async function imageOf(canvas) {
    const { width, height } = canvas;
    if (typeof CompressionStream === "function") {
      const rgba = canvas.getContext("2d").getImageData(0, 0, width, height).data;
      const rgb = new Uint8Array(width * height * 3);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2]; }
      const stream = new Blob([rgb]).stream().pipeThrough(new CompressionStream("deflate"));
      return { bytes: new Uint8Array(await new Response(stream).arrayBuffer()), filter: "FlateDecode", width, height };
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    return { bytes: new Uint8Array(await blob.arrayBuffer()), filter: "DCTDecode", width, height };
  }

  // Canvasy (každý = jedna stránka A4) → Blob application/pdf.
  async function fromCanvases(canvases, { title = "" } = {}) {
    const parts = [];
    const offsets = [];
    let size = 0;
    const push = (chunk) => { const bytes = typeof chunk === "string" ? enc.encode(chunk) : chunk; parts.push(bytes); size += bytes.length; };
    const obj = (id, dict, stream = null) => {
      offsets[id] = size;
      push(`${id} 0 obj\n${dict}`);
      if (stream) { push("\nstream\n"); push(stream); push("\nendstream"); }
      push("\nendobj\n");
    };
    const [w, h] = A4;
    const d = new Date();
    push(new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52, 10, 37, 226, 227, 207, 211, 10])); // %PDF-1.4 + binární značka
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    obj(2, `<< /Type /Pages /Kids [${canvases.map((_, k) => `${4 + 3 * k} 0 R`).join(" ")}] /Count ${canvases.length} >>`);
    obj(3, `<< /Title ${pdfText(title)} /Producer ${pdfText("Místenka")} /CreationDate (D:${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}) >>`);
    for (const [k, canvas] of canvases.entries()) {
      const img = await imageOf(canvas);
      const content = enc.encode(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`);
      obj(4 + 3 * k, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${6 + 3 * k} 0 R >> >> /Contents ${5 + 3 * k} 0 R >>`);
      obj(5 + 3 * k, `<< /Length ${content.length} >>`, content);
      obj(6 + 3 * k, `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${img.filter} /Length ${img.bytes.length} >>`, img.bytes);
    }
    const xref = size;
    push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
    push(`trailer\n<< /Size ${offsets.length} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(parts, { type: "application/pdf" });
  }

  // SVG ze stránky → obrázek pro canvas: třídy a CSS proměnné se převedou na vložené styly (samostatné SVG je nezná),
  // zásahové plochy a tooltipy se vynechají.
  const STYLE_PROPS = ["fill", "fill-opacity", "stroke", "stroke-width", "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "stroke-opacity", "opacity", "font-family", "font-size", "font-weight"];
  async function svgImage(svg, pixelWidth, pixelHeight) {
    const clone = svg.cloneNode(true);
    const source = [svg, ...svg.querySelectorAll("*")];
    const target = [clone, ...clone.querySelectorAll("*")];
    const drop = [];
    source.forEach((el, i) => {
      const t = target[i];
      if (el.classList.contains("viz-hit")) { drop.push(t); return; }
      const cs = getComputedStyle(el);
      t.setAttribute("style", STYLE_PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(";"));
      t.removeAttribute("class");
      t.removeAttribute("data-tip");
    });
    drop.forEach((t) => t.remove());
    clone.setAttribute("width", pixelWidth);
    clone.setAttribute("height", pixelHeight);
    clone.removeAttribute("style");
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], { type: "image/svg+xml" }));
    try {
      const img = new Image();
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error("Graf se nepodařilo převést.")); img.src = url; });
      return img;
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }

  // Sazba na stránky A4 (body PDF, kreslí se v rozlišení scale px/bod). Kurzor y jde shora dolů; ensure(h) založí
  // novou stránku, když se blok nevejde. finish() doplní patičku se stránkováním a vrátí PDF.
  function layout({ margin = 40, scale = 2.5, footer = "" } = {}) {
    const [W, H] = A4;
    const family = getComputedStyle(document.body).fontFamily || "system-ui, sans-serif";
    const pages = [];
    let ctx;
    const doc = {
      W, H, margin, scale, left: margin, width: W - 2 * margin, bottom: H - margin - 14, y: margin,
      get ctx() { return ctx; },
      font: (size, weight = 400) => `${weight} ${size}px ${family}`,
      newPage() {
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(W * scale);
        canvas.height = Math.round(H * scale);
        ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.scale(scale, scale);
        ctx.textBaseline = "top";
        pages.push({ canvas, ctx });
        doc.y = margin;
        return doc;
      },
      ensure(height) { if (doc.y + height > doc.bottom && doc.y > margin) doc.newPage(); return doc; },
      wrap(text, size, weight, maxWidth) {
        ctx.font = doc.font(size, weight);
        const lines = [];
        for (const paragraph of String(text).split("\n")) {
          let line = "";
          for (const word of paragraph.split(" ")) {
            const next = line ? `${line} ${word}` : word;
            if (line && ctx.measureText(next).width > maxWidth) { lines.push(line); line = word; } else line = next;
          }
          lines.push(line);
        }
        return lines;
      },
      // Odstavec od kurzoru; zalomí se do šířky a posune kurzor.
      text(text, { size = 10, weight = 400, color = "#111", x = margin, maxWidth = W - 2 * margin, lineHeight = 1.35, after = 0 } = {}) {
        for (const line of doc.wrap(text, size, weight, maxWidth)) {
          doc.ensure(size * lineHeight);
          ctx.font = doc.font(size, weight);
          ctx.fillStyle = color;
          ctx.fillText(line, x, doc.y);
          doc.y += size * lineHeight;
        }
        doc.y += after;
        return doc;
      },
      // Jednořádkový text na pozici (bez posunu kurzoru); align left|right|center; vrací šířku.
      label(text, x, y, { size = 10, weight = 400, color = "#111", align = "left" } = {}) {
        ctx.font = doc.font(size, weight);
        ctx.fillStyle = color;
        ctx.textAlign = align;
        ctx.fillText(text, x, y);
        ctx.textAlign = "left";
        return ctx.measureText(text).width;
      },
      roundRect(x, y, w, h, r, { fill = null, stroke = null, lineWidth = 0.75 } = {}) {
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(x, y, w, h, r) : ctx.rect(x, y, w, h);
        if (fill) { ctx.fillStyle = fill; ctx.fill(); }
        if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
      },
      async finish(meta = {}) {
        pages.forEach((p, i) => {
          ctx = p.ctx;
          doc.label(footer, margin, H - margin + 4, { size: 7.5, color: "#6b6a67" });
          doc.label(`Strana ${i + 1} / ${pages.length}`, W - margin, H - margin + 4, { size: 7.5, color: "#6b6a67", align: "right" });
        });
        return fromCanvases(pages.map((p) => p.canvas), meta);
      }
    };
    return doc.newPage();
  }

  function download(blob, filename) {
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  window.MistenkaPdf = { layout, svgImage, fromCanvases, download };
})();
