<?php
// Predikce na 1–3 dny dopředu (src/node/lib/prediction.js – popis cílů, features, modelů a backtestu je tam).
namespace Mistenka;

defined('ABSPATH') || exit;

final class Prediction
{
    private const HORIZONS = 3;
    private const MIN_DAYS = 5;
    private const MIN_TRAIN = 4;
    private const MAX_FOLDS = 24;
    private const MAX_TRAIN = 720;
    private const PERIODS = ['manual' => null, 'week' => 7, 'month' => 30, 'season' => null]; // dny mezi automatickými doučeními
    private const DEFAULT_SETTINGS = ['enabled' => true, 'period' => 'week'];
    private const MIN_RETURNED = 0.75;
    private const HISTORY_DAYS = 21;
    private const LOOKBACK_DAYS = 60;
    private const MIN_LEAF = 3;
    // Puls zarybnění: den nasazení a den po něm naplno, pak exponenciální pokles (poločas 3 dny).
    private const PULSE_FULL_DAYS = 2;
    private const PULSE_HALF_LIFE = 3;
    // Čerstvé zarybnění (den nasazení + 2 dny): multimodel váží jen modely, které zarybnění vidí (ne laťky průměr / poslední den / EWMA).
    private const FRESH_DAYS = 2;
    private const BASELINES = ['mean', 'last', 'ewma'];
    private const MIN_FRESH = 3; // váhy po zarybnění z chyb na čerstvých dnech, když jich backtest má aspoň tolik (jinak z chyb na všech dnech)
    private const STOCK_WINDOW = 90; // zbývající ryby jen z nasazení za posledních 90 dní (starší už rozplavané nebo ulovené)
    private const TARGETS = ['pressure', 'cpue', 'length', 'success'];
    private const MODEL_IDS = ['mean', 'last', 'ewma', 'lr1', 'lr10', 'tree', 'lrtree', 'gb', 'lrgb'];
    private const ENSEMBLE = 'ensemble';
    private const FEATURES = ['h', 'lag', 'ewma', 'weekend', 'openRun', 'stockShare90', 'remaining90', 'sinceStock', 'stockRecent', 'stockPulse', 'fishedSince', 'anglersSince', 'presold', 'presoldShare',
        'tMean', 'tDelta', 'airPressure', 'pDelta', 'wind', 'rain', 'cloud'];
    private const NF = 21;
    private const MODELS = [
        ['id' => 'ensemble', 'label' => 'Multimodel', 'kind' => 'ensemble'],
        ['id' => 'mean', 'label' => 'Průměr', 'kind' => 'baseline'],
        ['id' => 'last', 'label' => 'Poslední den', 'kind' => 'baseline'],
        ['id' => 'ewma', 'label' => 'EWMA', 'kind' => 'baseline'],
        ['id' => 'lr1', 'label' => 'Lineární regrese λ=1', 'kind' => 'linear'],
        ['id' => 'lr10', 'label' => 'Lineární regrese λ=10', 'kind' => 'linear'],
        ['id' => 'tree', 'label' => 'Rozhodovací strom', 'kind' => 'tree'],
        ['id' => 'gb', 'label' => 'Boosting pařezů', 'kind' => 'tree'],
        ['id' => 'lrtree', 'label' => 'LR + strom', 'kind' => 'hybrid'],
        ['id' => 'lrgb', 'label' => 'LR + boosting', 'kind' => 'hybrid'],
    ];
    private const META_KEY = 'prediction_model';
    private const CHECK_KEY = 'prediction_checked_at';
    private const SETTINGS_KEY = 'prediction_settings';
    private const DIGITS = ['pressure' => 2, 'cpue' => 2, 'length' => 1, 'success' => 1];

    private App $app;

    public function __construct(App $app)
    {
        $this->app = $app;
    }

    // ---------- pomocné ----------
    private static function isNum($v): bool
    {
        return $v !== null && is_numeric($v) && is_finite((float) $v);
    }

    private static function rnd($n, int $d): ?float
    {
        if (!self::isNum($n)) return null;
        $f = 10 ** $d;
        return Js::round((float) $n * $f) / $f;
    }

    private static function dayDiff(string $a, string $b): int
    {
        return (int) round((strtotime($b . ' 00:00:00 UTC') - strtotime($a . ' 00:00:00 UTC')) / 86400);
    }

    private static function wMean(array $ys, array $ws): float
    {
        $s = 0.0;
        $w = 0.0;
        $n = count($ys);
        for ($i = 0; $i < $n; $i++) { $s += $ys[$i] * $ws[$i]; $w += $ws[$i]; }
        return $w > 0 ? $s / $w : 0.0;
    }

    // ---------- modely ----------
    private static function prepOf(array $X): array
    {
        $mean = [];
        $sd = [];
        for ($j = 0; $j < self::NF; $j++) {
            $s = 0.0;
            $n = 0;
            foreach ($X as $x) if (self::isNum($x[$j])) { $s += $x[$j]; $n++; }
            $m = $n ? $s / $n : 0.0;
            $v = 0.0;
            foreach ($X as $x) if (self::isNum($x[$j])) $v += ($x[$j] - $m) ** 2;
            $d = $n > 1 ? sqrt($v / ($n - 1)) : 0.0;
            $mean[] = $m;
            $sd[] = $d > 1e-9 ? $d : 1.0;
        }
        return ['mean' => $mean, 'sd' => $sd];
    }

    private static function imputed(array $x, array $pre): array
    {
        $out = [];
        for ($j = 0; $j < self::NF; $j++) $out[] = self::isNum($x[$j]) ? (float) $x[$j] : $pre['mean'][$j];
        return $out;
    }

    private static function scaled(array $x, array $pre): array
    {
        $out = [];
        for ($j = 0; $j < self::NF; $j++) $out[] = ($x[$j] - $pre['mean'][$j]) / $pre['sd'][$j];
        return $out;
    }

    private static function solve(array $A, array $b): array
    {
        $n = count($b);
        $M = [];
        for ($i = 0; $i < $n; $i++) { $M[$i] = $A[$i]; $M[$i][] = $b[$i]; }
        for ($c = 0; $c < $n; $c++) {
            $p = $c;
            for ($r = $c + 1; $r < $n; $r++) if (abs($M[$r][$c]) > abs($M[$p][$c])) $p = $r;
            $tmp = $M[$c]; $M[$c] = $M[$p]; $M[$p] = $tmp;
            if (abs($M[$c][$c]) < 1e-12) continue;
            for ($r = 0; $r < $n; $r++) {
                if ($r === $c) continue;
                $f = $M[$r][$c] / $M[$c][$c];
                if ($f == 0) continue;
                for ($k = $c; $k <= $n; $k++) $M[$r][$k] -= $f * $M[$c][$k];
            }
        }
        $out = [];
        for ($i = 0; $i < $n; $i++) $out[] = abs($M[$i][$i]) < 1e-12 ? 0.0 : $M[$i][$n] / $M[$i][$i];
        return $out;
    }

    // Ridge regrese (vážená) na standardizovaných features pro víc λ (jedna Gramova matice).
    private static function fitRidge(array $Z, array $y, array $w, array $lambdas): array
    {
        $k = self::NF;
        $yMean = self::wMean($y, $w);
        $zMean = [];
        for ($j = 0; $j < $k; $j++) $zMean[] = self::wMean(array_column($Z, $j), $w);
        $A = array_fill(0, $k, array_fill(0, $k, 0.0));
        $b = array_fill(0, $k, 0.0);
        $count = count($Z);
        for ($n = 0; $n < $count; $n++) {
            $zc = [];
            for ($j = 0; $j < $k; $j++) $zc[] = $Z[$n][$j] - $zMean[$j];
            $yc = $y[$n] - $yMean;
            for ($i = 0; $i < $k; $i++) {
                $b[$i] += $w[$n] * $zc[$i] * $yc;
                $wz = $w[$n] * $zc[$i];
                for ($j = $i; $j < $k; $j++) $A[$i][$j] += $wz * $zc[$j];
            }
        }
        for ($i = 0; $i < $k; $i++) for ($j = 0; $j < $i; $j++) $A[$i][$j] = $A[$j][$i];
        $out = [];
        foreach ($lambdas as $lambda) {
            $Al = $A;
            for ($i = 0; $i < $k; $i++) $Al[$i][$i] += $lambda;
            $beta = self::solve($Al, $b);
            $b0 = $yMean;
            for ($j = 0; $j < $k; $j++) $b0 -= $beta[$j] * $zMean[$j];
            $out[] = ['b0' => $b0, 'beta' => $beta];
        }
        return $out;
    }

    private static function ridgeValue(array $m, array $z): float
    {
        $s = $m['b0'];
        for ($j = 0; $j < self::NF; $j++) $s += $m['beta'][$j] * $z[$j];
        return $s;
    }

    private static function cutsOf(array $X): array
    {
        $out = [];
        for ($j = 0; $j < self::NF; $j++) {
            $seen = [];
            foreach ($X as $x) $seen[(string) $x[$j]] = $x[$j];
            $v = array_values($seen);
            usort($v, fn($a, $b) => $a <=> $b);
            $cuts = [];
            $count = count($v);
            if ($count <= 16) { for ($i = 0; $i + 1 < $count; $i++) $cuts[] = ($v[$i] + $v[$i + 1]) / 2; }
            else {
                for ($q = 1; $q < 16; $q++) {
                    $i = intdiv($q * $count, 16);
                    $c = ($v[$i - 1] + $v[$i]) / 2;
                    if (!$cuts || $c > $cuts[count($cuts) - 1]) $cuts[] = $c;
                }
            }
            $out[] = $cuts;
        }
        return $out;
    }

    private static function binsOf(array $X, array $cuts): array
    {
        $out = [];
        foreach ($X as $x) {
            $row = [];
            for ($j = 0; $j < self::NF; $j++) {
                $c = $cuts[$j];
                $nc = count($c);
                $b = 0;
                while ($b < $nc && $x[$j] > $c[$b]) $b++;
                $row[] = $b;
            }
            $out[] = $row;
        }
        return $out;
    }

    private static function growTree(array $y, array $w, array $cuts, array $bins, array $idx, int $depth): array
    {
        $tw = 0.0;
        $twy = 0.0;
        $twyy = 0.0;
        foreach ($idx as $i) { $tw += $w[$i]; $twy += $w[$i] * $y[$i]; $twyy += $w[$i] * $y[$i] * $y[$i]; }
        $leaf = ['v' => $tw > 0 ? $twy / $tw : 0.0];
        $count = count($idx);
        if ($depth === 0 || $count < 2 * self::MIN_LEAF) return $leaf;
        $totalSse = $twyy - ($tw > 0 ? ($twy * $twy) / $tw : 0.0);
        $best = null;
        for ($j = 0; $j < self::NF; $j++) {
            $nb = count($cuts[$j]);
            if (!$nb) continue;
            $W = array_fill(0, $nb + 1, 0.0);
            $WY = $W;
            $WYY = $W;
            $C = array_fill(0, $nb + 1, 0);
            foreach ($idx as $i) { $b = $bins[$i][$j]; $W[$b] += $w[$i]; $WY[$b] += $w[$i] * $y[$i]; $WYY[$b] += $w[$i] * $y[$i] * $y[$i]; $C[$b]++; }
            $lw = 0.0;
            $lwy = 0.0;
            $lwyy = 0.0;
            $lc = 0;
            for ($b = 0; $b < $nb; $b++) {
                $lw += $W[$b]; $lwy += $WY[$b]; $lwyy += $WYY[$b]; $lc += $C[$b];
                $rc = $count - $lc;
                if ($lc < self::MIN_LEAF || $rc < self::MIN_LEAF) continue;
                $rw = $tw - $lw;
                if ($lw <= 0 || $rw <= 0) continue;
                $sse = ($lwyy - ($lwy * $lwy) / $lw) + (($twyy - $lwyy) - (($twy - $lwy) * ($twy - $lwy)) / $rw);
                if ($best === null || $sse < $best['sse'] - 1e-9) $best = ['j' => $j, 'b' => $b, 'sse' => $sse];
            }
        }
        if ($best === null || $best['sse'] >= $totalSse - 1e-9) return $leaf;
        $left = [];
        $right = [];
        foreach ($idx as $i) { if ($bins[$i][$best['j']] <= $best['b']) $left[] = $i; else $right[] = $i; }
        return ['f' => $best['j'], 'c' => $cuts[$best['j']][$best['b']], 'l' => self::growTree($y, $w, $cuts, $bins, $left, $depth - 1), 'r' => self::growTree($y, $w, $cuts, $bins, $right, $depth - 1)];
    }

    private static function treeValue(array $node, array $x): float
    {
        $n = $node;
        while (!array_key_exists('v', $n)) $n = $x[$n['f']] <= $n['c'] ? $n['l'] : $n['r'];
        return (float) $n['v'];
    }

    private static function boostStumps(array $X, array $y, array $w, array $cuts, array $bins, array $base, int $rounds, float $rate): array
    {
        $pred = $base;
        $idx = array_keys($X);
        $stumps = [];
        $count = count($X);
        for ($m = 0; $m < $rounds; $m++) {
            $res = [];
            for ($i = 0; $i < $count; $i++) $res[] = $y[$i] - $pred[$i];
            $stump = self::growTree($res, $w, $cuts, $bins, $idx, 1);
            if (array_key_exists('v', $stump) && abs($stump['v']) < 1e-12) break;
            $stumps[] = $stump;
            for ($i = 0; $i < $count; $i++) $pred[$i] += $rate * self::treeValue($stump, $X[$i]);
        }
        return $stumps;
    }

    private static function fitAll(array $samples): array
    {
        $pre = self::prepOf(array_column($samples, 'x'));
        $X = [];
        $Z = [];
        $y = [];
        $w = [];
        foreach ($samples as $s) { $x = self::imputed($s['x'], $pre); $X[] = $x; $Z[] = self::scaled($x, $pre); $y[] = $s['y']; $w[] = $s['w']; }
        $mean = self::wMean($y, $w);
        $cuts = self::cutsOf($X);
        $bins = self::binsOf($X, $cuts);
        $idx = array_keys($X);
        [$lr1, $lr10] = self::fitRidge($Z, $y, $w, [1, 10]);
        $lrPred = [];
        foreach ($Z as $z) $lrPred[] = self::ridgeValue($lr10, $z);
        $res = [];
        foreach ($y as $i => $v) $res[] = $v - $lrPred[$i];
        return ['pre' => $pre, 'mean' => $mean, 'models' => [
            'mean' => [], 'last' => [], 'ewma' => [],
            'lr1' => $lr1, 'lr10' => $lr10,
            'tree' => ['tree' => self::growTree($y, $w, $cuts, $bins, $idx, 2)],
            'lrtree' => ['tree' => self::growTree($res, $w, $cuts, $bins, $idx, 2), 'shrink' => 0.5],
            'gb' => ['stumps' => self::boostStumps($X, $y, $w, $cuts, $bins, array_fill(0, count($X), $mean), 15, 0.15), 'rate' => 0.15],
            'lrgb' => ['stumps' => self::boostStumps($X, $y, $w, $cuts, $bins, $lrPred, 8, 0.15), 'rate' => 0.15],
        ]];
    }

    private static function predictOne(array $fit, string $id, array $raw): float
    {
        $lag = $raw[1];
        $ewma = $raw[2];
        if ($id === 'mean') return (float) $fit['mean'];
        if ($id === 'last') return self::isNum($lag) ? (float) $lag : (float) $fit['mean'];
        if ($id === 'ewma') return self::isNum($ewma) ? (float) $ewma : (float) $fit['mean'];
        $x = self::imputed($raw, $fit['pre']);
        $z = self::scaled($x, $fit['pre']);
        $m = $fit['models'][$id];
        if ($id === 'lr1' || $id === 'lr10') return self::ridgeValue($m, $z);
        if ($id === 'tree') return self::treeValue($m['tree'], $x);
        if ($id === 'lrtree') return self::ridgeValue($fit['models']['lr10'], $z) + $m['shrink'] * self::treeValue($m['tree'], $x);
        $base = $id === 'gb' ? (float) $fit['mean'] : self::ridgeValue($fit['models']['lr10'], $z);
        $sum = 0.0;
        foreach ($m['stumps'] as $st) $sum += self::treeValue($st, $x);
        return $base + $m['rate'] * $sum;
    }

    private static function clip(string $target, float $v): float
    {
        return $target === 'success' ? min(100.0, max(0.0, $v)) : max(0.0, $v);
    }

    private static function poisson(float $cpue): float
    {
        return 100 * (1 - exp(-max(0.0, $cpue)));
    }

    private function storedRaw(): ?array
    {
        $raw = Db::metaGet(self::META_KEY);
        if (!$raw) return null;
        $doc = json_decode($raw, true);
        return is_array($doc) ? $doc : null;
    }

    // Model s jinou sadou features (starší verze) nejde použít: bere se jako nenatrénovaný.
    private function stored(): ?array
    {
        $m = $this->storedRaw();
        return $m && is_array($m['features'] ?? null) && $m['features'] === self::FEATURES ? $m : null;
    }

    // ---------- data ----------
    private function seriesOf(string $revirId, string $from, string $to, string $today): array
    {
        $t = $this->app->reports->timeline($from, $to, $revirId, null, 'day');
        $days = [];
        $run = 0;
        foreach ($t['points'] as $p) {
            $run = $p['open'] ? $run + 1 : 0;
            $days[] = ['date' => $p['date'], 'open' => (bool) $p['open'], 'tickets' => (int) $p['tickets'], 'returned' => (int) $p['returned'], 'withCatch' => (int) $p['withCatch'], 'catches' => (int) $p['catches'],
                'avgLength' => $p['avgLength'], 'dayPressure' => $p['dayPressure'], 'expectedTickets' => $p['expectedTickets'],
                'weather' => $p['weather'], 'openRun' => $run];
        }
        $stocking = [];
        foreach (Db::all('SELECT date, pieces, kg, species_name, planned FROM {p}stocking_events WHERE deleted_at IS NULL AND revir_id = ? AND date <= ? AND ((planned = 0 AND date <= ?) OR (planned = 1 AND date > ?)) ORDER BY date, id', $revirId, $to, $today, $today) as $r) {
            $stocking[] = ['date' => $r['date'], 'pieces' => $r['pieces'] === null ? null : (int) $r['pieces'], 'kg' => $r['kg'] === null ? null : (float) $r['kg'], 'species_name' => $r['species_name'], 'planned' => (int) $r['planned']];
        }
        $sold = [];
        foreach (Db::all("SELECT fishing_date, created_at FROM {p}tickets WHERE status = 'issued' AND revir_id = ? AND fishing_date BETWEEN ? AND ?", $revirId, $from, $to) as $r) {
            $sold[$r['fishing_date']][] = Time::pragueToday(Time::parse($r['created_at']));
        }
        // Vystavené místenky po dnech za celou historii (lovné dny a rybáři od zarybnění, i před začátkem řady).
        $fishedDates = [];
        $fishedSum = [0];
        foreach (Db::all("SELECT fishing_date AS date, COUNT(*) AS n FROM {p}tickets WHERE status = 'issued' AND revir_id = ? AND fishing_date <= ? GROUP BY fishing_date ORDER BY fishing_date", $revirId, $to) as $r) {
            $fishedDates[] = $r['date'];
            $fishedSum[] = end($fishedSum) + (int) $r['n'];
        }
        // Nasazené kusy (skutečná zarybnění) a úlovky po druzích za celou historii: prefixové součty po dnech.
        $stockRows = [];
        foreach ($stocking as $x) if (!$x['planned'] && ($x['pieces'] ?? 0) > 0) $stockRows[] = ['key' => $x['species_name'], 'date' => $x['date'], 'n' => $x['pieces']];
        $capacity = 0;
        foreach ($this->app->config['reviry'] as $r) if ($r['id'] === $revirId) $capacity = is_numeric($r['dailyCapacity'] ?? null) ? (float) $r['dailyCapacity'] : 0;
        $catchRows = Db::all("SELECT c.species AS `key`, t.fishing_date AS date, COUNT(*) AS n FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND t.revir_id = ? AND t.fishing_date <= ? GROUP BY c.species, t.fishing_date ORDER BY t.fishing_date", $revirId, $to);
        return ['revirId' => $revirId, 'days' => $days, 'stocking' => $stocking, 'sold' => $sold, 'today' => $today, 'fishedDates' => $fishedDates, 'fishedSum' => $fishedSum,
            'stocked' => self::prefixByKey($stockRows), 'caught' => self::prefixByKey($catchRows), 'capacity' => $capacity];
    }

    private static function pulseWeight(int $age): float
    {
        return $age < 0 ? 0.0 : ($age < self::PULSE_FULL_DAYS ? 1.0 : 0.5 ** (($age - self::PULSE_FULL_DAYS + 1) / self::PULSE_HALF_LIFE));
    }

    // Puls zarybnění ke dni date: nasazené kusy vážené stářím (pulseWeight), na jedno místo denní kapacity revíru.
    private static function stockPulseOf(array $s, string $date): float
    {
        $sum = 0.0;
        foreach ($s['stocking'] as $x) {
            if (!(($x['pieces'] ?? 0) > 0) || $x['date'] > $date) continue;
            $age = self::dayDiff($x['date'], $date);
            if ($age <= 60) $sum += $x['pieces'] * self::pulseWeight($age);
        }
        return $s['capacity'] > 0 ? $sum / $s['capacity'] : $sum;
    }

    // Den date je do FRESH_DAYS dní po zarybnění (skutečném, u budoucích dnů plánovaném).
    private static function freshOf(array $s, string $date): bool
    {
        foreach ($s['stocking'] as $x) if ($x['date'] <= $date && self::dayDiff($x['date'], $date) <= self::FRESH_DAYS) return true;
        return false;
    }

    // Řádky [key, date, n] seřazené podle data → key → [dates, sum] (sum[k] = součet prvních k dnů).
    private static function prefixByKey(array $rows): array
    {
        $out = [];
        foreach ($rows as $r) {
            $k = (string) $r['key'];
            if (!isset($out[$k])) $out[$k] = ['dates' => [], 'sum' => [0]];
            $last = count($out[$k]['dates']) - 1;
            if ($last >= 0 && $out[$k]['dates'][$last] === $r['date']) $out[$k]['sum'][$last + 1] += (int) $r['n'];
            else { $out[$k]['dates'][] = $r['date']; $out[$k]['sum'][] = end($out[$k]['sum']) + (int) $r['n']; }
        }
        return $out;
    }

    private static function sumBetween(?array $e, string $from, string $to): int
    {
        return $e ? $e['sum'][self::bound($e['dates'], $to, true)] - $e['sum'][self::bound($e['dates'], $from, false)] : 0;
    }

    // Zbývající ryby ke konci dne date jen z nasazení za posledních 90 dní: pro každý druh nasazené kusy v okně
    // minus úlovky toho druhu od prvního nasazení v okně, nejméně 0. Revír zatím bez zarybnění: null.
    private static function stockLeftOf(array $s, string $date): ?array
    {
        $from = Time::addDays($date, -(self::STOCK_WINDOW - 1));
        $stocked = 0;
        $left = 0;
        $ever = false;
        foreach ($s['stocked'] as $species => $e) {
            if ($e['dates'][0] > $date) continue;
            $ever = true;
            $a = self::bound($e['dates'], $from, false);
            $b = self::bound($e['dates'], $date, true);
            if ($b <= $a) continue;
            $n = $e['sum'][$b] - $e['sum'][$a];
            $stocked += $n;
            $left += max(0, $n - self::sumBetween($s['caught'][(string) $species] ?? null, $e['dates'][$a], $date));
        }
        return $ever ? ['stocked' => $stocked, 'left' => $left] : null;
    }

    // První index v seřazeném poli dat, jehož datum je > date (při strict) nebo >= date.
    private static function bound(array $dates, string $date, bool $strict): int
    {
        $lo = 0;
        $hi = count($dates);
        while ($lo < $hi) {
            $mid = ($lo + $hi) >> 1;
            if ($strict ? $dates[$mid] <= $date : $dates[$mid] < $date) $lo = $mid + 1; else $hi = $mid;
        }
        return $lo;
    }

    // Stav od posledního zarybnění (≤ cílový den T) do konce dne před dnem predikce O:
    // kalendářní dny do T, lovné dny (dny s vystavenou místenkou) a rybáři (místenky) v intervalu [zarybnění, O − 1].
    // Zarybnění po O − 1 (např. plánované) ještě nikdo nelovil: 0. Bez zarybnění null.
    private static function sinceStockOf(array $s, int $o, int $i): ?array
    {
        $T = $s['days'][$i];
        $last = null;
        foreach ($s['stocking'] as $x) if ($x['date'] <= $T['date']) $last = $x;
        if (!$last) return null;
        $until = Time::addDays($s['days'][$o]['date'], -1);
        $fishedDays = 0;
        $anglers = 0;
        if ($last['date'] <= $until) {
            $a = self::bound($s['fishedDates'], $last['date'], false);
            $b = self::bound($s['fishedDates'], $until, true);
            $fishedDays = max(0, $b - $a);
            $anglers = max(0, $s['fishedSum'][$b] - $s['fishedSum'][$a]);
        }
        return ['date' => $last['date'], 'planned' => (bool) $last['planned'], 'days' => self::dayDiff($last['date'], $T['date']), 'fishedDays' => $fishedDays, 'anglers' => $anglers];
    }

    private static function hasResult(array $d, array $s): bool
    {
        return $d['open'] && $d['date'] < $s['today'] && $d['returned'] > 0 && $d['returned'] >= self::MIN_RETURNED * $d['tickets'];
    }

    private static function targetValue(string $target, array $d, array $s): ?float
    {
        if ($target === 'pressure') return $d['open'] && $d['date'] < $s['today'] && self::isNum($d['dayPressure']) ? (float) $d['dayPressure'] : null;
        if (!self::hasResult($d, $s)) return null;
        if ($target === 'cpue') return $d['catches'] / $d['returned'];
        if ($target === 'length') return $d['catches'] > 0 && self::isNum($d['avgLength']) ? (float) $d['avgLength'] : null;
        return ($d['withCatch'] / $d['returned']) * 100;
    }

    private static function targetWeight(string $target, array $d): float
    {
        if ($target === 'pressure') return 1.0;
        return sqrt($target === 'length' ? $d['catches'] : $d['returned']);
    }

    private static function lagsOf(array $s, string $target): array
    {
        $last = [];
        $ewma = [];
        $l = null;
        $e = null;
        foreach ($s['days'] as $d) {
            $last[] = $l;
            $ewma[] = $e;
            $v = self::targetValue($target, $d, $s);
            if ($v !== null) { $l = $v; $e = $e === null ? $v : 0.5 * $e + 0.5 * $v; }
        }
        return ['last' => $last, 'ewma' => $ewma];
    }

    private static function tempMean(?array $w): ?float
    {
        return $w && self::isNum($w['tempMax'] ?? null) && self::isNum($w['tempMin'] ?? null) ? ($w['tempMax'] + $w['tempMin']) / 2 : null;
    }

    private static function diff($a, $b): ?float
    {
        return self::isNum($a) && self::isNum($b) ? $a - $b : null;
    }

    private static function featuresOf(array $s, array $lags, int $o, int $i): array
    {
        $T = $s['days'][$i];
        $prev = $s['days'][$i - 1] ?? null;
        $w = $T['weather'] ?? [];
        $pw = $prev['weather'] ?? [];
        $w = is_array($w) ? $w : [];
        $pw = is_array($pw) ? $pw : [];
        $recent = 0;
        $weekFrom = Time::addDays($T['date'], -6);
        foreach ($s['stocking'] as $x) {
            if ($x['date'] >= $weekFrom && $x['date'] <= $T['date']) $recent += $x['pieces'] ?? 0;
        }
        $since = self::sinceStockOf($s, $o, $i);
        $stockLeft = self::stockLeftOf($s, Time::addDays($s['days'][$o]['date'], -1)); // stav ke konci dne před dnem predikce
        $sinceStock = $since ? min(365, $since['days']) : 365;
        $presold = 0;
        foreach ($s['sold'][$T['date']] ?? [] as $d) if ($d <= $s['days'][$o]['date']) $presold++;
        $weekday = (int) gmdate('w', strtotime($T['date'] . ' 12:00:00 UTC'));
        return [
            $i - $o, $lags['last'][$o], $lags['ewma'][$o], $weekday === 0 || $weekday === 6 ? 1 : 0, log1p($T['openRun']),
            $stockLeft ? ($stockLeft['stocked'] > 0 ? $stockLeft['left'] / $stockLeft['stocked'] : 0) : null, $stockLeft ? log1p($stockLeft['left']) : null,
            log1p($sinceStock), log1p($recent), log1p(self::stockPulseOf($s, $T['date'])), $since ? log1p($since['fishedDays']) : null, $since ? log1p($since['anglers']) : null, log1p($presold), self::isNum($T['expectedTickets']) && $T['expectedTickets'] > 0 ? $presold / $T['expectedTickets'] : null,
            self::tempMean($w), self::diff(self::tempMean($w), self::tempMean($pw)), self::isNum($w['pressureHpa'] ?? null) ? (float) $w['pressureHpa'] : null, self::diff($w['pressureHpa'] ?? null, $pw['pressureHpa'] ?? null),
            self::isNum($w['windKmh'] ?? null) ? (float) $w['windKmh'] : null, self::isNum($w['precipitationMm'] ?? null) ? log1p(max(0, (float) $w['precipitationMm'])) : null, self::isNum($w['cloudCover'] ?? null) ? (float) $w['cloudCover'] : null,
        ];
    }

    private static function samplesOf(array $list, string $target): array
    {
        $out = [];
        foreach ($list as $s) {
            $lags = self::lagsOf($s, $target);
            foreach ($s['days'] as $i => $d) {
                $y = self::targetValue($target, $d, $s);
                if ($y === null) continue;
                for ($h = 1; $h <= self::HORIZONS && $i - $h >= 0; $h++) {
                    $o = $i - $h;
                    $out[] = ['key' => "{$s['revirId']}|{$s['days'][$o]['date']}|{$h}", 'revirId' => $s['revirId'], 'origin' => $s['days'][$o]['date'], 'date' => $d['date'], 'h' => $h, 'y' => $y,
                        'w' => self::targetWeight($target, $d), 'fresh' => self::freshOf($s, $d['date']), 'x' => self::featuresOf($s, $lags, $o, $i)];
                }
            }
        }
        usort($out, fn($a, $b) => $a['date'] < $b['date'] ? -1 : ($a['date'] > $b['date'] ? 1 : ($a['revirId'] < $b['revirId'] ? -1 : ($a['revirId'] > $b['revirId'] ? 1 : $a['h'] - $b['h']))));
        return $out;
    }

    // ---------- backtest ----------
    private static function backtest(array $samples): array
    {
        $origins = array_values(array_unique(array_column($samples, 'origin')));
        sort($origins);
        $origins = array_reverse($origins);
        $folds = [];
        foreach ($origins as $origin) {
            if (count($folds) >= self::MAX_FOLDS) break;
            $train = [];
            $test = [];
            foreach ($samples as $s) {
                if ($s['date'] < $origin) $train[] = $s;
                if ($s['origin'] === $origin) $test[] = $s;
            }
            $train = array_slice($train, -self::MAX_TRAIN);
            $days = [];
            foreach ($train as $s) $days[$s['revirId'] . '|' . $s['date']] = true;
            if (count($days) >= self::MIN_TRAIN && $test && count($train) >= 2 * self::MIN_LEAF) array_unshift($folds, ['train' => $train, 'test' => $test]);
        }
        $preds = [];
        foreach ($folds as $fold) {
            $fit = self::fitAll($fold['train']);
            foreach ($fold['test'] as $s) {
                $p = [];
                foreach (self::MODEL_IDS as $id) $p[$id] = self::predictOne($fit, $id, $s['x']);
                $preds[$s['key']] = ['y' => $s['y'], 'h' => $s['h'], 'fresh' => $s['fresh'], 'p' => $p];
            }
        }
        return ['folds' => count($folds), 'preds' => $preds];
    }

    private static function maeOf(array $rows, callable $err): ?float
    {
        if (!$rows) return null;
        $sum = 0.0;
        foreach ($rows as $r) $sum += $err($r);
        return $sum / count($rows);
    }

    private static function qualityOf(array $preds, string $target, callable $valueOf): array
    {
        $rows = array_values($preds);
        $err = fn($r) => abs(self::clip($target, $valueOf($r)) - $r['y']);
        $byH = [];
        for ($k = 1; $k <= self::HORIZONS; $k++) {
            $list = array_values(array_filter($rows, fn($r) => $r['h'] === $k));
            $byH[] = ['n' => count($list), 'mae' => self::maeOf($list, $err)];
        }
        return ['n' => count($rows), 'mae' => self::maeOf($rows, $err), 'byH' => $byH];
    }

    // Váhy multimodelu po horizontech: 1 / MAE modelu (bez backtestu stejné váhy). Jen modely ids, ostatní 0.
    // S fallback: chyba z quality, když má horizont aspoň MIN_FRESH vzorků, jinak z fallback.
    private static function weightsOf(array $quality, ?array $ids = null, ?array $fallback = null): array
    {
        $ids ??= self::MODEL_IDS;
        $out = [];
        for ($k = 0; $k < self::HORIZONS; $k++) {
            $inv = [];
            $sum = 0.0;
            foreach ($ids as $id) {
                $e = $quality[$id]['byH'][$k] ?? null;
                $m = null;
                if ($e && $e['n'] >= ($fallback !== null ? self::MIN_FRESH : 1)) $m = $e['mae'];
                else {
                    $f = $fallback[$id]['byH'][$k] ?? null;
                    if ($f && $f['n']) $m = $f['mae'];
                }
                $inv[$id] = $m === null ? null : 1 / max($m, 1e-6);
                $sum += $inv[$id] ?? 0;
            }
            $row = [];
            foreach (self::MODEL_IDS as $id) $row[$id] = !in_array($id, $ids, true) ? 0 : ($sum > 0 ? ($inv[$id] ?? 0) / $sum : 1 / count($ids));
            $out[] = $row;
        }
        return $out;
    }

    // Multimodel cíle (model.targets[t]): na čerstvě zarybněné dny váhy jen modelů, které zarybnění vidí.
    private static function ensembleOf(array $t, int $h, array $values, bool $fresh): float
    {
        $w = ($fresh ? $t['weightsFresh'] : $t['weights'])[$h - 1];
        $s = 0.0;
        foreach (self::MODEL_IDS as $id) $s += $w[$id] * $values[$id];
        return $s;
    }

    // ---------- nastavení ----------
    public function settings(): array
    {
        $saved = json_decode((string) Db::metaGet(self::SETTINGS_KEY), true);
        $saved = is_array($saved) ? $saved : [];
        return ['enabled' => is_bool($saved['enabled'] ?? null) ? $saved['enabled'] : self::DEFAULT_SETTINGS['enabled'],
            'period' => is_string($saved['period'] ?? null) && array_key_exists($saved['period'], self::PERIODS) ? $saved['period'] : self::DEFAULT_SETTINGS['period']];
    }

    public function setSettings(?array $actor, array $body): array
    {
        $next = $this->settings();
        if (array_key_exists('enabled', $body)) {
            if (!is_bool($body['enabled'])) throw new ApiError(400, 'invalid_settings', 'Zapnutí predikce musí být ano/ne.');
            $next['enabled'] = $body['enabled'];
        }
        if (array_key_exists('period', $body)) {
            $period = Js::str($body['period']);
            if (!array_key_exists($period, self::PERIODS)) throw new ApiError(400, 'invalid_period', 'Perioda doučení musí být manual, week, month nebo season.');
            $next['period'] = $period;
        }
        Db::metaSet(self::SETTINGS_KEY, (string) wp_json_encode($next));
        Db::exec('INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
            Time::nowIso(), $actor['id'] ?? null, 'prediction_settings_set', 'prediction', 'model', wp_json_encode($next));
        return ['settings' => $next, 'status' => $this->status()];
    }

    private static function seasonOpened(string $today): ?string
    {
        $d = Db::val('SELECT MAX(opens_on) AS d FROM {p}seasons WHERE deleted_at IS NULL AND opens_on <= ?', $today);
        return $d ? (string) $d : null;
    }

    private static function seasonAfter(string $date): ?string
    {
        $d = Db::val('SELECT MIN(opens_on) AS d FROM {p}seasons WHERE deleted_at IS NULL AND opens_on > ?', $date);
        return $d ? (string) $d : null;
    }

    // ---------- trénink ----------
    public function train($from = null, $to = null, string $mode = 'full', ?array $actor = null): array
    {
        if (!$this->settings()['enabled']) throw new ApiError(400, 'prediction_disabled', 'Predikce je vypnutá – nejdřív ji zapněte.');
        @set_time_limit(300);
        $from = $from === null || $from === '' ? null : Js::str($from);
        $to = $to === null || $to === '' ? null : Js::str($to);
        $today = Time::pragueToday();
        $yesterday = Time::addDays($today, -1);
        if ($from !== null && !Time::isIsoDate($from)) throw new ApiError(400, 'invalid_date', 'Zadejte začátek rozsahu.');
        if ($to !== null && !Time::isIsoDate($to)) throw new ApiError(400, 'invalid_date', 'Zadejte konec rozsahu.');
        $end = $to && $to < $yesterday ? $to : $yesterday;
        $list = [];
        foreach ($this->app->config['reviry'] as $revir) {
            $first = Db::val("SELECT MIN(fishing_date) AS d FROM {p}tickets WHERE status = 'issued' AND revir_id = ?", $revir['id']);
            if (!$first) continue;
            $start = $from && $from > $first ? $from : $first;
            if ($start > $end) continue;
            $list[] = $this->seriesOf($revir['id'], $start, $end, $today);
        }
        if ($from && $end < $from) throw new ApiError(400, 'invalid_date', 'Konec rozsahu musí být po začátku.');
        $samples = [];
        foreach (self::TARGETS as $t) $samples[$t] = self::samplesOf($list, $t);
        $resultDays = 0;
        foreach ($list as $s) foreach ($s['days'] as $d) if (self::targetValue('cpue', $d, $s) !== null) $resultDays++;
        if ($resultDays < self::MIN_DAYS) throw new ApiError(400, 'not_enough_data', 'Na trénink je potřeba aspoň ' . self::MIN_DAYS . " dní s odevzdanými místenkami (v rozsahu je {$resultDays}).");
        $targets = [];
        $backtests = [];
        foreach (self::TARGETS as $target) {
            $list2 = $samples[$target];
            $bt = self::backtest($list2);
            $quality = [];
            foreach (self::MODEL_IDS as $id) $quality[$id] = self::qualityOf($bt['preds'], $target, fn($r) => $r['p'][$id]);
            $weights = self::weightsOf($quality);
            $freshPreds = array_filter($bt['preds'], fn($r) => $r['fresh']);
            $aware = array_values(array_diff(self::MODEL_IDS, self::BASELINES));
            $freshQuality = [];
            foreach ($aware as $id) $freshQuality[$id] = self::qualityOf($freshPreds, $target, fn($r) => $r['p'][$id]);
            $weightsFresh = self::weightsOf($freshQuality, $aware, $quality);
            $tw = ['weights' => $weights, 'weightsFresh' => $weightsFresh];
            $quality[self::ENSEMBLE] = self::qualityOf($bt['preds'], $target, fn($r) => self::ensembleOf($tw, $r['h'], $r['p'], $r['fresh']));
            $backtests[$target] = $bt;
            $days = [];
            foreach ($list2 as $s) $days[$s['revirId'] . '|' . $s['date']] = true;
            $targets[$target] = ['samples' => count($list2), 'days' => count($days), 'folds' => $bt['folds'], 'fresh' => count($freshPreds), 'quality' => $quality, 'weights' => $weights, 'weightsFresh' => $weightsFresh, 'fit' => $list2 ? self::fitAll($list2) : null];
        }
        // Fúze úspěšnosti: přímý model vs. odhad z úlovků (Poisson).
        $fusion = [];
        $fusedQuality = [];
        $cpuePreds = $backtests['cpue']['preds'];
        foreach (array_merge(self::MODEL_IDS, [self::ENSEMBLE]) as $id) {
            $valueOf = fn(string $target, array $r) => $id === self::ENSEMBLE ? self::ensembleOf($targets[$target], $r['h'], $r['p'], $r['fresh']) : $r['p'][$id];
            $rows = [];
            foreach ($backtests['success']['preds'] as $key => $r) {
                if (!isset($cpuePreds[$key])) continue;
                $rows[] = ['h' => $r['h'], 'y' => $r['y'], 'direct' => self::clip('success', $valueOf('success', $r)), 'poisson' => self::poisson(self::clip('cpue', $valueOf('cpue', $cpuePreds[$key])))];
            }
            $fusion[$id] = [];
            for ($k = 1; $k <= self::HORIZONS; $k++) {
                $list3 = array_values(array_filter($rows, fn($r) => $r['h'] === $k));
                if (!$list3) { $fusion[$id][] = 0.5; continue; }
                $ed = self::maeOf($list3, fn($r) => abs($r['direct'] - $r['y']));
                $ep = self::maeOf($list3, fn($r) => abs($r['poisson'] - $r['y']));
                $fusion[$id][] = (1 / max($ed, 1e-6)) / (1 / max($ed, 1e-6) + 1 / max($ep, 1e-6));
            }
            $fused = [];
            foreach ($rows as $r) { $wd = $fusion[$id][$r['h'] - 1]; $fused[] = ['h' => $r['h'], 'y' => $r['y'], 'p' => $wd * $r['direct'] + (1 - $wd) * $r['poisson']]; }
            $err = fn($r) => abs($r['p'] - $r['y']);
            $byH = [];
            for ($k = 1; $k <= self::HORIZONS; $k++) { $l = array_values(array_filter($fused, fn($r) => $r['h'] === $k)); $byH[] = ['n' => count($l), 'mae' => self::maeOf($l, $err)]; }
            $fusedQuality[$id] = ['n' => count($fused), 'mae' => self::maeOf($fused, $err), 'byH' => $byH];
        }
        $firstDates = [];
        foreach ($list as $s) if ($s['days']) $firstDates[] = $s['days'][0]['date'];
        sort($firstDates);
        $model = ['version' => 1, 'trainedAt' => Time::nowIso(), 'mode' => $mode, 'days' => $resultDays, 'from' => $from, 'to' => $to, 'dataFrom' => $firstDates[0] ?? null, 'dataTo' => $end,
            'features' => self::FEATURES, 'targets' => $targets, 'fusion' => $fusion, 'fusedQuality' => $fusedQuality];
        Db::metaSet(self::META_KEY, (string) wp_json_encode($model));
        Db::metaSet(self::CHECK_KEY, $model['trainedAt']);
        Db::exec('INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
            Time::nowIso(), $actor['id'] ?? null, 'prediction_trained', 'prediction', 'model', wp_json_encode(['mode' => $mode, 'from' => $model['from'], 'to' => $model['to'], 'days' => $resultDays]));
        return $this->status($model);
    }

    // Úloha: podle periody doučí model (stejný začátek rozsahu); bez modelu zkusí první trénink nejvýš jednou denně.
    public function autoTrain(): array
    {
        $settings = $this->settings();
        if (!$settings['enabled']) return ['skipped' => 'predikce je vypnutá'];
        if ($settings['period'] === 'manual') return ['skipped' => 'doučení jen ručně'];
        $model = $this->stored();
        $now = Time::ms(Time::now());
        if ($model && $settings['period'] === 'season') {
            $opened = self::seasonOpened(Time::pragueToday());
            if (!$opened || Time::pragueToday(Time::parse($model['trainedAt'])) >= $opened) return ['skipped' => 'model je z této sezony'];
        } elseif ($model && $now - (int) Time::msOf($model['trainedAt']) < self::PERIODS[$settings['period']] * 86400000) return ['skipped' => 'model je čerstvý'];
        $checked = (int) (Time::msOf(Db::metaGet(self::CHECK_KEY)) ?? 0);
        if (!$model && $now - $checked < 86400000) return ['skipped' => 'málo dat (zkusí se zítra)'];
        Db::metaSet(self::CHECK_KEY, Time::nowIso());
        try {
            $s = $this->train(($model ?? $this->storedRaw())['from'] ?? null, null, 'auto');
            return ['trained' => true, 'days' => $s['days']];
        } catch (ApiError $e) {
            if ($e->apiCode === 'not_enough_data') return ['skipped' => $e->getMessage()];
            throw $e;
        }
    }

    private static function nextAutoOf(array $model, array $s): ?string
    {
        if (!$s['enabled'] || $s['period'] === 'manual') return null;
        $trained = Time::pragueToday(Time::parse($model['trainedAt']));
        if ($s['period'] === 'season') return self::seasonAfter($trained);
        return Time::addDays($trained, self::PERIODS[$s['period']]);
    }

    public function status(?array $model = null): array
    {
        $model ??= $this->stored();
        $settings = $this->settings();
        if (!$model) return ['trainedAt' => null, 'minDays' => self::MIN_DAYS, 'settings' => $settings];
        $samples = [];
        $folds = [];
        foreach (self::TARGETS as $t) { $samples[$t] = $model['targets'][$t]['samples']; $folds[$t] = $model['targets'][$t]['folds']; }
        return ['trainedAt' => $model['trainedAt'], 'mode' => $model['mode'], 'from' => $model['from'], 'to' => $model['to'], 'dataFrom' => $model['dataFrom'], 'dataTo' => $model['dataTo'],
            'nextAuto' => self::nextAutoOf($model, $settings), 'minDays' => self::MIN_DAYS, 'settings' => $settings,
            'days' => $model['days'] ?? $model['targets']['cpue']['days'], 'samples' => $samples, 'folds' => $folds];
    }

    // ---------- předpověď ----------
    public function forecast($revirId): array
    {
        $config = $this->app->config;
        $id = Js::str($revirId ?: ($config['reviry'][0]['id'] ?? ''));
        $revir = null;
        foreach ($config['reviry'] as $r) if ($r['id'] === $id) $revir = $r;
        if (!$revir) throw new ApiError(400, 'unknown_revir', 'Revír neexistuje.');
        $today = Time::pragueToday();
        // Vypnutá predikce: jen stav a nastavení, nic se nepočítá.
        if (!$this->settings()['enabled']) return ['enabled' => false, 'revirId' => $id, 'revir' => $revir['name'], 'today' => $today, 'status' => $this->status(), 'models' => self::MODELS,
            'quality' => (object) [], 'weights' => null, 'weightsFresh' => null, 'history' => [], 'stocking' => [], 'stockLeft' => null, 'days' => [], 'forecasts' => (object) []];
        $model = $this->stored();
        $s = $this->seriesOf($id, Time::addDays($today, -self::LOOKBACK_DAYS), Time::addDays($today, self::HORIZONS), $today);
        $o = 0;
        foreach ($s['days'] as $i => $d) if ($d['date'] === $today) $o = $i;
        $all = array_merge(self::MODEL_IDS, [self::ENSEMBLE]);
        $quality = [];
        if ($model) {
            foreach ($all as $m) {
                foreach (self::TARGETS as $t) $quality[$m][$t] = self::summary($model['targets'][$t]['quality'][$m] ?? null, $model['targets'][$t]['quality']['last'] ?? null);
                $quality[$m]['successFused'] = self::summary($model['fusedQuality'][$m] ?? null, $model['targets']['success']['quality']['last'] ?? null);
            }
        }
        $history = [];
        for ($i = max(0, $o - self::HISTORY_DAYS + 1); $i <= $o; $i++) {
            $d = $s['days'][$i];
            $history[] = ['date' => $d['date'], 'open' => $d['open'], 'tickets' => $d['tickets'], 'returned' => $d['returned'],
                'pressure' => self::rnd(self::targetValue('pressure', $d, $s), 2), 'cpue' => self::rnd(self::targetValue('cpue', $d, $s), 2),
                'length' => self::rnd(self::targetValue('length', $d, $s), 1), 'success' => self::rnd(self::targetValue('success', $d, $s), 1), 'weather' => $d['weather']];
        }
        $historyFrom = $history[0]['date'] ?? $today;
        $stocking = [];
        foreach ($s['stocking'] as $x) if ($x['date'] >= $historyFrom) $stocking[] = ['date' => $x['date'], 'species' => $x['species_name'], 'pieces' => $x['pieces'], 'kg' => $x['kg'], 'planned' => (bool) $x['planned']];
        $days = [];
        $forecasts = [];
        foreach ($all as $m) $forecasts[$m] = [];
        for ($h = 1; $h <= self::HORIZONS; $h++) {
            $d = $s['days'][$o + $h] ?? null;
            if (!$d) continue;
            $dayStock = [];
            foreach ($s['stocking'] as $x) if ($x['date'] === $d['date']) $dayStock[] = ['species' => $x['species_name'], 'pieces' => $x['pieces'], 'kg' => $x['kg'], 'planned' => (bool) $x['planned']];
            $fresh = self::freshOf($s, $d['date']);
            $days[] = ['date' => $d['date'], 'h' => $h, 'open' => $d['open'], 'presold' => count($s['sold'][$d['date']] ?? []), 'expectedTickets' => $d['expectedTickets'], 'weather' => $d['weather'], 'stocking' => $dayStock, 'sinceStocking' => self::sinceStockOf($s, $o, $o + $h),
                'stockPulse' => self::rnd(self::stockPulseOf($s, $d['date']), 2), 'fresh' => $fresh];
            if (!$model || !$d['open']) { foreach ($all as $m) $forecasts[$m][] = null; continue; }
            $raw = [];
            foreach (self::TARGETS as $t) {
                $fit = $model['targets'][$t]['fit'] ?? null;
                if (!$fit) { $raw[$t] = null; continue; }
                $x = self::featuresOf($s, self::lagsOf($s, $t), $o, $o + $h);
                $raw[$t] = [];
                foreach (self::MODEL_IDS as $m) $raw[$t][$m] = self::predictOne($fit, $m, $x);
                $raw[$t][self::ENSEMBLE] = self::ensembleOf($model['targets'][$t], $h, $raw[$t], $fresh);
            }
            foreach ($all as $m) {
                $out = ['date' => $d['date'], 'h' => $h];
                foreach (self::TARGETS as $t) {
                    if (!$raw[$t]) { $out[$t] = null; continue; }
                    $value = self::clip($t, $raw[$t][$m]);
                    $err = self::errorOf($model['targets'][$t]['quality'][$m] ?? null, $h);
                    $out[$t] = ['value' => self::rnd($value, self::DIGITS[$t]), 'low' => $err === null ? null : self::rnd(self::clip($t, $value - $err), self::DIGITS[$t]), 'high' => $err === null ? null : self::rnd(self::clip($t, $value + $err), self::DIGITS[$t])];
                }
                $out['tickets'] = $out['pressure'] && self::isNum($d['expectedTickets']) ? self::rnd($out['pressure']['value'] * $d['expectedTickets'], 1) : null;
                if ($out['success'] && $out['cpue']) {
                    $wd = $model['fusion'][$m][$h - 1] ?? 0.5;
                    $fromCatches = self::poisson((float) $out['cpue']['value']);
                    $direct = self::clip('success', $raw['success'][$m]);
                    $value = $wd * $direct + (1 - $wd) * $fromCatches;
                    $err = self::errorOf($model['fusedQuality'][$m] ?? null, $h);
                    $out['successFused'] = ['value' => self::rnd($value, 1), 'low' => $err === null ? null : self::rnd(self::clip('success', $value - $err), 1), 'high' => $err === null ? null : self::rnd(self::clip('success', $value + $err), 1),
                        'direct' => self::rnd($direct, 1), 'fromCatches' => self::rnd($fromCatches, 1), 'directWeight' => self::rnd($wd, 2)];
                } else $out['successFused'] = null;
                $forecasts[$m][] = $out;
            }
        }
        $view = function (string $key) use ($model) {
            $out = [];
            foreach (self::TARGETS as $t) {
                $out[$t] = [];
                foreach ($model['targets'][$t][$key] as $w) { $row = []; foreach ($w as $k => $v) $row[$k] = self::rnd($v, 3); $out[$t][] = $row; }
            }
            return $out;
        };
        $weights = $model ? $view('weights') : null;
        $weightsFresh = $model ? $view('weightsFresh') : null;
        return ['enabled' => true, 'revirId' => $id, 'revir' => $revir['name'], 'today' => $today, 'status' => $this->status($model), 'models' => self::MODELS, 'quality' => (object) $quality, 'weights' => $weights, 'weightsFresh' => $weightsFresh,
            'history' => $history, 'stocking' => $stocking, 'stockLeft' => self::stockLeftOf($s, Time::addDays($today, -1)), 'days' => $days, 'forecasts' => $forecasts];
    }

    private static function errorOf(?array $q, int $h): ?float
    {
        $e = $q['byH'][$h - 1] ?? null;
        if ($e && $e['n']) return (float) $e['mae'];
        return $q && $q['n'] ? (float) $q['mae'] : null;
    }

    private static function summary(?array $q, ?array $base): ?array
    {
        if (!$q) return null;
        $byH = [];
        foreach ($q['byH'] as $e) $byH[] = ['n' => $e['n'], 'mae' => self::rnd($e['mae'], 3)];
        return ['n' => $q['n'], 'mae' => self::rnd($q['mae'], 3), 'byH' => $byH, 'skill' => $q['n'] && ($base['n'] ?? 0) && $base['mae'] > 0 ? self::rnd(1 - $q['mae'] / $base['mae'], 3) : null];
    }
}
