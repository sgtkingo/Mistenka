<?php
// Rybářský tlak vůči obvyklému (src/node/lib/pressure.js). Obsazenost dne = vystavené místenky / místa revírů
// otevřených ten den (sezona revíru nebo celé MO, bez mimořádného uzavření; podrevíry v prodeji, jinak revír; současné
// kapacity). Obvyklá obsazenost = místenky / místa za 30 dní před dnem (bez něj), nejdřív od první vystavené místenky
// (kratší historie = tolik dní, kolik je). Rybářský tlak = obsazenost dne / obvyklá: 1 = jako obvykle, 1,5 = o polovinu
// víc rybářů, než bývá. Obvyklý počet rybářů = obvyklá obsazenost × místa toho dne. Za období = průměr denních tlaků.
namespace Mistenka;

defined('ABSPATH') || exit;

final class Pressure
{
    public const BASELINE_DAYS = 30;

    private static function capacityOf(array $r): int
    {
        $subs = $r['saleSubdistricts'] ?? [];
        if ($subs) return array_sum(array_map(fn($s) => (int) ($s['dailyCapacity'] ?? 0), $subs));
        return (int) ($r['dailyCapacity'] ?? 0);
    }

    // Dny from–to (revír, nebo null = všechny): { date, open, tickets, capacity, pressure, expectedTickets }.
    public static function daily(array $config, ?string $revirId, string $from, string $to): array
    {
        $calcFrom = Time::addDays($from, -self::BASELINE_DAYS);
        $reviry = $revirId ? array_values(array_filter($config['reviry'], fn($r) => $r['id'] === $revirId)) : $config['reviry'];
        $seasons = Db::all('SELECT revir_id, opens_on, closes_on FROM {p}seasons WHERE deleted_at IS NULL');
        $closures = Db::all('SELECT revir_id, date_from, date_to FROM {p}closures WHERE deleted_at IS NULL AND date_to >= ? AND date_from <= ?', $calcFrom, $to);
        $applies = fn(array $row, string $id) => !$row['revir_id'] || $row['revir_id'] === $id;
        $isOpen = function (string $id, string $date) use ($seasons, $closures, $applies): bool {
            foreach ($closures as $c) if ($applies($c, $id) && $c['date_from'] <= $date && $date <= $c['date_to']) return false;
            foreach ($seasons as $s) if ($applies($s, $id) && $s['opens_on'] <= $date && (!$s['closes_on'] || $date <= $s['closes_on'])) return true;
            return false;
        };
        $scope = '(? IS NULL OR revir_id = ?)';
        $first = Db::val("SELECT MIN(fishing_date) AS d FROM {p}tickets WHERE status = 'issued' AND {$scope}", $revirId, $revirId);
        $counts = [];
        foreach (Db::all("SELECT fishing_date, COUNT(*) AS n FROM {p}tickets WHERE status = 'issued' AND fishing_date BETWEEN ? AND ? AND {$scope} GROUP BY fishing_date", $calcFrom, $to, $revirId, $revirId) as $r) {
            $counts[$r['fishing_date']] = (int) $r['n'];
        }
        $all = [];
        for ($date = $calcFrom; $date <= $to; $date = Time::addDays($date, 1)) {
            $capacity = 0;
            $open = false;
            foreach ($reviry as $r) if ($isOpen($r['id'], $date)) { $open = true; $capacity += self::capacityOf($r); }
            $all[] = ['date' => $date, 'open' => $open, 'tickets' => $counts[$date] ?? 0, 'capacity' => $capacity];
        }
        $out = [];
        for ($i = self::BASELINE_DAYS; $i < count($all); $i++) {
            $d = $all[$i];
            $tickets = 0;
            $capacity = 0;
            for ($k = $i - self::BASELINE_DAYS; $k < $i; $k++) if ($first && $all[$k]['date'] >= $first) { $tickets += $all[$k]['tickets']; $capacity += $all[$k]['capacity']; }
            $usual = $capacity ? $tickets / $capacity : null; // obvyklá obsazenost
            $occupancy = $d['capacity'] ? $d['tickets'] / $d['capacity'] : null;
            $out[] = ['date' => $d['date'], 'open' => $d['open'], 'tickets' => $d['tickets'], 'capacity' => $d['capacity'],
                'pressure' => $occupancy !== null && $usual ? Js::round2($occupancy / $usual) : null,
                'expectedTickets' => $usual !== null && $d['capacity'] ? Js::round1($usual * $d['capacity']) : null];
        }
        return $out;
    }

    // Průměr denních tlaků (dny, kdy jde spočítat): { pressure, pressureDays }.
    public static function average(array $days): array
    {
        $values = array_values(array_filter(array_column($days, 'pressure'), fn($v) => $v !== null));
        return ['pressure' => $values ? Js::round2(array_sum($values) / count($values)) : null, 'pressureDays' => count($values)];
    }
}
