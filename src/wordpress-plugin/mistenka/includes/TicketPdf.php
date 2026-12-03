<?php
// Místenka jako PDF (A5 na výšku) bez knihoven – stejný černobílý lístek jako tisk v prohlížeči (common.js
// printTicketSlip) a jako src/node/lib/ticket-pdf.js: kód, údaje, QR na kontrolu platnosti, odevzdání a poznámka
// o dokladu. Posílá se jako příloha e-mailu s vystavenou místenkou a stahuje přes GET /orders/{code}/pdf.
//
// Vektorové PDF se standardními písmy (Helvetica, Helvetica-Bold, Courier-Bold – nevkládají se) a vlastním 8bitovým
// kódováním s českými a slovenskými znaky (Differences + ToUnicode, takže text jde kopírovat i vyhledat).
namespace Mistenka;

defined('ABSPATH') || exit;

require_once __DIR__ . '/vendor/qrcode.php';

final class TicketPdf
{
    // Šířky znaků 32–126 (WinAnsi, v tisícinách velikosti písma) podle metrik standardních písem PDF.
    private const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
        1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
        333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
    private const HELV_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
        975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
        333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
    // Znaky nad ASCII: kód 128 a výš = [znak, název glyfu, šířka Helvetica, šířka Helvetica-Bold].
    private const EXTRA = [
        ['Á', 'Aacute', 667, 722], ['á', 'aacute', 556, 556], ['Č', 'Ccaron', 722, 722], ['č', 'ccaron', 500, 556], ['Ď', 'Dcaron', 722, 722], ['ď', 'dcaron', 643, 719],
        ['É', 'Eacute', 667, 667], ['é', 'eacute', 556, 556], ['Ě', 'Ecaron', 667, 667], ['ě', 'ecaron', 556, 556], ['Í', 'Iacute', 278, 278], ['í', 'iacute', 278, 278],
        ['Ň', 'Ncaron', 722, 722], ['ň', 'ncaron', 556, 611], ['Ó', 'Oacute', 778, 778], ['ó', 'oacute', 556, 611], ['Ř', 'Rcaron', 722, 722], ['ř', 'rcaron', 333, 389],
        ['Š', 'Scaron', 667, 667], ['š', 'scaron', 500, 556], ['Ť', 'Tcaron', 611, 611], ['ť', 'tcaron', 317, 389], ['Ú', 'Uacute', 722, 722], ['ú', 'uacute', 556, 611],
        ['Ů', 'Uring', 722, 722], ['ů', 'uring', 556, 611], ['Ý', 'Yacute', 667, 667], ['ý', 'yacute', 500, 556], ['Ž', 'Zcaron', 611, 611], ['ž', 'zcaron', 500, 500],
        ['Ä', 'Adieresis', 667, 722], ['ä', 'adieresis', 556, 556], ['Ö', 'Odieresis', 778, 778], ['ö', 'odieresis', 556, 611], ['Ü', 'Udieresis', 722, 722], ['ü', 'udieresis', 556, 611],
        ['Ô', 'Ocircumflex', 778, 778], ['ô', 'ocircumflex', 556, 611], ['Ľ', 'Lcaron', 556, 611], ['ľ', 'lcaron', 299, 400], ['Ĺ', 'Lacute', 556, 611], ['ĺ', 'lacute', 222, 278],
        ['Ŕ', 'Racute', 722, 722], ['ŕ', 'racute', 333, 389], ['„', 'quotedblbase', 333, 500], ['“', 'quotedblleft', 333, 500], ['”', 'quotedblright', 333, 500],
        ['‚', 'quotesinglbase', 222, 278], ['‘', 'quoteleft', 222, 278], ['’', 'quoteright', 222, 278], ['–', 'endash', 556, 556], ['—', 'emdash', 1000, 1000],
        ['…', 'ellipsis', 1000, 1000], ['·', 'periodcentered', 278, 278], ['×', 'multiply', 584, 584], ['°', 'degree', 400, 400], ['€', 'Euro', 556, 556],
    ];
    private const SPACES = ["\u{00a0}", "\u{202f}", "\u{2009}", "\t"];
    private const FONTS = ['regular' => 'F1', 'bold' => 'F2', 'mono' => 'F3'];
    private const CARD = 340; // šířka lístku v px tisku (jako common.js)
    private const P = 16; // vodorovné odsazení
    private const PAGE_W = 420; // A5 v bodech
    private const PAGE_H = 595;
    private const MARGIN = 17; // 6 mm
    private const MONTHS = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];
    private const WEEKDAYS = ['neděle', 'pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota'];
    private const STATES = ['expired_returned' => 'ODEVZDANÁ', 'seized' => 'ZADRŽENÁ', 'cancelled' => 'ZRUŠENÁ', 'closed_unreturned' => 'NEODEVZDANÁ', 'payment_expired' => 'NEZAPLACENÁ', 'pending_payment' => 'ČEKÁ NA PLATBU'];

    private static ?array $extraCode = null;

    // ---------- písma ----------
    private static function chars(string $str): array
    {
        return $str === '' ? [] : preg_split('//u', $str, -1, PREG_SPLIT_NO_EMPTY);
    }

    // Text → kódy písma (neznámý znak = „?“).
    public static function encode(string $str): array
    {
        if (self::$extraCode === null) {
            self::$extraCode = [];
            foreach (self::EXTRA as $i => $e) self::$extraCode[$e[0]] = 128 + $i;
        }
        $codes = [];
        foreach (self::chars($str) as $ch) {
            $cp = strlen($ch) === 1 ? ord($ch) : -1;
            if ($cp >= 32 && $cp <= 126) $codes[] = $cp;
            elseif (isset(self::$extraCode[$ch])) $codes[] = self::$extraCode[$ch];
            elseif (in_array($ch, self::SPACES, true)) $codes[] = 32;
            elseif ($ch !== "\n" && $ch !== "\r") $codes[] = 63;
        }
        return $codes;
    }

    private static function charWidth(int $code, string $font): int
    {
        if ($font === 'mono') return 600;
        if ($code < 128) return ($font === 'bold' ? self::HELV_BOLD : self::HELV)[$code - 32] ?? 556;
        $extra = self::EXTRA[$code - 128] ?? null;
        return $extra ? $extra[$font === 'bold' ? 3 : 2] : 556;
    }

    public static function textWidth(string $str, float $size, string $font = 'regular', float $spacing = 0): float
    {
        $w = 0.0;
        foreach (self::encode($str) as $code) $w += self::charWidth($code, $font) / 1000 * $size + $spacing;
        return $w;
    }

    // ---------- lístek (souřadnice v px tisku) ----------
    private static function layout(array $slip): array
    {
        $ops = [];
        $card = self::CARD;
        $P = self::P;
        $text = function (string $str, float $x, float $y, array $o = []) use (&$ops): void {
            $size = $o['size'] ?? 13; $font = $o['font'] ?? 'regular'; $spacing = $o['spacing'] ?? 0; $align = $o['align'] ?? 'left';
            $w = self::textWidth($str, $size, $font, $spacing);
            $ops[] = ['type' => 'text', 'str' => $str, 'x' => $align === 'center' ? $x - $w / 2 : ($align === 'right' ? $x - $w : $x), 'y' => $y, 'size' => $size, 'font' => $font, 'spacing' => $spacing, 'color' => $o['color'] ?? 0];
        };
        $wrap = function (string $str, float $x, float $y, float $maxWidth, array $o = []) use ($text): float {
            $size = $o['size'] ?? 12; $lineHeight = $o['lineHeight'] ?? 1.4; $font = $o['font'] ?? 'regular'; $spacing = $o['spacing'] ?? 0;
            $lines = [];
            $line = '';
            foreach (preg_split('/\s+/u', $str, -1, PREG_SPLIT_NO_EMPTY) as $word) {
                $next = $line !== '' ? "{$line} {$word}" : $word;
                if (self::textWidth($next, $size, $font, $spacing) > $maxWidth && $line !== '') { $lines[] = $line; $line = $word; } else $line = $next;
            }
            if ($line !== '') $lines[] = $line;
            foreach ($lines as $i => $l) $text($l, $x, $y + $i * $size * $lineHeight, ['size' => $size, 'font' => $font, 'spacing' => $spacing]);
            return $y + (max(1, count($lines)) - 1) * $size * $lineHeight;
        };
        $rule = function (float $y, float $width = 1.5, bool $dotted = false) use (&$ops, $card): void {
            $ops[] = ['type' => 'line', 'x1' => 0, 'y1' => $y, 'x2' => $card, 'y2' => $y, 'width' => $width, 'dotted' => $dotted];
        };
        $upper = function_exists('mb_strtoupper') ? mb_strtoupper($slip['organization'], 'UTF-8') : strtoupper($slip['organization']);

        // Hlavička
        $y = 12 + 10.5;
        $y = $wrap($upper, $P, $y, $card - 2 * $P, ['size' => 10.5, 'lineHeight' => 1.35, 'spacing' => 0.63]);
        $y += 3 + 17;
        $text('Místenka k lovu', $P, $y, ['size' => 17, 'font' => 'bold', 'spacing' => 0.34]);
        $y += 10;
        $rule($y);
        // Kód
        $y += 12 + 10.5;
        $text('KÓD MÍSTENKY', $card / 2, $y, ['size' => 10.5, 'align' => 'center', 'spacing' => 0.84]);
        $y += 40;
        $text($slip['code'], $card / 2 + 3, $y, ['size' => 38, 'font' => 'mono', 'align' => 'center', 'spacing' => 6]);
        $y += 14;
        // Pruh se stavem (místenka neplatí k lovu / testovací web) – černý s bílým textem.
        if ($slip['band'] !== '') {
            $y += 8;
            $ops[] = ['type' => 'rect', 'x' => 0, 'y' => $y, 'w' => $card, 'h' => 24];
            $text($slip['band'], $card / 2, $y + 16.5, ['size' => 12, 'font' => 'bold', 'align' => 'center', 'spacing' => 1.44, 'color' => 1]);
            $y += 24;
        }
        // Údaje
        $y += 8;
        foreach ($slip['rows'] as [$label, $value]) {
            $rule($y, 1, true);
            $base = $y + 5 + 13;
            $text($label, $P, $base, ['size' => 13]);
            $last = $wrap((string) $value, $card * 0.42 + $P, $base, $card - $card * 0.42 - 2 * $P, ['size' => 13, 'font' => 'bold', 'lineHeight' => 1.3]);
            $y = $last + 3 + 5;
        }
        $y += 2;
        $rule($y);
        // QR s vysvětlením
        $qrTop = $y + 12;
        $QR = 118;
        $qr = QR\QRCode::getMinimumQRCode($slip['qr']['url'], QR\QR_ERROR_CORRECT_LEVEL_M);
        $count = $qr->getModuleCount();
        $margin = 2;
        $cell = $QR / ($count + 2 * $margin);
        for ($r = 0; $r < $count; $r++) {
            for ($c = 0; $c < $count; $c++) {
                if (!$qr->isDark($r, $c)) continue;
                $end = $c;
                while ($end + 1 < $count && $qr->isDark($r, $end + 1)) $end++; // souvislý úsek řádku = jeden obdélník
                $ops[] = ['type' => 'rect', 'x' => $P + ($c + $margin) * $cell, 'y' => $qrTop + ($r + $margin) * $cell, 'w' => ($end - $c + 1) * $cell, 'h' => $cell];
                $c = $end;
            }
        }
        $tx = $P + $QR + 12;
        $tw = $card - $tx - $P;
        $lines = 1;
        $line = '';
        foreach (preg_split('/\s+/u', $slip['qr']['text'], -1, PREG_SPLIT_NO_EMPTY) as $word) {
            $next = $line !== '' ? "{$line} {$word}" : $word;
            if (self::textWidth($next, 12) > $tw && $line !== '') { $lines++; $line = $word; } else $line = $next;
        }
        $blockH = 13.5 + 3 + $lines * 12 * 1.4 + 4 + 12 * 1.4;
        $ty = $qrTop + max(0, ($QR - $blockH) / 2) + 13.5;
        $text($slip['qr']['title'], $tx, $ty, ['size' => 13.5, 'font' => 'bold']);
        $ty = $wrap($slip['qr']['text'], $tx, $ty + 3 + 12 * 1.1, $tw, ['size' => 12]);
        $text($slip['site'], $tx, $ty + 4 + 12 * 1.4, ['size' => 12, 'font' => 'bold']);
        $y = $qrTop + max($QR, $blockH) + 12;
        $rule($y);
        // Odevzdání
        $y += 10 + 13;
        $text($slip['returnTitle'], $P, $y, ['size' => 13, 'font' => 'bold']);
        $y = $wrap($slip['returnText'], $P, $y + 12 * 1.45, $card - 2 * $P, ['size' => 12, 'lineHeight' => 1.45]);
        $y += 12;
        // Poznámka o dokladu
        if ($slip['receipt'] !== '') {
            $rule($y, 1, true);
            $y = $wrap($slip['receipt'], $P, $y + 8 + 10, $card - 2 * $P, ['size' => 10, 'lineHeight' => 1.35]);
            $y += 9;
        }
        $ops[] = ['type' => 'frame', 'x' => 0.75, 'y' => 0.75, 'w' => $card - 1.5, 'h' => $y, 'r' => 8];
        return [$ops, $y + 1.5];
    }

    // ---------- PDF ----------
    private static function num(float $n): string
    {
        $s = number_format(round($n, 2), 2, '.', '');
        return rtrim(rtrim($s, '0'), '.') ?: '0';
    }

    private static function pdfString(array $codes): string
    {
        $out = '(';
        foreach ($codes as $c) {
            if ($c === 40 || $c === 41 || $c === 92) $out .= '\\' . chr($c);
            elseif ($c < 128) $out .= chr($c);
            else $out .= '\\' . str_pad(decoct($c), 3, '0', STR_PAD_LEFT);
        }
        return $out . ')';
    }

    private static function content(array $ops, float $height): string
    {
        $s = min((self::PAGE_W - 2 * self::MARGIN) / self::CARD, (self::PAGE_H - 2 * self::MARGIN) / $height);
        $ox = (self::PAGE_W - self::CARD * $s) / 2;
        $oy = (self::PAGE_H - $height * $s) / 2; // uprostřed stránky
        $X = fn(float $x): string => self::num($ox + $x * $s);
        $Y = fn(float $y): string => self::num(self::PAGE_H - ($oy + $y * $s));
        $n = fn(float $v): string => self::num($v);
        $out = ['0 g 0 G 1 J 1 j'];
        foreach ($ops as $op) {
            if ($op['type'] === 'text') {
                $out[] = 'BT ' . ($op['color'] ? '1 g' : '0 g') . ' /' . self::FONTS[$op['font']] . ' ' . $n($op['size'] * $s) . ' Tf ' . $n($op['spacing'] * $s) . ' Tc ' . $X($op['x']) . ' ' . $Y($op['y']) . ' Td ' . self::pdfString(self::encode($op['str'])) . ' Tj ET';
            } elseif ($op['type'] === 'rect') {
                $out[] = '0 g ' . $X($op['x']) . ' ' . $n(self::PAGE_H - ($oy + ($op['y'] + $op['h']) * $s)) . ' ' . $n($op['w'] * $s) . ' ' . $n($op['h'] * $s) . ' re f';
            } elseif ($op['type'] === 'line') {
                $dash = $op['dotted'] ? '[' . $n(1 * $s) . ' ' . $n(2 * $s) . '] 0 d 0 J' : '[] 0 d 0 J';
                $out[] = $n($op['width'] * $s) . " w {$dash} " . $X($op['x1']) . ' ' . $Y($op['y1']) . ' m ' . $X($op['x2']) . ' ' . $Y($op['y2']) . ' l S';
            } elseif ($op['type'] === 'frame') {
                $r = $op['r'];
                $k = 0.5523 * $r;
                [$l, $t, $rt, $b] = [$op['x'], $op['y'], $op['x'] + $op['w'], $op['y'] + $op['h']];
                $out[] = $n(1.5 * $s) . ' w [] 0 d ' . $X($l + $r) . ' ' . $Y($t) . ' m ' . $X($rt - $r) . ' ' . $Y($t) . ' l ' . $X($rt - $r + $k) . ' ' . $Y($t) . ' ' . $X($rt) . ' ' . $Y($t + $r - $k) . ' ' . $X($rt) . ' ' . $Y($t + $r) . ' c'
                    . ' ' . $X($rt) . ' ' . $Y($b - $r) . ' l ' . $X($rt) . ' ' . $Y($b - $r + $k) . ' ' . $X($rt - $r + $k) . ' ' . $Y($b) . ' ' . $X($rt - $r) . ' ' . $Y($b) . ' c ' . $X($l + $r) . ' ' . $Y($b) . ' l'
                    . ' ' . $X($l + $r - $k) . ' ' . $Y($b) . ' ' . $X($l) . ' ' . $Y($b - $r + $k) . ' ' . $X($l) . ' ' . $Y($b - $r) . ' c ' . $X($l) . ' ' . $Y($t + $r) . ' l ' . $X($l) . ' ' . $Y($t + $r - $k) . ' ' . $X($l + $r - $k) . ' ' . $Y($t) . ' ' . $X($l + $r) . ' ' . $Y($t) . ' c h S';
            }
        }
        return implode("\n", $out);
    }

    private static function toUnicodeCmap(): string
    {
        $chars = [];
        foreach (self::EXTRA as $i => $e) $chars[] = sprintf('<%02X> <%04X>', 128 + $i, self::utf8Codepoint($e[0]));
        return implode("\n", array_merge(['/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap', '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
            '/CMapName /Mistenka-UCS def', '/CMapType 2 def', '1 begincodespacerange', '<00> <FF>', 'endcodespacerange', '1 beginbfrange', '<20> <7E> <0020>', 'endbfrange',
            count($chars) . ' beginbfchar'], $chars, ['endbfchar', 'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end']));
    }

    // Kódový bod znaku UTF-8 bez mbstring.
    private static function utf8Codepoint(string $ch): int
    {
        $b = array_values(unpack('C*', $ch));
        if ($b[0] < 0x80) return $b[0];
        if ($b[0] < 0xE0) return (($b[0] & 0x1F) << 6) | ($b[1] & 0x3F);
        if ($b[0] < 0xF0) return (($b[0] & 0x0F) << 12) | (($b[1] & 0x3F) << 6) | ($b[2] & 0x3F);
        return (($b[0] & 0x07) << 18) | (($b[1] & 0x3F) << 12) | (($b[2] & 0x3F) << 6) | ($b[3] & 0x3F);
    }

    private static function utf16Hex(string $str): string
    {
        $hex = '';
        foreach (self::chars($str) as $ch) {
            $cp = self::utf8Codepoint($ch);
            if ($cp >= 0x10000) { $cp -= 0x10000; $hex .= sprintf('%04X%04X', 0xD800 | ($cp >> 10), 0xDC00 | ($cp & 0x3FF)); } else $hex .= sprintf('%04X', $cp);
        }
        return "<FEFF{$hex}>";
    }

    // $slip = [organization, code, rows: [[popisek, hodnota]], qr: [url, title, text], site, returnTitle, returnText, band, receipt]
    public static function render(array $slip): string
    {
        [$ops, $height] = self::layout($slip);
        $stream = function (string $data): string {
            $body = gzcompress($data, 6);
            return '<<  /Filter /FlateDecode /Length ' . strlen($body) . " >>\nstream\n" . $body . "\nendstream";
        };
        // Šířky znaků přímo v PDF (/Widths): některé prohlížeče u standardních písem neznají metriky znaků s háčky (č, ř …)
        // a kreslily by další písmeno přes ně.
        $last = 127 + count(self::EXTRA);
        $widths = function (string $kind) use ($last): string {
            $list = [];
            for ($code = 32; $code <= $last; $code++) $list[] = $code === 127 ? 0 : self::charWidth($code, $kind);
            return implode(' ', $list);
        };
        $font = fn(string $base, string $kind): string => "<< /Type /Font /Subtype /Type1 /BaseFont /{$base} /Encoding 5 0 R /ToUnicode 6 0 R /FirstChar 32 /LastChar {$last} /Widths [" . $widths($kind) . '] >>';
        $differences = implode(' ', array_map(fn($e) => '/' . $e[1], self::EXTRA));
        $objects = [
            '<< /Type /Catalog /Pages 2 0 R >>',
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' . self::PAGE_W . ' ' . self::PAGE_H . '] /Resources << /Font << /F1 7 0 R /F2 8 0 R /F3 9 0 R >> >> /Contents 4 0 R >>',
            $stream(self::content($ops, $height)),
            "<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [128 {$differences}] >>",
            $stream(self::toUnicodeCmap()),
            $font('Helvetica', 'regular'), $font('Helvetica-Bold', 'bold'), $font('Courier-Bold', 'mono'),
            '<< /Title ' . self::utf16Hex('Místenka ' . $slip['code']) . ' /Producer (Mistenka) >>',
        ];
        $pdf = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
        $offsets = [];
        foreach ($objects as $i => $obj) {
            $offsets[] = strlen($pdf);
            $pdf .= ($i + 1) . " 0 obj\n{$obj}\nendobj\n";
        }
        $xref = strlen($pdf);
        $count = count($objects) + 1;
        $pdf .= "xref\n0 {$count}\n0000000000 65535 f \n";
        foreach ($offsets as $o) $pdf .= str_pad((string) $o, 10, '0', STR_PAD_LEFT) . " 00000 n \n";
        return $pdf . "trailer\n<< /Size {$count} /Root 1 0 R /Info " . count($objects) . " 0 R >>\nstartxref\n{$xref}\n%%EOF\n";
    }

    // ---------- obsah lístku (stejné texty jako common.js slipData / issuedSlipOptions) ----------
    private static function prague(string $iso): \DateTimeImmutable
    {
        return (new \DateTimeImmutable($iso))->setTimezone(new \DateTimeZone('Europe/Prague'));
    }

    private static function czk(int $halere): string
    {
        $int = number_format(intdiv($halere, 100), 0, ',', ' ');
        return $int . ($halere % 100 ? ',' . str_pad((string) abs($halere % 100), 2, '0', STR_PAD_LEFT) : '') . ' Kč';
    }

    // Poznámka o dokladu (lístek, PDF, tisk) z řádku tabulky tickets; null = místenka ještě není vystavená.
    public static function receiptOf(array $row): ?string
    {
        if (empty($row['issued_at'])) return null;
        $due = (int) ($row['amount_due_halere'] ?? 0);
        $free = $due <= 0;
        $how = !empty($row['voucher_code']) ? 'uhrazeno poukazem' : ($free ? 'zdarma' : self::czk($due) . ' ' . (!empty($row['variable_symbol']) ? 'převodem' : 'hotově'));
        return ($free ? 'Doklad o vystavení' : 'Doklad o zaplacení') . " místenky {$row['code']} · {$how} · vystaveno " . self::prague($row['issued_at'])->format('j. n. Y H:i');
    }

    // $owner = tvar místenky pro majitele (Service::ownerTicket); $appUrl = adresa aplikace.
    public static function slipOf(array $owner, string $organization, string $appUrl, bool $testMode): array
    {
        $revir = $owner['revir'] ?? [];
        $revirName = implode(' · ', array_filter([(string) ($revir['name'] ?? ''), !empty($revir['number']) ? 'č. ' . $revir['number'] : '']));
        $deadline = !empty($owner['returnDeadline']) ? self::prague($owner['returnDeadline'])->modify('-1 second')->format('j. n. Y') : '';
        $day = new \DateTimeImmutable($owner['date'] . ' 12:00:00', new \DateTimeZone('UTC'));
        $rows = [['Rybář', $owner['firstName'] . ' ' . $owner['lastName']], ['Č. legitimace', (string) $owner['memberId']], ['Revír', $revirName]];
        if (!empty($owner['subdistrict'])) $rows[] = ['Podrevír', (string) $owner['subdistrict']['label']];
        $rows[] = ['Den lovu', self::WEEKDAYS[(int) $day->format('w')] . ' ' . $day->format('j') . '. ' . self::MONTHS[(int) $day->format('n') - 1] . ' ' . $day->format('Y')];
        $status = (string) ($owner['status'] ?? '');
        return [
            'organization' => $organization,
            'code' => (string) $owner['code'],
            'rows' => $rows,
            'qr' => ['url' => $appUrl . '/status.html?code=' . rawurlencode((string) $owner['code']), 'title' => 'Kontrola platnosti', 'text' => 'Po naskenování QR se zobrazí, zda místenka platí – slouží i porybnému při kontrole.'],
            'site' => rtrim(preg_replace('#^https?://#', '', $appUrl), '/'),
            'returnTitle' => 'Odevzdání úlovků' . ($deadline !== '' ? " do {$deadline}" : ''),
            'returnText' => !empty($owner['email'])
                ? 'Po skončení lovu zapište ponechané ryby (i když jste nic neponechali) odkazem z e-mailu s místenkou, nebo na webu místenky zvolte „Vrátit místenku“ a zadejte kód a číslo legitimace.'
                : 'Po skončení lovu zapište ponechané ryby (i když jste nic neponechali): na webu místenky zvolte „Vrátit místenku“ a zadejte kód a číslo legitimace.',
            'band' => isset(self::STATES[$status]) ? self::STATES[$status] . ' · NEPLATÍ K LOVU' : ($testMode ? 'TESTOVACÍ VERZE · NEPLATÍ K LOVU' : ''),
            'receipt' => (string) ($owner['receipt'] ?? ''),
        ];
    }
}
