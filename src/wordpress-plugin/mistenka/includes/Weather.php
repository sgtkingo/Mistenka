<?php
// Počasí po dnech na revírech (src/node/lib/weather.js). Zdroj: Open-Meteo (open-meteo.com, data CC BY 4.0, bez
// klíče) podle GPS revíru, denní hodnoty v místním čase (Europe/Prague). Úloha „weather“ nejvýš jednou za 3 hodiny:
//   1. naimportuje přiložený soubor config/weather/<revír>.json (dodaný s buildem; dny, které už v databázi jsou,
//      nepřepíše),
//   2. stáhne chybějící dny od začátku lovu (první vystavená místenka revíru, nejvýš 92 dní zpět) do dneška a znovu
//      dny, které ještě neskončily (final = 0).
// Stahování vypne konfigurace weather.fetch = false (testy) – import souboru běží i tak.
namespace Mistenka;

defined('ABSPATH') || exit;

final class Weather
{
    private const API = 'https://api.open-meteo.com/v1/forecast';
    private const DAILY = ['temperature_2m_max', 'temperature_2m_min', 'wind_speed_10m_max', 'wind_gusts_10m_max', 'wind_direction_10m_dominant',
        'cloud_cover_mean', 'weather_code', 'precipitation_sum', 'pressure_msl_mean', 'sunrise', 'sunset'];
    private const MAX_BACK_DAYS = 92; // Open-Meteo forecast API drží zpětně nejvýš 92 dní
    private const INTERVAL_MS = 3 * 3600 * 1000;
    private const FORECAST_DAYS = 3; // předpověď na 3 dny dopředu (predikce úspěšnosti lovu); budoucí dny mají final = 0 a stahují se znovu
    private const COLUMNS = ['temp_max', 'temp_min', 'wind_kmh', 'gusts_kmh', 'wind_dir', 'cloud_cover', 'weather_code', 'precipitation_mm', 'pressure_hpa', 'sunrise', 'sunset'];
    private const DIRECTIONS = ['S', 'SV', 'V', 'JV', 'J', 'JZ', 'Z', 'SZ'];

    // Souřadnice revíru: GPS revíru, jinak prvního podrevíru s GPS.
    public static function revirGps(array $revir): ?array
    {
        $ok = fn($g) => is_array($g) && is_numeric($g['lat'] ?? null) && is_numeric($g['lon'] ?? null);
        if ($ok($revir['gps'] ?? null)) return ['lat' => (float) $revir['gps']['lat'], 'lon' => (float) $revir['gps']['lon']];
        foreach ($revir['subdistrictList'] ?? [] as $s) if ($ok($s['gps'] ?? null)) return ['lat' => (float) $s['gps']['lat'], 'lon' => (float) $s['gps']['lon']];
        return null;
    }

    // Slovní popis (stejný v Node): obloha podle průměrné oblačnosti, jev podle kódu WMO, směr větru (odkud vane).
    public static function skyOf($cover): ?string
    {
        if ($cover === null) return null;
        if ($cover < 20) return 'slunečno';
        if ($cover < 50) return 'polojasno';
        if ($cover < 85) return 'oblačno';
        return 'zataženo';
    }

    public static function conditionsOf($code): ?string
    {
        if ($code === null) return null;
        if ($code >= 95) return 'bouřka';
        if (($code >= 71 && $code <= 77) || $code === 85 || $code === 86) return 'sníh';
        if (in_array($code, [56, 57, 66, 67], true)) return 'mrznoucí déšť';
        if (($code >= 61 && $code <= 65) || ($code >= 80 && $code <= 82)) return 'déšť';
        if ($code >= 51 && $code <= 55) return 'mrholení';
        if ($code === 45 || $code === 48) return 'mlha';
        return null;
    }

    public static function directionOf($deg): ?string
    {
        if ($deg === null) return null;
        $d = fmod(fmod((float) $deg, 360) + 360, 360);
        return self::DIRECTIONS[((int) round($d / 45)) % 8];
    }

    private static function num($v): ?float
    {
        return $v === null || $v === '' || !is_numeric($v) ? null : (float) $v;
    }

    private static function int($v): ?int
    {
        $n = self::num($v);
        return $n === null ? null : (int) round($n);
    }

    private static function hhmm($v): ?string
    {
        return preg_match('/(\d{2}):(\d{2})/', (string) $v, $m) ? "{$m[1]}:{$m[2]}" : null;
    }

    // Řádek tabulky → tvar API.
    public static function shape(?array $row): ?array
    {
        if (!$row) return null;
        $f = fn($k) => self::num($row[$k] ?? null);
        $i = fn($k) => self::int($row[$k] ?? null);
        return [
            'date' => $row['date'], 'final' => (bool) (int) $row['final'], 'tempMax' => $f('temp_max'), 'tempMin' => $f('temp_min'), 'windKmh' => $f('wind_kmh'),
            'gustsKmh' => $f('gusts_kmh'), 'windDir' => $i('wind_dir'), 'wind' => self::directionOf($i('wind_dir')), 'cloudCover' => $i('cloud_cover'),
            'sky' => self::skyOf($i('cloud_cover')), 'weatherCode' => $i('weather_code'), 'conditions' => self::conditionsOf($i('weather_code')),
            'precipitationMm' => $f('precipitation_mm'), 'pressureHpa' => $f('pressure_hpa'), 'sunrise' => $row['sunrise'] ?? null, 'sunset' => $row['sunset'] ?? null,
        ];
    }

    private array $config;

    public function __construct(array $config)
    {
        $this->config = $config;
    }

    private function save(string $revirId, array $day, string $source, bool $replace): int
    {
        $values = [self::num($day['tempMax'] ?? null), self::num($day['tempMin'] ?? null), self::num($day['windKmh'] ?? null), self::num($day['gustsKmh'] ?? null),
            self::int($day['windDir'] ?? null), self::int($day['cloudCover'] ?? null), self::int($day['weatherCode'] ?? null), self::num($day['precipitationMm'] ?? null),
            self::num($day['pressureHpa'] ?? null), self::hhmm($day['sunrise'] ?? null), self::hhmm($day['sunset'] ?? null)];
        $final = $day['date'] < Time::pragueToday() ? 1 : 0;
        $cols = implode(', ', self::COLUMNS);
        $marks = implode(', ', array_fill(0, count(self::COLUMNS), '?'));
        $sql = "INSERT INTO {p}weather_days (revir_id, date, {$cols}, final, source, fetched_at) VALUES (?, ?, {$marks}, ?, ?, ?)";
        if ($replace) {
            $set = implode(', ', array_map(fn($c) => "{$c} = VALUES({$c})", array_merge(self::COLUMNS, ['final', 'source', 'fetched_at'])));
            $sql .= " ON DUPLICATE KEY UPDATE {$set}";
        } else {
            $sql = preg_replace('/^INSERT INTO/', 'INSERT IGNORE INTO', $sql);
        }
        return Db::exec($sql, $revirId, $day['date'], ...array_merge($values, [$final, $source, Time::nowIso()])) ? 1 : 0;
    }

    private function configDir(): string
    {
        return dirname(Env::configFile());
    }

    // Přiložený soubor config/weather/<revír>.json: { revirId, source, days: [{ date, tempMax, tempMin, … }] }.
    public function importFiles(): int
    {
        $imported = 0;
        foreach ($this->config['reviry'] as $revir) {
            $file = $this->configDir() . '/weather/' . $revir['id'] . '.json';
            if (!is_file($file)) continue;
            $doc = json_decode((string) file_get_contents($file), true);
            if (!is_array($doc)) { error_log("[Místenka počasí] {$file}: neplatný JSON"); continue; }
            foreach (is_array($doc['days'] ?? null) ? $doc['days'] : [] as $day) {
                if (is_array($day) && Time::isIsoDate($day['date'] ?? null)) $imported += $this->save($revir['id'], $day, (string) ($doc['source'] ?? 'file'), false);
            }
        }
        return $imported;
    }

    private function fetchRange(array $gps, string $from, string $to): array
    {
        $url = self::API . '?latitude=' . $gps['lat'] . '&longitude=' . $gps['lon'] . '&daily=' . implode(',', self::DAILY)
            . '&timezone=Europe%2FPrague&start_date=' . $from . '&end_date=' . $to;
        $response = wp_remote_get($url, ['timeout' => 15, 'headers' => ['User-Agent' => 'Mistenka (rybarske mistenky)']]);
        if (is_wp_error($response)) throw new \RuntimeException('Open-Meteo: ' . $response->get_error_message());
        $status = (int) wp_remote_retrieve_response_code($response);
        if ($status !== 200) throw new \RuntimeException("Open-Meteo HTTP {$status}");
        $d = json_decode((string) wp_remote_retrieve_body($response), true)['daily'] ?? [];
        $out = [];
        foreach ($d['time'] ?? [] as $i => $date) {
            $out[] = ['date' => $date, 'tempMax' => $d['temperature_2m_max'][$i] ?? null, 'tempMin' => $d['temperature_2m_min'][$i] ?? null,
                'windKmh' => $d['wind_speed_10m_max'][$i] ?? null, 'gustsKmh' => $d['wind_gusts_10m_max'][$i] ?? null, 'windDir' => $d['wind_direction_10m_dominant'][$i] ?? null,
                'cloudCover' => $d['cloud_cover_mean'][$i] ?? null, 'weatherCode' => $d['weather_code'][$i] ?? null, 'precipitationMm' => $d['precipitation_sum'][$i] ?? null,
                'pressureHpa' => $d['pressure_msl_mean'][$i] ?? null, 'sunrise' => $d['sunrise'][$i] ?? null, 'sunset' => $d['sunset'][$i] ?? null];
        }
        return $out;
    }

    // Úloha: import souboru, pak stažení chybějících a neukončených dnů (nejvýš jednou za 3 hodiny, force = hned).
    public function run(bool $force = false): array
    {
        $imported = $this->importFiles();
        if (($this->config['weather']['fetch'] ?? true) === false) return ['imported' => $imported, 'fetched' => 0, 'skipped' => 'stahování vypnuto (weather.fetch)'];
        $nowMs = (int) (microtime(true) * 1000);
        $last = (int) (Db::metaGet('weather_fetched_at') ?? 0);
        if (!$force && $nowMs - $last < self::INTERVAL_MS) return ['imported' => $imported, 'fetched' => 0];
        Db::metaSet('weather_fetched_at', (string) $nowMs);
        $today = Time::pragueToday();
        $end = Time::addDays($today, self::FORECAST_DAYS);
        $earliest = Time::addDays($today, -self::MAX_BACK_DAYS + 1);
        $fetched = 0;
        $errors = [];
        foreach ($this->config['reviry'] as $revir) {
            $gps = self::revirGps($revir);
            if (!$gps) continue;
            $first = Db::val("SELECT MIN(fishing_date) AS d FROM {p}tickets WHERE status = 'issued' AND revir_id = ?", $revir['id']);
            $from = !$first || $first > $today ? $today : ($first < $earliest ? $earliest : $first);
            $have = [];
            foreach (Db::all('SELECT date FROM {p}weather_days WHERE revir_id = ? AND date BETWEEN ? AND ? AND final = 1', $revir['id'], $from, $today) as $r) $have[$r['date']] = true;
            $missing = null;
            for ($date = $from; $date <= $end; $date = Time::addDays($date, 1)) if (!isset($have[$date])) { $missing = $date; break; }
            if (!$missing) continue;
            try {
                foreach ($this->fetchRange($gps, $missing, $end) as $day) if (!isset($have[$day['date']])) $fetched += $this->save($revir['id'], $day, 'open-meteo', true);
            } catch (\Throwable $e) { $errors[] = "{$revir['id']}: " . $e->getMessage(); }
        }
        return array_merge(['imported' => $imported, 'fetched' => $fetched], $errors ? ['errors' => $errors] : []);
    }

    // Počasí revíru pro dny from–to (bez revíru = první revír s daty v pořadí konfigurace): date → tvar API.
    public function byDate(?string $revirId, string $from, string $to): array
    {
        $ids = $revirId ? [$revirId] : array_map(fn($r) => $r['id'], $this->config['reviry']);
        $out = [];
        foreach ($ids as $id) {
            foreach (Db::all('SELECT * FROM {p}weather_days WHERE revir_id = ? AND date BETWEEN ? AND ? ORDER BY date', $id, $from, $to) as $row) {
                if (!isset($out[$row['date']])) $out[$row['date']] = self::shape($row);
            }
        }
        return $out;
    }
}
