// Přehledové grafy (inline SVG, bez knihovny). Barvy podle role (CSS proměnné .viz-root), jedna osa,
// tenké značky se zaobleným koncem, tooltip při najetí; pod grafy zůstávají tabulky (tabulkové zobrazení).
(function () {
  const { esc, infoTip } = window.Mistenka;
  const SVG = "http://www.w3.org/2000/svg";
  const renderers = new Map(); // kontejner -> funkce pro překreslení při změně šířky

  // ---------- tooltip ----------
  let tip = null;
  function showTip(event, html) {
    tip ||= Object.assign(document.body.appendChild(document.createElement("div")), { className: "viz-tip", role: "status" });
    tip.innerHTML = html;
    tip.style.display = "block";
    const x = Math.min(event.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
    const y = Math.max(8, event.clientY - tip.offsetHeight - 10);
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
  }
  const hideTip = () => { if (tip) tip.style.display = "none"; };

  // ---------- pomocné ----------
  // Osa s „hezkým“ krokem (1, 2, 5 × 10^n), 3–6 dílků; niceMax vrací horní mez osy.
  function niceStep(value) {
    const raw = value / 4;
    const exp = 10 ** Math.floor(Math.log10(raw));
    const f = raw / exp;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
  }
  function niceMax(value) {
    if (value <= 0) return 1;
    const step = Math.max(niceStep(value), value < 4 ? 1 : 0);
    return Math.ceil(value / step) * step;
  }
  function ticks(max) {
    const step = Math.max(niceStep(max), max <= 4 ? 1 : 0);
    const out = [];
    for (let t = 0; t <= max + step / 1000; t += step) out.push(Math.round(t * 1000) / 1000);
    return out;
  }
  // Obdélník se zaobleným koncem dat (4 px), druhý konec rovně na základně.
  function barPath(x, y, w, h, horizontal) {
    if (w <= 0 || h <= 0) return "";
    const r = Math.min(4, horizontal ? h / 2 : w / 2, horizontal ? w : h);
    return horizontal
      ? `M${x},${y}h${w - r}a${r},${r} 0 0 1 ${r},${r}v${h - 2 * r}a${r},${r} 0 0 1 ${-r},${r}h${-(w - r)}Z`
      : `M${x},${y + h}v${-(h - r)}a${r},${r} 0 0 1 ${r},${-r}h${w - 2 * r}a${r},${r} 0 0 1 ${r},${r}v${h - r}Z`;
  }
  function svgEl(width, height, label) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("width", width);
    svg.setAttribute("height", height);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
    return svg;
  }
  function frame(container, title, legend, draw, info = "") {
    const render = () => {
      const width = Math.max(260, container.clientWidth || 600);
      container.innerHTML = `<div class="viz-head"><b>${esc(title)}${info ? infoTip(info) : ""}</b>${legend ? `<div class="viz-legend">${legend.map((l) => `<span>${l.stock ? '<i class="viz-key-stock"></i>' : l.ref ? '<i class="viz-key-ref"></i>' : l.box ? `<i class="viz-key-box" style="border-color:var(${l.color})"></i>` : l.band ? `<i class="viz-key-band" style="background:var(${l.color})"></i>` : l.dash ? `<i class="viz-key-dash" style="border-color:var(${l.color})"></i>` : l.dot ? `<i class="viz-key-dot" style="background:var(${l.color})"></i>` : l.line ? `<i class="viz-key-line" style="background:var(${l.color})"></i>` : `<i style="background:var(${l.color})"></i>`}${esc(l.name)}</span>`).join("")}</div>` : ""}</div>`;
      container.append(draw(width));
      // Tooltip: zásah je celý řádek/sloupec, ne jen tenká značka.
      container.querySelectorAll("g[data-tip]").forEach((el) => { // jen body grafu, ne info-tipy
        el.addEventListener("mousemove", (e) => showTip(e, el.dataset.tip));
        el.addEventListener("mouseleave", hideTip);
      });
    };
    renderers.set(container, render);
    render();
  }
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => renderers.forEach((render, el) => (el.isConnected ? render() : renderers.delete(el))), 150);
  });
  function empty(container, title, text, info = "") {
    renderers.delete(container);
    container.innerHTML = `<div class="viz-head"><b>${esc(title)}${info ? infoTip(info) : ""}</b></div><p class="muted">${esc(text)}</p>`;
  }

  // ---------- jedna řada: sloupce (čas) nebo vodorovné pruhy (kategorie) ----------
  function bars(container, { title, items, format, orientation = "vertical", color = "--series-1", emptyText = "Žádná data." }) {
    if (!items.length || items.every((i) => !i.value)) return empty(container, title, emptyText);
    frame(container, title, null, (width) => {
      const max = niceMax(Math.max(...items.map((i) => i.value)));
      if (orientation === "horizontal") {
        const labelW = Math.min(170, width * 0.32);
        const row = 26;
        const height = items.length * row + 28;
        const plotW = width - labelW - 60;
        const svg = svgEl(width, height, title);
        let html = ticks(max).map((t) => { const x = labelW + (t / max) * plotW; return `<line class="viz-grid" x1="${x}" x2="${x}" y1="0" y2="${height - 22}"/><text class="viz-axis" x="${x}" y="${height - 6}" text-anchor="middle">${esc(format(t, true))}</text>`; }).join("");
        items.forEach((item, i) => {
          const y = i * row;
          const w = (item.value / max) * plotW;
          html += `<g data-tip="${esc(`<b>${esc(item.label)}</b><br>${esc(item.title || format(item.value))}`)}"><rect class="viz-hit" x="0" y="${y}" width="${width}" height="${row}"/>
            <text class="viz-label" x="${labelW - 8}" y="${y + row / 2 + 4}" text-anchor="end">${esc(item.label)}</text>
            <path d="${barPath(labelW, y + 6, w, row - 12, true)}" fill="var(${color})"/>
            <text class="viz-value" x="${labelW + w + 6}" y="${y + row / 2 + 4}">${esc(format(item.value))}</text></g>`;
        });
        svg.innerHTML = html;
        return svg;
      }
      const height = 220;
      const left = 54;
      const bottom = 26;
      const plotH = height - bottom - 10;
      const slot = (width - left - 8) / items.length;
      const barW = Math.max(6, Math.min(36, slot * 0.6));
      const svg = svgEl(width, height, title);
      let html = ticks(max).map((t) => { const y = 10 + plotH - (t / max) * plotH; return `<line class="viz-grid" x1="${left}" x2="${width}" y1="${y}" y2="${y}"/><text class="viz-axis" x="${left - 6}" y="${y + 4}" text-anchor="end">${esc(format(t, true))}</text>`; }).join("");
      const every = Math.ceil(items.length / Math.floor((width - left) / 56)); // popisky osy jen tolik, kolik se vejde
      items.forEach((item, i) => {
        const x = left + i * slot + (slot - barW) / 2;
        const h = (item.value / max) * plotH;
        html += `<g data-tip="${esc(`<b>${esc(item.label)}</b><br>${esc(item.title || format(item.value))}`)}"><rect class="viz-hit" x="${left + i * slot}" y="0" width="${slot}" height="${height}"/>
          <path d="${barPath(x, 10 + plotH - h, barW, h, false)}" fill="var(${color})"/>
          ${i % every === 0 ? `<text class="viz-axis" x="${x + barW / 2}" y="${height - 8}" text-anchor="middle">${esc(item.short || item.label)}</text>` : ""}</g>`;
      });
      html += `<line class="viz-base" x1="${left}" x2="${width}" y1="${10 + plotH}" y2="${10 + plotH}"/>`;
      svg.innerHTML = html;
      return svg;
    });
  }

  // ---------- dvě řady téže jednotky: seskupené vodorovné pruhy ----------
  function grouped(container, { title, categories, series, format, emptyText = "Žádná data." }) {
    if (!categories.length) return empty(container, title, emptyText);
    const colors = ["--series-1", "--series-2"];
    frame(container, title, series.map((s, i) => ({ name: s.name, color: colors[i] })), (width) => {
      const max = niceMax(Math.max(...series.flatMap((s) => s.values)));
      const labelW = Math.min(170, width * 0.32);
      const bar = 10;
      const row = series.length * bar + 2 * (series.length - 1) + 14;
      const height = categories.length * row + 28;
      const plotW = width - labelW - 70;
      const svg = svgEl(width, height, title);
      let html = ticks(max).map((t) => { const x = labelW + (t / max) * plotW; return `<line class="viz-grid" x1="${x}" x2="${x}" y1="0" y2="${height - 22}"/><text class="viz-axis" x="${x}" y="${height - 6}" text-anchor="middle">${esc(format(t, true))}</text>`; }).join("");
      categories.forEach((label, i) => {
        const y = i * row + 7;
        const tipHtml = `<b>${esc(label)}</b>${series.map((s, k) => `<br><i class="viz-swatch" style="background:var(${colors[k]})"></i>${esc(s.name)}: ${esc(format(s.values[i]))}`).join("")}`;
        html += `<g data-tip="${esc(tipHtml)}"><rect class="viz-hit" x="0" y="${i * row}" width="${width}" height="${row}"/>
          <text class="viz-label" x="${labelW - 8}" y="${y + (row - 14) / 2 + 4}" text-anchor="end">${esc(label)}</text>`;
        series.forEach((s, k) => {
          const by = y + k * (bar + 2); // 2px mezera mezi pruhy
          const w = (s.values[i] / max) * plotW;
          html += `<path d="${barPath(labelW, by, w, bar, true)}" fill="var(${colors[k]})"/>`;
        });
        html += "</g>";
      });
      svg.innerHTML = html;
      return svg;
    });
  }

  // ---------- čerpání rozpočtu: nasazeno + plán (skládané) proti rysce rozpočtu ----------
  function budget(container, { title, rows, format }) {
    const used = rows.filter((r) => r.budget || r.spent || r.planned);
    if (!used.length) return empty(container, title, "Zatím bez rozpočtu a nákladů.");
    frame(container, title, [{ name: "Nasazeno", color: "--series-1" }, { name: "Plán", color: "--series-2" }, { name: "Rozpočet", color: "--text-primary" }], (width) => {
      const max = niceMax(Math.max(...used.map((r) => Math.max(r.budget || 0, r.spent + r.planned))));
      const labelW = Math.min(170, width * 0.32);
      const row = 34;
      const height = used.length * row + 28;
      const plotW = width - labelW - 16;
      const svg = svgEl(width, height, title);
      let html = ticks(max).map((t) => { const x = labelW + (t / max) * plotW; return `<line class="viz-grid" x1="${x}" x2="${x}" y1="0" y2="${height - 22}"/><text class="viz-axis" x="${x}" y="${height - 6}" text-anchor="middle">${esc(format(t, true))}</text>`; }).join("");
      used.forEach((r, i) => {
        const y = i * row + 9;
        const h = 16;
        const ws = (r.spent / max) * plotW;
        const wp = (r.planned / max) * plotW;
        const left = r.budget ? r.budget - r.spent - r.planned : null;
        const tipHtml = `<b>${esc(r.label)}</b><br>Nasazeno: ${esc(format(r.spent))}<br>Plán: ${esc(format(r.planned))}<br>Rozpočet: ${r.budget ? esc(format(r.budget)) : "—"}${left !== null ? `<br>${left < 0 ? "Překročeno o" : "Zbývá"}: ${esc(format(Math.abs(left)))}` : ""}`;
        html += `<g data-tip="${esc(tipHtml)}"><rect class="viz-hit" x="0" y="${i * row}" width="${width}" height="${row}"/>
          <text class="viz-label" x="${labelW - 8}" y="${y + h / 2 + 4}" text-anchor="end">${esc(r.label)}</text>
          ${ws ? (wp ? `<rect x="${labelW}" y="${y}" width="${Math.max(0, ws - 1)}" height="${h}" fill="var(--series-1)"/>` : `<path d="${barPath(labelW, y, ws, h, true)}" fill="var(--series-1)"/>`) : ""}
          ${wp ? `<path d="${barPath(labelW + ws + (ws ? 1 : 0), y, Math.max(0, wp - (ws ? 1 : 0)), h, true)}" fill="var(--series-2)"/>` : ""}
          ${r.budget ? `<line class="viz-target${left < 0 ? " over" : ""}" x1="${labelW + (r.budget / max) * plotW}" x2="${labelW + (r.budget / max) * plotW}" y1="${y - 5}" y2="${y + h + 5}"/>` : ""}</g>`;
      });
      svg.innerHTML = html;
      return svg;
    });
  }

  // ---------- časová řada: sloupce a/nebo čáry, volitelně druhá osa y, značky zarybnění ----------
  // labels: [{ short, full }] (bod = den nebo měsíc); series: [{ name, kind: "bar"|"line"|"dots", axis: "left"|"right", color,
  // values (null = bez dat → mezera v čáře) }]; axes: { left: { format, max?, unit }, right?: {…} };
  // markers: [{ index, html }] (zarybnění: svislá čárkovaná ryska se značkou nahoře); highlight: index zvýrazněného bodu;
  // tip(i): HTML tooltipu celého bodu (zásah je celý sloupec, ne jen tenká značka).
  function niceStepUp(value) { // nejmenší 1/2/5 × 10^n ≥ value
    if (value <= 0) return 1;
    const exp = 10 ** Math.floor(Math.log10(value));
    const f = value / exp;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * exp;
  }
  // Řady: bar | line (dash: přerušovaná) | dots – hodnota na den; band – pás { low, high } na den; box – krabicový graf
  // { min, q1, median, q3, max, mean } na den; scatter – jednotlivé body [{ index, value }]. axes.left.fit = osa
  // podle rozsahu dat (ne od nuly).
  const seriesValues = (s) => (s.kind === "box" ? s.values.flatMap((b) => (b ? [b.min, b.max] : [])) : s.kind === "band" ? s.values.flatMap((b) => (b ? [b.low, b.high] : []))
    : s.kind === "scatter" ? s.values.map((p) => p.value) : s.values.filter((v) => v !== null));
  function timeline(container, { title, info = "", labels, series, axes, markers = [], highlight = null, tip, labelGap = 50, emptyText = "Žádná data.", icons = null }) {
    const hasData = series.some((s) => seriesValues(s).some((v) => v !== 0));
    if (!labels.length || (!hasData && !markers.length)) return empty(container, title, emptyText, info);
    const legend = [...(series.length > 1 ? series.map((s) => ({ name: s.name, color: s.color, line: s.kind === "line" && !s.dash, dash: s.kind === "line" && s.dash, dot: s.kind === "dots" || s.kind === "scatter", band: s.kind === "band", box: s.kind === "box" })) : []), ...(axes.left.reference?.label ? [{ name: axes.left.reference.label, ref: true }] : []), ...(markers.length ? [{ name: "Zarybnění", stock: true }] : [])];
    frame(container, title, legend.length ? legend : null, (width) => {
      const dual = Boolean(axes.right);
      // Řádek ikon nad grafem (např. počasí dne): [{ icon, text }] po dnech; hustou řadu proředí, text jen když je místo.
      const iconRow = Boolean(icons && icons.some(Boolean));
      const iconSlot = (width - 46 - (axes.right ? 46 : (axes.left.bands || []).length ? 62 : 10)) / labels.length;
      const iconEvery = Math.max(1, Math.ceil(16 / iconSlot));
      const iconText = iconRow && iconEvery === 1 && iconSlot >= 26;
      const extra = iconRow ? (iconText ? 30 : 18) : 0;
      const height = 230 + extra;
      const top = 22 + extra;
      const bottom = 26;
      const left = 46;
      const bands = axes.left.bands || []; // pásma osy [{ from, to, label, shade }] – popisky vpravo vedle grafu
      const right = dual ? 46 : bands.length ? 62 : 10;
      const plotW = width - left - right;
      const plotH = height - top - bottom;
      const n = labels.length;
      const slot = plotW / n;
      const cx = (i) => left + slot * (i + 0.5);
      const valuesOf = (axis) => series.filter((s) => s.axis === axis).flatMap(seriesValues);
      const maxOf = (axis) => Math.max(0, ...valuesOf(axis));
      let leftMin = 0;
      let leftMax = axes.left.max ?? niceMax(Math.max(maxOf("left"), axes.left.reference?.value ?? 0));
      let leftTicks = axes.left.ticks || ticks(leftMax);
      const fitted = valuesOf("left");
      if (axes.left.fit && fitted.length) {
        // Osa kolem rozsahu dat: hezký krok podle rozpětí, meze zaokrouhlené ven na celý krok.
        const lo = Math.min(...fitted);
        const hi = Math.max(...fitted);
        const step = niceStep(Math.max(hi - lo, 1));
        leftMin = Math.max(0, Math.floor(lo / step) * step);
        leftMax = Math.max(Math.ceil(hi / step) * step, leftMin + step);
        leftTicks = [];
        for (let t = leftMin; t <= leftMax + step / 1000; t += step) leftTicks.push(Math.round(t * 1000) / 1000);
      }
      // Druhá osa: stejné dílky jako levá (mřížka jen jedna), krok zaokrouhlený nahoru na 1/2/5 × 10^n.
      const steps = leftTicks.length - 1;
      const rightMax = dual ? (axes.right.max ?? niceStepUp(Math.max(maxOf("right"), 1e-9) / steps) * steps) : 1;
      const yOf = (value, axis) => (axis === "right" ? top + plotH - (value / rightMax) * plotH : top + plotH - ((value - leftMin) / (leftMax - leftMin)) * plotH);
      const svg = svgEl(width, height, title);
      let html = "";
      if (highlight !== null && highlight >= 0) html += `<rect class="viz-highlight" x="${left + slot * highlight}" y="${top}" width="${slot}" height="${plotH}"/>`;
      html += leftTicks.map((t, k) => {
        const y = yOf(t, "left");
        return `<line class="viz-grid" x1="${left}" x2="${left + plotW}" y1="${y}" y2="${y}"/><text class="viz-axis" x="${left - 6}" y="${y + 4}" text-anchor="end">${esc(axes.left.format(t, true))}</text>`
          + (dual ? `<text class="viz-axis" x="${left + plotW + 6}" y="${y + 4}">${esc(axes.right.format((rightMax / steps) * k, true))}</text>` : "");
      }).join("");
      // Jednotky os nahoře; u dvou os s barvou řady (identita i bez barvy: název jednotky).
      const unitSeries = (axis) => series.find((s) => s.axis === axis);
      html += `<text class="viz-axis viz-unit" x="${left - 6}" y="${top - 10}" text-anchor="end">${dual ? `<tspan class="viz-unit-dot" fill="var(${unitSeries("left").color})">■ </tspan>` : ""}${esc(axes.left.unit || "")}</text>`;
      if (dual) html += `<text class="viz-axis viz-unit" x="${left + plotW + 6}" y="${top - 10}"><tspan class="viz-unit-dot" fill="var(${unitSeries("right").color})">■ </tspan>${esc(axes.right.unit || "")}</text>`;
      if (iconRow) {
        icons.forEach((ic, i) => {
          if (!ic || i % iconEvery) return;
          html += `<text class="viz-icon" x="${cx(i)}" y="14" text-anchor="middle">${esc(ic.icon)}</text>`;
          if (iconText && ic.text) html += `<text class="viz-icon-text" x="${cx(i)}" y="26" text-anchor="middle">${esc(ic.text)}</text>`;
        });
      }
      // Zarybnění pod daty: ryska přes celou výšku, trojúhelník nad grafem.
      const stockIdx = new Set(markers.map((m) => m.index));
      html += [...stockIdx].map((i) => `<line class="viz-stock" x1="${cx(i)}" x2="${cx(i)}" y1="${top - 4}" y2="${top + plotH}"/><path class="viz-stock-mark" d="M${cx(i) - 5},${top - 11}h10l-5,7Z"/>`).join("");
      // Pásma (např. slovní úrovně rybářského tlaku): podbarvení a název uprostřed pásma vpravo vedle grafu.
      for (const b of bands) {
        const lo = Math.max(b.from, leftMin);
        const hi = Math.min(b.to, leftMax);
        if (hi <= lo) continue;
        const y1 = yOf(hi, "left");
        const y2 = yOf(lo, "left");
        if (b.shade) html += `<rect class="viz-band-shade" x="${left}" y="${y1}" width="${plotW}" height="${y2 - y1}"/>`;
        if (y2 - y1 >= 10) html += `<text class="viz-axis viz-band-label${b.shade ? " viz-axis-strong" : ""}" x="${left + plotW + 6}" y="${(y1 + y2) / 2 + 3.5}">${esc(b.label)}</text>`;
      }
      // Srovnávací úroveň (např. obvyklý tlak = 1): přerušovaná čára přes graf, popisek v legendě.
      const ref = axes.left.reference;
      if (ref && ref.value >= leftMin && ref.value <= leftMax) {
        const y = yOf(ref.value, "left");
        html += `<line class="viz-reference" x1="${left}" x2="${left + plotW}" y1="${y}" y2="${y}"/>`;
      }
      // Pásy (rozpětí) pod vším ostatním: souvislé úseky dnů s hodnotou.
      for (const s of series.filter((x) => x.kind === "band")) {
        let run = [];
        const flush = () => {
          if (run.length > 1) html += `<path class="viz-band" d="M${run.map((i) => `${cx(i)},${yOf(s.values[i].high, s.axis)}`).join("L")}L${[...run].reverse().map((i) => `${cx(i)},${yOf(s.values[i].low, s.axis)}`).join("L")}Z" fill="var(${s.color})"/>`;
          run = [];
        };
        s.values.forEach((v, i) => (v ? run.push(i) : flush()));
        flush();
      }
      // Jednotlivé body (rozptyl): slabé, ať je vidět hustota.
      for (const s of series.filter((x) => x.kind === "scatter")) {
        for (const p of s.values) html += `<circle class="viz-scatter" cx="${cx(p.index)}" cy="${yOf(p.value, s.axis)}" r="2.2" fill="var(${s.color})"/>`;
      }
      // Krabicové grafy: vousy min–max, krabice 1.–3. kvartil, čára medián, kroužek průměr.
      for (const s of series.filter((x) => x.kind === "box")) {
        const w = Math.max(1, Math.min(16, slot * 0.6));
        s.values.forEach((b, i) => {
          if (!b) return;
          const x = cx(i);
          const y3 = yOf(b.q3, s.axis);
          html += `<line class="viz-whisker" x1="${x}" x2="${x}" y1="${yOf(b.max, s.axis)}" y2="${yOf(b.min, s.axis)}" stroke="var(${s.color})"/>`;
          if (w >= 3) html += `<rect class="viz-box" x="${x - w / 2}" y="${y3}" width="${w}" height="${Math.max(1, yOf(b.q1, s.axis) - y3)}" fill="var(${s.color})" stroke="var(${s.color})"/>`;
          html += `<line class="viz-median" x1="${x - Math.max(w, 3) / 2}" x2="${x + Math.max(w, 3) / 2}" y1="${yOf(b.median, s.axis)}" y2="${yOf(b.median, s.axis)}"/>`;
          if (w >= 6 && b.mean !== null && b.mean !== undefined) html += `<circle class="viz-mean" cx="${x}" cy="${yOf(b.mean, s.axis)}" r="2.2" stroke="var(${s.color})"/>`;
        });
      }
      // Sloupce (jedna sloupcová řada na graf), pak čáry s body.
      const barW = Math.max(1, Math.min(28, slot * 0.66));
      for (const s of series.filter((x) => x.kind === "bar")) {
        s.values.forEach((v, i) => { if (v) { const y = yOf(v, s.axis); html += `<path d="${barPath(cx(i) - barW / 2, y, barW, top + plotH - y, false)}" fill="var(${s.color})"/>`; } });
      }
      // Jen body (např. denní hodnoty pod klouzavým průměrem): slabší, bez čáry.
      for (const s of series.filter((x) => x.kind === "dots")) {
        s.values.forEach((v, i) => { if (v !== null) html += `<circle class="viz-dot-faint" cx="${cx(i)}" cy="${yOf(v, s.axis)}" r="2.5" fill="var(${s.color})"/>`; });
      }
      for (const s of series.filter((x) => x.kind === "line")) {
        let d = "";
        s.values.forEach((v, i) => { if (v === null) return; d += `${i && s.values[i - 1] !== null ? "L" : "M"}${cx(i)},${yOf(v, s.axis)}`; });
        html += `<path class="viz-line${s.dash ? " viz-line-dash" : ""}" d="${d}" stroke="var(${s.color})"/>`;
        // Body: u krátkých řad všude, u dlouhých jen osamocené (jinak by byly neviditelné).
        s.values.forEach((v, i) => {
          if (v === null) return;
          const lonely = (i === 0 || s.values[i - 1] === null) && (i === n - 1 || s.values[i + 1] === null);
          if (n <= 62 || lonely) html += `<circle class="viz-dot" cx="${cx(i)}" cy="${yOf(v, s.axis)}" r="${n <= 62 ? 3.5 : 2.5}" fill="var(${s.color})"/>`;
        });
      }
      html += `<line class="viz-base" x1="${left}" x2="${left + plotW}" y1="${top + plotH}" y2="${top + plotH}"/>`;
      const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / labelGap)))); // popisky osy jen tolik, kolik se vejde
      labels.forEach((l, i) => {
        // Zvýrazněný den má popisek vždy; běžné popisky v jeho blízkosti se vynechají, ať se nepřekrývají.
        const nearHighlight = highlight !== null && highlight >= 0 && i !== highlight && Math.abs(i - highlight) < every;
        const label = (i % every === 0 && !nearHighlight) || i === highlight ? `<text class="viz-axis${i === highlight ? " viz-axis-strong" : ""}" x="${cx(i)}" y="${height - 8}" text-anchor="middle">${esc(l.short)}</text>` : "";
        html += `<g data-tip="${esc(tip(i))}"><rect class="viz-hit" x="${left + slot * i}" y="0" width="${slot}" height="${height}"/>${label}</g>`;
      });
      svg.innerHTML = html;
      return svg;
    }, info);
  }

  window.MistenkaCharts = { bars, grouped, budget, timeline };
})();
