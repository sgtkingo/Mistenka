#!/usr/bin/env python3
"""Písma pro PDF místenky (src/node/lib/ticket-pdf.js, includes/TicketPdf.php) – spouští se jen při změně písem.

Ze zdrojových písem Liberation Fonts 2.1.x (SIL OFL 1.1, https://github.com/liberationfonts/liberation-fonts)
vytvoří zmenšené písmo jen se znaky pro lístek (Latin-1, Latin Extended-A, typografické uvozovky a pomlčky), bez
hintingu. „Liberation“ je dle OFL chráněné jméno, upravená verze ho nesmí nést – písma se proto jmenují Mistenka Sans
a Mistenka Mono (původ a licence zůstávají v tabulce name a v souboru OFL.txt).

Výstup (stejný do obou implementací): src/node/fonts/ a src/wordpress-plugin/mistenka/fonts/
  sans.ttf, sans-bold.ttf, mono-bold.ttf  – písma vkládaná do PDF
  metrics.json                            – metriky a mapa znak → [glyf, šířka] pro sazbu
  OFL.txt                                 – licence

Použití: python scripts/build-fonts.py <složka s LiberationSans-Regular.ttf …>   (potřebuje fontTools)
"""
import io
import json
import os
import shutil
import sys

from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGETS = [os.path.join(ROOT, "src", "node", "fonts"), os.path.join(ROOT, "src", "wordpress-plugin", "mistenka", "fonts")]
FONTS = [  # (zdroj, výstup, rodina, styl, PostScript)
    ("LiberationSans-Regular.ttf", "sans.ttf", "Mistenka Sans", "Regular", "MistenkaSans"),
    ("LiberationSans-Bold.ttf", "sans-bold.ttf", "Mistenka Sans", "Bold", "MistenkaSans-Bold"),
    ("LiberationMono-Bold.ttf", "mono-bold.ttf", "Mistenka Mono", "Bold", "MistenkaMono-Bold"),
]
CHARS = [*range(0x20, 0x7F), *range(0xA0, 0x100), *range(0x100, 0x180),
         0x2013, 0x2014, 0x2018, 0x2019, 0x201A, 0x201C, 0x201D, 0x201E, 0x2022, 0x2026, 0x20AC, 0x2009, 0x202F]


def build(src_dir, src, out, family, style, ps_name):
    options = subset.Options()
    options.hinting = False
    options.desubroutinize = True
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.layout_features = []
    options.drop_tables += ["GSUB", "GPOS", "GDEF", "kern", "DSIG", "gasp", "VDMX", "hdmx", "LTSH", "PCLT", "fpgm", "prep", "cvt "]
    options.notdef_outline = True
    font = TTFont(os.path.join(src_dir, src))
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=CHARS)
    subsetter.subset(font)
    # Přejmenování (OFL: upravená verze nesmí nést chráněné jméno „Liberation“).
    full = family if style == "Regular" else f"{family} {style}"
    note = f"Mistenka subset of {src} (Liberation Fonts 2.1.5, SIL OFL 1.1)"
    for rec in font["name"].names:
        nid = rec.nameID
        value = {1: family, 2: style, 3: note, 4: full, 6: ps_name}.get(nid)
        if value is not None:
            rec.string = value
    font["name"].names = [r for r in font["name"].names if r.nameID in (0, 1, 2, 3, 4, 5, 6, 13, 14)]
    data = io.BytesIO()
    font.save(data)
    blob = data.getvalue()
    font = TTFont(io.BytesIO(blob))
    upm = font["head"].unitsPerEm
    scale = 1000 / upm
    cmap = font.getBestCmap()
    order = font.getGlyphOrder()
    hmtx = font["hmtx"].metrics
    glyphs = {chr(cp): [order.index(name), round(hmtx[name][0] * scale)] for cp, name in sorted(cmap.items())}
    head, hhea, os2 = font["head"], font["hhea"], font["OS/2"]
    metrics = {
        "name": ps_name, "unitsPerEm": upm,
        "ascent": round(hhea.ascent * scale), "descent": round(hhea.descent * scale),
        "capHeight": round(getattr(os2, "sCapHeight", 0) * scale) or 729,
        "bbox": [round(v * scale) for v in (head.xMin, head.yMin, head.xMax, head.yMax)],
        "stemV": 140 if style == "Bold" else 80,
        "missingWidth": round(hmtx[".notdef"][0] * scale),
        "glyphs": glyphs,
    }
    return blob, metrics


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    src_dir = sys.argv[1]
    metrics = {}
    blobs = {}
    for src, out, family, style, ps_name in FONTS:
        blob, m = build(src_dir, src, out, family, style, ps_name)
        blobs[out] = blob
        metrics[out.removesuffix(".ttf")] = m
        print(f"{out}: {len(blob)} B, {len(m['glyphs'])} znaků")
    for target in TARGETS:
        os.makedirs(target, exist_ok=True)
        for out, blob in blobs.items():
            with open(os.path.join(target, out), "wb") as f:
                f.write(blob)
        with open(os.path.join(target, "metrics.json"), "w", encoding="utf-8", newline="\n") as f:
            json.dump(metrics, f, ensure_ascii=False, separators=(",", ":"))
        with open(os.path.join(target, "OFL.txt"), "w", encoding="utf-8", newline="\n") as f:
            f.write("Písma sans.ttf, sans-bold.ttf a mono-bold.ttf (Mistenka Sans, Mistenka Mono) jsou zmenšené verze písem\n"
                    "Liberation Sans a Liberation Mono 2.1.5 (https://github.com/liberationfonts/liberation-fonts) – jen znaky\n"
                    "pro lístek místenky, bez hintingu, přejmenované podle SIL OFL 1.1 (chráněné jméno „Liberation“).\n"
                    "Vytváří je scripts/build-fonts.py. Licence původních písem:\n\n")
            with open(os.path.join(src_dir, "LICENSE"), encoding="utf-8") as lic:
                f.write(lic.read())
        print("→", os.path.relpath(target, ROOT))


if __name__ == "__main__":
    main()
