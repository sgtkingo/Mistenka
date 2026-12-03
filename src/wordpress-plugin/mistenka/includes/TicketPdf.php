<?php
// Místenka jako PDF (A5 na výšku) bez knihoven – stejný černobílý lístek jako tisk v prohlížeči (common.js
// printTicketSlip) a jako src/node/lib/ticket-pdf.js: kód, údaje, QR na kontrolu platnosti, odevzdání a poznámka
// o dokladu. Posílá se jako příloha e-mailu s vystavenou místenkou a stahuje přes GET /orders/{code}/pdf.
//
// Vektorové PDF s vloženými písmy Mistenka Sans / Mistenka Mono (zmenšené Liberation Fonts, SIL OFL – složka fonts/,
// scripts/build-fonts.py): Type0 / CIDFontType2, kódování Identity-H (glyfy písma), ToUnicode pro kopírování a hledání.
// Standardní písma PDF nestačí – mobilní prohlížeče (Adobe Reader) v nich nemají č, ř, ů … a kreslí je přes sebe.
namespace Mistenka;

defined('ABSPATH') || exit;

require_once __DIR__ . '/vendor/qrcode.php';

final class TicketPdf
{
    private const SPACES = ["\u{00a0}", "\u{202f}", "\u{2009}", "\t"];
    private const FONTS = ['regular' => 'F1', 'bold' => 'F2', 'mono' => 'F3'];
    private const FONT_FILES = ['regular' => 'sans', 'bold' => 'sans-bold', 'mono' => 'mono-bold'];
    private const CARD = 340; // šířka lístku v px tisku (jako common.js)
    private const P = 16; // vodorovné odsazení
    private const PAGE_W = 420; // A5 v bodech
    private const PAGE_H = 595;
    private const MARGIN = 17; // 6 mm
    private const MONTHS = ['ledna', 'února', 'března', 'dubna', 'května', 'června', 'července', 'srpna', 'září', 'října', 'listopadu', 'prosince'];
    private const WEEKDAYS = ['neděle', 'pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota'];
    private const STATES = ['expired_returned' => 'ODEVZDANÁ', 'seized' => 'ZADRŽENÁ', 'cancelled' => 'ZRUŠENÁ', 'closed_unreturned' => 'NEODEVZDANÁ', 'payment_expired' => 'NEZAPLACENÁ', 'pending_payment' => 'ČEKÁ NA PLATBU'];

    private static ?array $fonts = null;

    // ---------- písma ----------
    private static function chars(string $str): array
    {
        return $str === '' ? [] : preg_split('//u', $str, -1, PREG_SPLIT_NO_EMPTY);
    }

    // Metriky a soubory písem (načtou se jednou): glyphs = [znak => [glyf, šířka v tisícinách]].
    private static function fonts(): array
    {
        if (self::$fonts !== null) return self::$fonts;
        $dir = dirname(__DIR__) . '/fonts/';
        $metrics = json_decode((string) file_get_contents($dir . 'metrics.json'), true);
        self::$fonts = [];
        foreach (self::FONT_FILES as $kind => $file) self::$fonts[$kind] = $metrics[$file] + ['file' => (string) file_get_contents($dir . $file . '.ttf')];
        return self::$fonts;
    }

    // Text → [[glyf, šířka]] (mezery sjednotí, neznámý znak = „?“).
    private static function glyphs(string $str, string $font = 'regular'): array
    {
        $map = self::fonts()[$font]['glyphs'];
        $out = [];
        foreach (self::chars($str) as $ch) {
            if ($ch === "\n" || $ch === "\r") continue;
            if (in_array($ch, self::SPACES, true) && !isset($map[$ch])) $ch = ' ';
            $out[] = $map[$ch] ?? $map['?'];
        }
        return $out;
    }

    public static function textWidth(string $str, float $size, string $font = 'regular', float $spacing = 0): float
    {
        $w = 0.0;
        foreach (self::glyphs($str, $font) as [, $width]) $w += $width / 1000 * $size + $spacing;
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

    // Identity-H: dvoubajtové glyfy.
    private static function pdfString(string $str, string $font): string
    {
        return '<' . implode('', array_map(fn($g) => sprintf('%04X', $g[0]), self::glyphs($str, $font))) . '>';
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
                $out[] = 'BT ' . ($op['color'] ? '1 g' : '0 g') . ' /' . self::FONTS[$op['font']] . ' ' . $n($op['size'] * $s) . ' Tf ' . $n($op['spacing'] * $s) . ' Tc ' . $X($op['x']) . ' ' . $Y($op['y']) . ' Td ' . self::pdfString($op['str'], $op['font']) . ' Tj ET';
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

    // ToUnicode: glyf → znak (kopírování a vyhledávání textu).
    private static function toUnicodeCmap(array $font): string
    {
        $list = [];
        foreach ($font['glyphs'] as $ch => [$gid]) {
            $cp = self::utf8Codepoint((string) $ch);
            if ($cp <= 0xFFFF) $list[] = [$gid, $cp];
        }
        usort($list, fn($a, $b) => $a[0] <=> $b[0] ?: $a[1] <=> $b[1]); // podle glyfu (stejně jako Node)
        $pairs = array_map(fn($e) => sprintf('<%04X> <%04X>', $e[0], $e[1]), $list);
        $blocks = [];
        foreach (array_chunk($pairs, 100) as $chunk) $blocks = array_merge($blocks, [count($chunk) . ' beginbfchar'], $chunk, ['endbfchar']);
        return implode("\n", array_merge(['/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap', '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
            '/CMapName /Mistenka-UCS def', '/CMapType 2 def', '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange'], $blocks, ['endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end']));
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
        $stream = function (string $data, string $dict = ''): string {
            $body = gzcompress($data, 6);
            return "<< {$dict}/Filter /FlateDecode /Length " . strlen($body) . " >>\nstream\n" . $body . "\nendstream";
        };
        // Objekty: 1 katalog, 2 stránky, 3 stránka, 4 obsah, pak pro každé písmo 5 objektů (Type0, CIDFont, popis,
        // soubor písma, ToUnicode), nakonec informace o dokumentu.
        $fontObjects = [];
        foreach (['regular', 'bold', 'mono'] as $i => $kind) {
            $f = self::fonts()[$kind];
            $base = 5 + $i * 5;
            $name = 'MSTKA' . 'ABC'[$i] . '+' . $f['name']; // značka podmnožiny písma + jméno
            $list = array_values($f['glyphs']);
            usort($list, fn($a, $b) => $a[0] <=> $b[0]);
            $widths = implode(' ', array_map(fn($g) => "{$g[0]} [{$g[1]}]", $list));
            $fontObjects[] = "<< /Type /Font /Subtype /Type0 /BaseFont /{$name} /Encoding /Identity-H /DescendantFonts [" . ($base + 1) . ' 0 R] /ToUnicode ' . ($base + 4) . ' 0 R >>';
            $fontObjects[] = "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /{$name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor " . ($base + 2) . " 0 R /DW {$f['missingWidth']} /W [{$widths}] /CIDToGIDMap /Identity >>";
            $fontObjects[] = "<< /Type /FontDescriptor /FontName /{$name} /Flags " . ($kind === 'mono' ? 33 : 32) . ' /FontBBox [' . implode(' ', $f['bbox']) . "] /ItalicAngle 0 /Ascent {$f['ascent']} /Descent {$f['descent']} /CapHeight {$f['capHeight']} /StemV {$f['stemV']} /FontFile2 " . ($base + 3) . ' 0 R >>';
            $fontObjects[] = $stream($f['file'], '/Length1 ' . strlen($f['file']) . ' ');
            $fontObjects[] = $stream(self::toUnicodeCmap($f));
        }
        $objects = array_merge([
            '<< /Type /Catalog /Pages 2 0 R >>',
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' . self::PAGE_W . ' ' . self::PAGE_H . '] /Resources << /Font << /F1 5 0 R /F2 10 0 R /F3 15 0 R >> >> /Contents 4 0 R >>',
            $stream(self::content($ops, $height)),
        ], $fontObjects, ['<< /Title ' . self::utf16Hex('Místenka ' . $slip['code']) . ' /Producer (Mistenka) >>']);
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
