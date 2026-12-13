<?php
// Zarybnění, přehledy a uzávěrky (src/node/lib/reports.js).
namespace Mistenka;

defined('ABSPATH') || exit;

final class Reports
{
    // Věkové kategorie násady obecně pro všechny druhy: 0 (roček) až 4 (čtyřletá) – dřív K0–K4 jen pro kapra.
    public const AGE_CLASSES = ['plůdek', '0', '1', '2', '3', '4', 'tržní', 'generační', 'jiné'];

    private App $app;

    // Oznámení zarybnění odběratelům: odejde až po 15 minutách od posledního uložení (oprava nebo smazání překlepu ho
    // zastaví) a jen u nasazení s datem nejvýš 14 dní zpět (dopsání staré evidence rybáře neobtěžuje).
    private const NEWS_DELAY_MINUTES = 15;
    private const NEWS_MAX_AGE_DAYS = 14;

    public function __construct(App $app)
    {
        $this->app = $app;
    }

    private function revirName(?string $id): string
    {
        if (!$id) return 'Všechny revíry';
        return Config::getRevir($this->app->config, $id)['name'] ?? $id;
    }

    private function audit(?array $actor, string $action, string $targetType, $targetId, $detail = null): void
    {
        Db::exec('INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
            Time::nowIso(), $actor['id'] ?? null, $action, $targetType, Js::str($targetId), $detail === null ? null : wp_json_encode($detail));
    }

    private function validRevir($value, bool $required = false): ?string
    {
        if ($value === null || $value === '') {
            if ($required) throw new ApiError(400, 'unknown_revir', 'Vyberte revír.');
            return null;
        }
        if (!Config::getRevir($this->app->config, Js::str($value))) throw new ApiError(400, 'unknown_revir', 'Revír neexistuje.');
        return Js::str($value);
    }

    private static function validRange($from, $to): array
    {
        $from = Js::s($from);
        $to = Js::s($to);
        if (!Time::isIsoDate($from) || !Time::isIsoDate($to)) throw new ApiError(400, 'invalid_date', 'Zadejte období od–do.');
        if ($to < $from) throw new ApiError(400, 'invalid_date', 'Konec období musí být po začátku.');
        return ['from' => $from, 'to' => $to];
    }

    // Kanonický název druhu podle pravidel revíru.
    private function speciesOf(string $revirId, $value): array
    {
        $config = $this->app->config;
        $revir = Config::getRevir($config, $revirId) ?? $config['reviry'][0];
        $key = Js::lower(trim(Js::s($value)));
        foreach ($revir['fishRules']['species'] ?? [] as $s) {
            $match = $s['id'] === $key || Js::lower($s['name']) === $key;
            foreach ($s['aliases'] ?? [] as $alias) if (Js::lower($alias) === $key) $match = true;
            if ($match) return ['id' => $s['id'], 'name' => $s['name']];
        }
        if ($key === '' || Js::len($key) > 60) throw new ApiError(400, 'invalid_species', 'Vyplňte druh ryby.');
        return ['id' => null, 'name' => trim(Js::str($value))];
    }

    // Průměrná ryba zarybnění: délka zadaná ručně (nepovinná), hmotnost = kg / kusy (jen když jsou obě).
    private static function fishSize(array $s): array
    {
        $kg = (float) ($s['kg'] ?? 0);
        $pieces = (int) ($s['pieces'] ?? 0);
        return ['avgLengthCm' => $s['avg_length_cm'] ?? null, 'avgWeightKg' => $kg > 0 && $pieces > 0 ? round($kg / $pieces, 3) : null];
    }

    private static function optionalNumber($value, string $label, bool $int = false): ?float
    {
        if ($value === null || $value === '') return null;
        $n = Js::number($value);
        if (!is_finite($n) || $n < 0 || ($int && floor($n) != $n)) throw new ApiError(400, 'invalid_number', "{$label} musí být " . ($int ? 'celé ' : '') . 'číslo ≥ 0.');
        return $n;
    }

    // ---------- zarybnění ----------
    private function stockingShape(array $s): array
    {
        return [
            'id' => $s['id'], 'revirId' => $s['revir_id'], 'revir' => $this->revirName($s['revir_id']), 'subdistrict' => $s['subdistrict'], 'date' => $s['date'], 'planned' => (bool) $s['planned'],
            'speciesId' => $s['species_id'], 'species' => $s['species_name'], 'ageClass' => $s['age_class'], 'kg' => $s['kg'], 'pieces' => $s['pieces'], ...self::fishSize($s), 'costHalere' => $s['cost_halere'],
            'supplier' => $s['supplier'] ?? '', 'note' => $s['note'] ?? '', 'createdAt' => $s['created_at'], 'updatedAt' => $s['updated_at'],
        ];
    }

    public function listStocking(string $year, string $revirId, string $planned): array
    {
        $where = ['deleted_at IS NULL'];
        $params = [];
        if ($year !== '') { $where[] = 'SUBSTRING(date, 1, 4) = ?'; $params[] = $year; }
        if ($revirId !== '') { $where[] = 'revir_id = ?'; $params[] = $revirId; }
        if ($planned === '1' || $planned === '0') { $where[] = 'planned = ?'; $params[] = (int) $planned; }
        return ['stocking' => array_map([$this, 'stockingShape'], Db::all('SELECT * FROM {p}stocking_events WHERE ' . implode(' AND ', $where) . ' ORDER BY date DESC, id DESC LIMIT 1000', ...$params)), 'ageClasses' => self::AGE_CLASSES,
            'newsletter' => ['subscribers' => count($this->subscribers())]];
    }

    private function stockingInput(array $body): array
    {
        $revirId = $this->validRevir($body['revirId'] ?? null, true);
        if (!Time::isIsoDate(Js::s($body['date'] ?? null))) throw new ApiError(400, 'invalid_date', 'Zadejte datum (u plánu předpokládané).');
        $species = $this->speciesOf($revirId, $body['species'] ?? null);
        $ageClass = trim(Js::s($body['ageClass'] ?? null));
        if (preg_match('/^k[0-4]$/i', $ageClass)) $ageClass = substr($ageClass, 1); // starý zápis „K2“ (kapr) → „2“
        if (Js::len($ageClass) > 30) throw new ApiError(400, 'invalid_age_class', 'Věková kategorie je příliš dlouhá.');
        $kg = self::optionalNumber($body['kg'] ?? null, 'Hmotnost');
        $pieces = self::optionalNumber($body['pieces'] ?? null, 'Počet kusů', true);
        if ($kg === null && $pieces === null) throw new ApiError(400, 'invalid_amount', 'Zadejte hmotnost nebo počet kusů.');
        $costCzk = self::optionalNumber($body['costCzk'] ?? null, 'Cena');
        $avgLengthCm = self::optionalNumber($body['avgLengthCm'] ?? null, 'Průměrná délka ryby');
        if ($avgLengthCm !== null && ($avgLengthCm == 0 || $avgLengthCm > 300)) throw new ApiError(400, 'invalid_number', 'Průměrná délka ryby musí být 1–300 cm.');
        $sub = $body['subdistrict'] ?? null;
        $subdistrict = $sub === null || $sub === '' ? null : Js::str($sub);
        $revir = Config::getRevir($this->app->config, $revirId);
        if ($subdistrict !== null && isset($revir['subdistrictList']) && is_array($revir['subdistrictList'])) {
            $found = false;
            foreach ($revir['subdistrictList'] as $s) if (Js::str($s['number'] ?? '') === $subdistrict) $found = true;
            if (!$found) throw new ApiError(400, 'invalid_subdistrict', 'Podrevír neexistuje.');
        }
        return [
            'revirId' => $revirId, 'date' => Js::str($body['date']), 'species' => $species, 'ageClass' => $ageClass !== '' ? $ageClass : null, 'kg' => $kg, 'pieces' => $pieces === null ? null : (int) $pieces,
            'avgLengthCm' => $avgLengthCm === null ? null : Js::round1($avgLengthCm), 'costHalere' => $costCzk === null ? null : (int) Js::round($costCzk * 100), 'supplier' => Js::slice(trim(Js::s($body['supplier'] ?? null)), 0, 120), 'note' => Js::slice(trim(Js::s($body['note'] ?? null)), 0, 500),
            'subdistrict' => $subdistrict, 'planned' => ($body['planned'] ?? null) === true ? 1 : 0,
        ];
    }

    public function saveStocking(array $actor, ?string $id, array $body): array
    {
        $v = $this->stockingInput($body);
        return Db::transaction(function () use ($actor, $id, $v) {
            $now = Time::nowIso();
            if ($id) {
                if (!Db::row('SELECT 1 AS x FROM {p}stocking_events WHERE id = ? AND deleted_at IS NULL', (int) $id)) throw new ApiError(404, 'not_found', 'Záznam neexistuje.');
                Db::exec('UPDATE {p}stocking_events SET revir_id = ?, subdistrict = ?, date = ?, planned = ?, species_id = ?, species_name = ?, age_class = ?, kg = ?, pieces = ?, avg_length_cm = ?, cost_halere = ?, supplier = ?, note = ?, updated_at = ? WHERE id = ?',
                    $v['revirId'], $v['subdistrict'], $v['date'], $v['planned'], $v['species']['id'], $v['species']['name'], $v['ageClass'], $v['kg'], $v['pieces'], $v['avgLengthCm'], $v['costHalere'], $v['supplier'], $v['note'], $now, (int) $id);
                $rowId = (int) $id;
            } else {
                $rowId = Db::insert('INSERT INTO {p}stocking_events (revir_id, subdistrict, date, planned, species_id, species_name, age_class, kg, pieces, avg_length_cm, cost_halere, supplier, note, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    $v['revirId'], $v['subdistrict'], $v['date'], $v['planned'], $v['species']['id'], $v['species']['name'], $v['ageClass'], $v['kg'], $v['pieces'], $v['avgLengthCm'], $v['costHalere'], $v['supplier'], $v['note'], $actor['id'], $now, $now);
            }
            // Zapnuté informování rybářů: skutečné nasazení (ne plán) čeká na oznámení, dokud se jednou neodešle.
            $notify = !$v['planned'] && ($this->app->config['stockingPolicy']['notifyAnglers'] ?? false) === true && $v['date'] >= Time::addDays(Time::pragueToday(), -self::NEWS_MAX_AGE_DAYS);
            Db::exec('UPDATE {p}stocking_events SET notify_pending = ? WHERE id = ? AND notified_at IS NULL', $notify ? 1 : 0, $rowId);
            $this->audit($actor, $id ? 'stocking_updated' : 'stocking_created', 'stocking', $rowId, ['planned' => (bool) $v['planned'], 'species' => $v['species']['name']]);
            return ['stocking' => $this->stockingShape(Db::row('SELECT * FROM {p}stocking_events WHERE id = ?', $rowId))];
        });
    }

    // Odběratelé novinek: účty s ověřeným e-mailem a zapnutým odběrem.
    private function subscribers(): array
    {
        return Db::all('SELECT email, newsletter_token FROM {p}users WHERE newsletter_at IS NOT NULL AND email_verified_at IS NOT NULL AND newsletter_token IS NOT NULL ORDER BY id');
    }

    // Plánovaná úloha: čekající nasazení jedním souhrnným e-mailem každému odběrateli.
    public function notifyStocking(): array
    {
        $due = Db::all('SELECT * FROM {p}stocking_events WHERE notify_pending = 1 AND notified_at IS NULL AND deleted_at IS NULL AND planned = 0 ORDER BY date, id');
        if (!$due) return ['sent' => 0];
        $now = Time::nowIso();
        // Informování mezitím vypnuto: čekající záznamy se zahodí (po zapnutí se staré neodešlou).
        if (($this->app->config['stockingPolicy']['notifyAnglers'] ?? false) !== true) {
            Db::exec('UPDATE {p}stocking_events SET notify_pending = 0 WHERE notify_pending = 1');
            return ['sent' => 0, 'cancelled' => count($due)];
        }
        $cutoff = Time::iso(Time::now()->modify('-' . self::NEWS_DELAY_MINUTES . ' minutes'));
        foreach ($due as $s) if ($s['updated_at'] > $cutoff) return ['sent' => 0, 'waiting' => count($due)]; // poslední úprava je čerstvá – počkat na všechny
        $items = array_map(fn($s) => [
            'date' => $s['date'], 'revir' => $this->revirName($s['revir_id']), 'species' => $s['species_name'], 'ageClass' => $s['age_class'], 'kg' => $s['kg'], 'pieces' => $s['pieces'],
            'subdistrict' => $s['subdistrict'] ? Config::subdistrictName(Config::getRevir($this->app->config, $s['revir_id']), $s['subdistrict']) : null,
        ], $due);
        return Db::transaction(function () use ($due, $items, $now) {
            $list = $this->subscribers();
            foreach ($list as $s) {
                $mail = Emails::stockingNews($this->app->config, ['items' => $items, 'appUrl' => $this->app->appUrl, 'unsubscribe' => $this->app->appUrl . '/account.html#newsletter-off=' . $s['newsletter_token']]);
                $this->app->queueEmail(null, 'stocking_news', $s['email'], $mail);
            }
            foreach ($due as $s) Db::exec('UPDATE {p}stocking_events SET notify_pending = 0, notified_at = ? WHERE id = ?', $now, $s['id']);
            $this->audit(null, 'stocking_news_sent', 'stocking', implode(',', array_column($due, 'id')), ['records' => count($due), 'recipients' => count($list)]);
            return ['sent' => count($list), 'records' => count($due)];
        });
    }

    public function deleteStocking(array $actor, string $id): array
    {
        if (!Db::exec('UPDATE {p}stocking_events SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', Time::nowIso(), (int) $id)) throw new ApiError(404, 'not_found', 'Záznam neexistuje.');
        $this->audit($actor, 'stocking_deleted', 'stocking', $id);
        return ['deleted' => true];
    }

    // Rozpočet zarybnění na rok (revíry + součet za MO).
    public function getBudget($year): array
    {
        $year = Js::s($year);
        if (!preg_match('/^\d{4}$/', $year)) throw new ApiError(400, 'invalid_year', 'Zadejte rok.');
        $rows = Db::all('SELECT * FROM {p}stocking_budgets WHERE year = ?', $year);
        $spent = fn($revirId, $planned) => (int) Db::val('SELECT COALESCE(SUM(cost_halere), 0) AS s FROM {p}stocking_events WHERE deleted_at IS NULL AND planned = ? AND SUBSTRING(date, 1, 4) = ? AND (? IS NULL OR revir_id = ?)', $planned, $year, $revirId, $revirId);
        $budgets = [];
        foreach ($this->app->config['reviry'] as $r) {
            $row = null;
            foreach ($rows as $b) if ($b['revir_id'] === $r['id']) $row = $b;
            $budgets[] = ['revirId' => $r['id'], 'revir' => $r['name'], 'amountHalere' => $row ? $row['amount_halere'] : null, 'note' => $row['note'] ?? '', 'spentHalere' => $spent($r['id'], 0), 'plannedHalere' => $spent($r['id'], 1), 'total' => false];
        }
        $amounts = array_filter($budgets, fn($b) => $b['amountHalere'] !== null);
        $budgets[] = [
            'revirId' => null, 'revir' => 'Všechny revíry', 'amountHalere' => $amounts ? array_sum(array_column($amounts, 'amountHalere')) : null, 'note' => '',
            'spentHalere' => array_sum(array_column($budgets, 'spentHalere')), 'plannedHalere' => array_sum(array_column($budgets, 'plannedHalere')), 'total' => true,
        ];
        return ['year' => $year, 'budgets' => $budgets];
    }

    public function setBudget(array $actor, array $body): array
    {
        $year = Js::s($body['year'] ?? null);
        if (!preg_match('/^\d{4}$/', $year)) throw new ApiError(400, 'invalid_year', 'Zadejte rok.');
        $revirId = $this->validRevir($body['revirId'] ?? null, true);
        $amount = self::optionalNumber($body['amountCzk'] ?? null, 'Rozpočet');
        $note = Js::slice(trim(Js::s($body['note'] ?? null)), 0, 300);
        Db::transaction(function () use ($actor, $year, $revirId, $amount, $note) {
            Db::exec("DELETE FROM {p}stocking_budgets WHERE year = ? AND COALESCE(revir_id, '') = ?", $year, $revirId ?? '');
            if ($amount !== null) Db::exec('INSERT INTO {p}stocking_budgets (year, revir_id, amount_halere, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)', $year, $revirId, (int) Js::round($amount * 100), $note !== '' ? $note : null, $actor['id'], Time::nowIso());
            $this->audit($actor, 'stocking_budget_set', 'budget', $year . ':' . ($revirId ?: 'mo'), ['amount' => $amount]);
        });
        return $this->getBudget($year);
    }

    // ---------- přehledy ----------
    // Místenky na podrevír (revíry s podrevíry v prodeji): počet, tržby, úlovky.
    private function bySubdistrict(array $issued): array
    {
        $rows = [];
        foreach ($issued as $t) {
            if (empty($t['subdistrict'])) continue;
            $key = $t['revir_id'] . '|' . $t['subdistrict'];
            if (!isset($rows[$key])) $rows[$key] = ['revirId' => $t['revir_id'], 'revir' => $this->revirName($t['revir_id']), 'number' => Js::str($t['subdistrict']), 'label' => Config::subdistrictName(Config::getRevir($this->app->config, $t['revir_id']), $t['subdistrict']), 'tickets' => 0, 'revenueHalere' => 0, 'catches' => 0];
            $rows[$key]['tickets']++;
            if ($t['paid_at']) $rows[$key]['revenueHalere'] += (int) $t['amount_due_halere'];
            $rows[$key]['catches'] += (int) Db::val('SELECT COUNT(*) FROM {p}catches WHERE ticket_id = ?', $t['id']);
        }
        return array_values($rows);
    }

    // Sezona přehledu: období od otevření do uzavření (neuzavřená do dneška), revír podle sezony.
    private function seasonShape(array $s): array
    {
        return ['id' => $s['id'], 'name' => $s['name'], 'revirId' => $s['revir_id'], 'revir' => $this->revirName($s['revir_id']), 'opensOn' => $s['opens_on'], 'closesOn' => $s['closes_on']];
    }

    private function seasonRange($seasonId): array
    {
        $season = Db::row('SELECT * FROM {p}seasons WHERE id = ? AND deleted_at IS NULL', (int) $seasonId);
        if (!$season) throw new ApiError(404, 'not_found', 'Sezona neexistuje.');
        $today = Time::pragueToday();
        $end = $season['closes_on'] ?: ($today > $season['opens_on'] ? $today : $season['opens_on']);
        return ['season' => $season, 'from' => $season['opens_on'], 'to' => $end < $season['opens_on'] ? $season['opens_on'] : $end, 'revirId' => $season['revir_id']];
    }

    // Úlovky po druzích (počet, hmotnost, délky).
    private static function speciesRows(array $list): array
    {
        $bySpecies = [];
        foreach ($list as $c) {
            $s = $bySpecies[$c['species']] ?? ['species' => $c['species'], 'count' => 0, 'weightKg' => 0.0, 'weighed' => 0, 'estimated' => 0, 'lengthSum' => 0.0, 'maxLength' => 0];
            $s['count']++;
            $s['lengthSum'] += $c['length_cm'];
            $s['maxLength'] = max($s['maxLength'], $c['length_cm']);
            if ($c['weight_kg']) { $s['weightKg'] += $c['weight_kg']; $s['weighed']++; if ($c['weight_estimated']) $s['estimated']++; }
            $bySpecies[$c['species']] = $s;
        }
        $rows = [];
        foreach ($bySpecies as $s) {
            $avg = Js::round1($s['lengthSum'] / $s['count']);
            unset($s['lengthSum']);
            $s['weightKg'] = Js::round2($s['weightKg']);
            $s['avgLength'] = $avg;
            $rows[] = $s;
        }
        usort($rows, fn($a, $b) => $b['count'] <=> $a['count']);
        return $rows;
    }

    private static function stockedMap(array $list): array
    {
        $stocked = [];
        foreach ($list as $s) {
            $row = $stocked[$s['species_name']] ?? ['species' => $s['species_name'], 'pieces' => 0, 'kg' => 0.0, 'costHalere' => 0];
            $row['pieces'] += $s['pieces'] ?? 0;
            $row['kg'] += $s['kg'] ?? 0;
            $row['costHalere'] += $s['cost_halere'] ?? 0;
            $stocked[$s['species_name']] = $row;
        }
        return $stocked;
    }

    // Uloveno vs. nasazeno: podklad pro plán zarybnění.
    private static function balanceRows(array $rows, array $stocked): array
    {
        $byName = [];
        foreach ($rows as $c) $byName[$c['species']] = $c;
        $names = array_unique(array_merge(array_map('strval', array_keys($byName)), array_map('strval', array_keys($stocked))));
        $balance = [];
        foreach ($names as $species) {
            $caught = $byName[$species] ?? null;
            $st = $stocked[$species] ?? null;
            $balance[] = ['species' => $species, 'caughtCount' => $caught['count'] ?? 0, 'caughtKg' => $caught['weightKg'] ?? 0, 'stockedPieces' => $st['pieces'] ?? 0, 'stockedKg' => Js::round2($st['kg'] ?? 0), 'balanceKg' => Js::round2(($st['kg'] ?? 0) - ($caught['weightKg'] ?? 0))];
        }
        usort($balance, fn($a, $b) => ($b['caughtKg'] <=> $a['caughtKg']) ?: ($b['stockedKg'] <=> $a['stockedKg']));
        return $balance;
    }

    // Statistika za sezonu ($seasonId), nebo za období (klidně přes více sezon), volitelně jen revír.
    // Vždy uvádí, ze kterých sezon přehled je.
    public function stats($from, $to, $revirId, $seasonId = null): array
    {
        $season = null;
        if (Js::truthy($seasonId)) {
            $bound = $this->seasonRange($seasonId);
            ['season' => $season, 'from' => $from, 'to' => $to, 'revirId' => $revirId] = $bound;
        }
        $range = self::validRange($from, $to);
        $revir = $this->validRevir($revirId);
        $seasons = array_map([$this, 'seasonShape'], Db::all('SELECT * FROM {p}seasons WHERE deleted_at IS NULL AND opens_on <= ? AND (closes_on IS NULL OR closes_on >= ?) AND (? IS NULL OR revir_id IS NULL OR revir_id = ?) ORDER BY opens_on, id', $range['to'], $range['from'], $revir, $revir));
        $scope = '(? IS NULL OR revir_id = ?)';
        $tickets = Db::all("SELECT * FROM {p}tickets WHERE fishing_date BETWEEN ? AND ? AND {$scope}", $range['from'], $range['to'], $revir, $revir);
        $issued = array_values(array_filter($tickets, fn($t) => $t['status'] === 'issued'));
        $today = Time::pragueToday();
        $count = fn(callable $fn, array $list) => count(array_filter($list, $fn));
        // Poslední den, kdy jde místenku ještě odevzdat (den lovu + lhůta revíru); po něm ji úloha uzavře jako neodevzdanou.
        $lastReturnDay = fn(array $t) => Time::addDays($t['fishing_date'], (int) (Config::getRevir($this->app->config, $t['revir_id'])['lateReturnDays'] ?? 7));
        $open = array_values(array_filter($issued, fn($t) => !$t['returned_at'] && !$t['closed_at'] && $t['fishing_date'] < $today && $lastReturnDay($t) >= $today));
        $openIds = array_column($open, 'id');
        $deadlines = array_map($lastReturnDay, $open);
        sort($deadlines);
        $summary = [
            'sold' => count($issued),
            'returned' => $count(fn($t) => (bool) $t['returned_at'], $issued),
            'returnedLate' => $count(fn($t) => $t['returned_at'] && $t['return_late'], $issued),
            'noCatch' => $count(fn($t) => $t['returned_at'] && $t['no_catch'], $issued),
            // Čeká na odevzdání (lhůta běží) vs. uzavřené po lhůtě jako neodevzdané.
            'awaitingReturn' => count($open),
            'returnDeadline' => $deadlines ? end($deadlines) : null,
            'unreturned' => $count(fn($t) => !$t['returned_at'] && $t['fishing_date'] < $today && !in_array($t['id'], $openIds, true), $issued),
            'upcoming' => $count(fn($t) => !$t['returned_at'] && $t['fishing_date'] >= $today, $issued),
            'seized' => $count(fn($t) => (bool) $t['seized_at'], $issued),
            'cancelled' => $count(fn($t) => $t['status'] === 'cancelled' && $t['paid_at'], $tickets),
            'vouchers' => $count(fn($t) => (bool) $t['voucher_code'], $issued),
            'revenueHalere' => array_sum(array_map(fn($t) => $t['paid_at'] ? $t['amount_due_halere'] : 0, $issued)),
            'anglers' => count(array_unique(array_column($issued, 'member_id'))),
        ];
        // Rybářský tlak vůči obvyklému: průměr denních tlaků období (Pressure.php); pressureDays = dny s hodnotou.
        $summary = array_merge($summary, Pressure::average(Pressure::daily($this->app->config, $revir, $range['from'], $range['to'])));
        $catches = $issued ? Db::all("SELECT c.*, t.fishing_date, t.revir_id, t.subdistrict FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND t.fishing_date BETWEEN ? AND ? AND (? IS NULL OR t.revir_id = ?)", $range['from'], $range['to'], $revir, $revir) : [];
        $catchRows = self::speciesRows($catches);
        $stocking = Db::all("SELECT * FROM {p}stocking_events WHERE deleted_at IS NULL AND planned = 0 AND date BETWEEN ? AND ? AND {$scope}", $range['from'], $range['to'], $revir, $revir);
        $stocked = self::stockedMap($stocking);
        $balance = self::balanceRows($catchRows, $stocked);
        // Úlovky a bilance po podrevírech (jen když nějaké úlovky nebo zarybnění podrevír mají); null = celý revír.
        $groups = [];
        $hasSub = false;
        foreach (array_merge($catches, $stocking) as $item) if (!empty($item['subdistrict'])) $hasSub = true;
        if ($hasSub) {
            $keys = [];
            foreach (array_merge($catches, $stocking) as $item) {
                $sub = !empty($item['subdistrict']) ? Js::str($item['subdistrict']) : null;
                $keys[$item['revir_id'] . '|' . ($sub ?? '')] = ['revirId' => $item['revir_id'], 'subdistrict' => $sub];
            }
            $revirIds = array_column($this->app->config['reviry'], 'id');
            $order = fn($k) => (int) array_search($k['revirId'], $revirIds, true) * 1000 + ($k['subdistrict'] === null ? 999 : (int) $k['subdistrict']);
            $keys = array_values($keys);
            usort($keys, fn($a, $b) => $order($a) <=> $order($b));
            foreach ($keys as $k) {
                $same = fn($item) => $item['revir_id'] === $k['revirId'] && (!empty($item['subdistrict']) ? Js::str($item['subdistrict']) : null) === $k['subdistrict'];
                $rows = self::speciesRows(array_values(array_filter($catches, $same)));
                $sub = $k['subdistrict'] !== null ? Config::subdistrictName(Config::getRevir($this->app->config, $k['revirId']), $k['subdistrict']) : 'celý revír';
                $groups[] = ['revirId' => $k['revirId'], 'revir' => $this->revirName($k['revirId']), 'subdistrict' => $k['subdistrict'], 'label' => $revir ? $sub : $this->revirName($k['revirId']) . ' – ' . $sub,
                    'catches' => ['total' => array_sum(array_column($rows, 'count')), 'weightKg' => Js::round2(array_sum(array_column($rows, 'weightKg'))), 'bySpecies' => $rows],
                    'balance' => self::balanceRows($rows, self::stockedMap(array_values(array_filter($stocking, $same))))];
            }
        }
        $months = [];
        $month = function (string $date) use (&$months) {
            $key = substr($date, 0, 7);
            if (!isset($months[$key])) $months[$key] = ['month' => $key, 'tickets' => 0, 'catches' => 0, 'revenueHalere' => 0, 'stockingHalere' => 0];
            return $key;
        };
        foreach ($issued as $t) { $k = $month($t['fishing_date']); $months[$k]['tickets']++; if ($t['paid_at']) $months[$k]['revenueHalere'] += $t['amount_due_halere']; }
        foreach ($catches as $c) { $k = $month($c['fishing_date']); $months[$k]['catches']++; }
        foreach ($stocking as $s) { $k = $month($s['date']); $months[$k]['stockingHalere'] += $s['cost_halere'] ?? 0; }
        ksort($months);
        return array_merge($range, [
            'season' => $season ? $this->seasonShape($season) : null, 'seasons' => $seasons, 'groups' => $groups,
            'revirId' => $revir, 'revir' => $this->revirName($revir), 'generatedAt' => Time::nowIso(), 'summary' => $summary,
            'bySubdistrict' => $this->bySubdistrict($issued),
            'catches' => ['total' => count($catches), 'weightKg' => Js::round2(array_sum(array_column($catchRows, 'weightKg'))), 'bySpecies' => $catchRows],
            'stocking' => ['costHalere' => array_sum(array_column($stocked, 'costHalere')), 'bySpecies' => array_values(array_map(fn($s) => array_merge($s, ['kg' => Js::round2($s['kg'])]), $stocked))],
            'balance' => $balance,
            'byMonth' => array_values($months),
        ]);
    }

    // ---------- statistiky v čase ----------
    // Okenní funkce po dnech (src/node/lib/reports.js → timeline): hodnota dne se počítá za okno, které v ten den
    // končí – day, month (klouzavých 30 dní), total (od začátku, kumulativně). Sezonu vybírá období from/to.
    private const WINDOWS = ['day', 'month', 'total'];
    private const MAX_DAYS = 3700;
    private const SUM_KEYS = ['pressureSum', 'pressureDays', 'tickets', 'returned', 'withCatch', 'catches', 'weightKg', 'weighed', 'lengthSum'];

    private static function daysBetween(string $a, string $b): int
    {
        return (int) round((strtotime($b . 'T00:00:00Z') - strtotime($a . 'T00:00:00Z')) / 86400);
    }

    public function timeline($from, $to, $revirId, $species, $window): array
    {
        $config = $this->app->config;
        $revir = $this->validRevir($revirId);
        $kind = in_array(Js::s($window), self::WINDOWS, true) ? Js::s($window) : 'day';
        $speciesName = Js::slice(trim(Js::s($species)), 0, 60);
        $speciesName = $speciesName === '' ? null : $speciesName;
        $scope = '(? IS NULL OR revir_id = ?)';
        $today = Time::pragueToday();
        $edge = fn(string $fn) => Db::val("SELECT {$fn}(d) AS d FROM (SELECT {$fn}(fishing_date) AS d FROM {p}tickets WHERE status = 'issued' AND {$scope} UNION ALL SELECT {$fn}(date) AS d FROM {p}stocking_events WHERE deleted_at IS NULL AND planned = 0 AND {$scope}) x", $revir, $revir, $revir, $revir);
        // Rozsah historie (pro výběr dnů v portálu): od první místenky nebo zarybnění do dneška / posledního prodaného dne.
        $first = $edge('MIN');
        $last = $edge('MAX');
        $history = ['from' => $first ?: $today, 'to' => $last && $last > $today ? $last : $today];
        $from = Js::s($from);
        $to = Js::s($to);
        if ($from === '') $from = $history['from'];
        if ($to === '') $to = $history['to'];
        $range = self::validRange($from, $to);
        if (self::daysBetween($range['from'], $range['to']) + 1 > self::MAX_DAYS) throw new ApiError(400, 'invalid_date', 'Období může mít nejvýš 10 let.');
        // Začátek dat: okno prvního dne sahá před období.
        $start = $range['from'];
        if ($kind === 'month') $start = Time::addDays($range['from'], -29);
        if ($kind === 'total' && $first && $first < $start) $start = $first;
        // Denní řada od začátku dat do konce období; otevřené dny a rybářský tlak dne vůči obvyklému.
        $days = [];
        $index = [];
        foreach (Pressure::daily($config, $revir, $start, $range['to']) as $p) {
            $index[$p['date']] = count($days);
            $days[] = ['date' => $p['date'], 'open' => $p['open'], 'dayPressure' => $p['pressure'], 'expectedTickets' => $p['expectedTickets'],
                'pressureSum' => $p['pressure'] ?? 0.0, 'pressureDays' => $p['pressure'] === null ? 0 : 1, 'tickets' => 0, 'returned' => 0, 'withCatch' => 0, 'catches' => 0, 'weightKg' => 0.0, 'weighed' => 0, 'lengthSum' => 0.0, 'lengths' => [], 'stockingKg' => 0.0, 'stockingPieces' => 0, 'stockingEvents' => 0];
        }
        foreach (Db::all("SELECT fishing_date, returned_at FROM {p}tickets WHERE status = 'issued' AND fishing_date BETWEEN ? AND ? AND {$scope}", $start, $range['to'], $revir, $revir) as $t) {
            $k = $index[$t['fishing_date']];
            $days[$k]['tickets']++;
            if ($t['returned_at']) $days[$k]['returned']++;
        }
        $lucky = []; // odevzdané místenky s aspoň jedním úlovkem (zvoleného druhu)
        $catches = Db::all("SELECT c.ticket_id, c.length_cm, c.weight_kg, t.fishing_date, t.returned_at FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id
            WHERE t.status = 'issued' AND t.fishing_date BETWEEN ? AND ? AND (? IS NULL OR t.revir_id = ?) AND (? IS NULL OR c.species = ?)", $start, $range['to'], $revir, $revir, $speciesName, $speciesName);
        foreach ($catches as $c) {
            $k = $index[$c['fishing_date']];
            $days[$k]['catches']++;
            $days[$k]['lengthSum'] += (float) $c['length_cm'];
            $days[$k]['lengths'][] = (float) $c['length_cm'];
            if ($c['weight_kg']) { $days[$k]['weightKg'] += (float) $c['weight_kg']; $days[$k]['weighed']++; }
            if ($c['returned_at'] && !isset($lucky[$c['ticket_id']])) { $lucky[$c['ticket_id']] = true; $days[$k]['withCatch']++; }
        }
        $stocking = [];
        foreach (Db::all("SELECT * FROM {p}stocking_events WHERE deleted_at IS NULL AND planned = 0 AND date BETWEEN ? AND ? AND {$scope} AND (? IS NULL OR species_name = ?) ORDER BY date, id", $range['from'], $range['to'], $revir, $revir, $speciesName, $speciesName) as $s) {
            $k = $index[$s['date']];
            $days[$k]['stockingKg'] += (float) ($s['kg'] ?? 0);
            $days[$k]['stockingPieces'] += (int) ($s['pieces'] ?? 0);
            $days[$k]['stockingEvents']++;
            $stocking[] = ['date' => $s['date'], 'revirId' => $s['revir_id'], 'revir' => $this->revirName($s['revir_id']),
                'subdistrict' => $s['subdistrict'] ? Config::subdistrictName(Config::getRevir($config, $s['revir_id']), $s['subdistrict']) : null,
                'species' => $s['species_name'], 'ageClass' => $s['age_class'], 'kg' => $s['kg'], 'pieces' => $s['pieces'], ...self::fishSize($s)];
        }
        // Zbývající ryby ze zarybnění (stav ke konci dne, okno se nepoužije): pro každý revír a druh nasazené kusy minus
        // ulovené kusy stejného druhu na stejném revíru, nejméně 0 – úlovek nad nasazené množství (ryba odjinud) stav nesníží
        // a nepřenese se na další zarybnění. Počítá se od začátku historie; zarybnění bez počtu kusů se nepočítá.
        $fishEvents = [];
        $stockedKeys = [];
        foreach (Db::all("SELECT revir_id, species_name, date, pieces FROM {p}stocking_events WHERE deleted_at IS NULL AND planned = 0 AND pieces > 0 AND date <= ? AND {$scope} AND (? IS NULL OR species_name = ?)", $range['to'], $revir, $revir, $speciesName, $speciesName) as $x) {
            $key = $x['revir_id'] . '|' . $x['species_name'];
            $stockedKeys[$key] = true;
            $fishEvents[] = ['date' => $x['date'], 'key' => $key, 'pieces' => (int) $x['pieces']];
        }
        foreach (Db::all("SELECT t.revir_id, c.species, t.fishing_date FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND t.fishing_date <= ? AND (? IS NULL OR t.revir_id = ?) AND (? IS NULL OR c.species = ?)", $range['to'], $revir, $revir, $speciesName, $speciesName) as $c) {
            $key = $c['revir_id'] . '|' . $c['species'];
            if (isset($stockedKeys[$key])) $fishEvents[] = ['date' => $c['fishing_date'], 'key' => $key, 'pieces' => -1];
        }
        usort($fishEvents, fn($a, $b) => strcmp($a['date'], $b['date']) ?: $b['pieces'] <=> $a['pieces']); // v den zarybnění napřed nasazení
        $fish = ['stock' => [], 'next' => 0, 'remaining' => 0, 'stocked' => 0, 'caught' => 0];
        $fishUntil = function (string $date) use (&$fish, $fishEvents): array {
            while ($fish['next'] < count($fishEvents) && $fishEvents[$fish['next']]['date'] <= $date) {
                $ev = $fishEvents[$fish['next']++];
                $left = $fish['stock'][$ev['key']] ?? 0;
                if ($ev['pieces'] > 0) { $fish['stock'][$ev['key']] = $left + $ev['pieces']; $fish['remaining'] += $ev['pieces']; $fish['stocked'] += $ev['pieces']; }
                elseif ($left > 0) { $fish['stock'][$ev['key']] = $left - 1; $fish['remaining']--; $fish['caught']++; }
            }
            return ['remaining' => $fish['remaining'], 'remainingStocked' => $fish['stocked'], 'remainingCaught' => $fish['caught']];
        };
        // Prefixové součty: okno [s, i] = P[i + 1] − P[s].
        $prefix = [];
        foreach (self::SUM_KEYS as $key) { $prefix[$key] = [0]; foreach ($days as $n => $d) $prefix[$key][] = $prefix[$key][$n] + $d[$key]; }
        $windowValues = function (int $s, int $i) use ($prefix): array {
            $sum = [];
            foreach (self::SUM_KEYS as $key) $sum[$key] = $prefix[$key][$i + 1] - $prefix[$key][$s];
            $lengthSum = $sum['lengthSum'];
            $pressureSum = $sum['pressureSum'];
            unset($sum['lengthSum'], $sum['pressureSum']);
            return array_merge($sum, ['weightKg' => Js::round2($sum['weightKg']),
                'pressure' => $sum['pressureDays'] ? Js::round2($pressureSum / $sum['pressureDays']) : null,
                'successRate' => $sum['returned'] ? Js::round1($sum['withCatch'] / $sum['returned'] * 100) : null,
                'avgLength' => $sum['catches'] ? Js::round1($lengthSum / $sum['catches']) : null]);
        };
        // Rozložení délek v okně: histogram přes seřazené různé délky (okno se posouvá jen dopředu – den přidat, den
        // odebrat), z něj minimum, kvartily (lineární interpolace jako v Excelu PERCENTIL.INC), medián a maximum.
        $distinct = [];
        foreach ($days as $d) foreach ($d['lengths'] as $v) $distinct[(string) $v] = $v;
        $distinct = array_values($distinct);
        sort($distinct, SORT_NUMERIC);
        $slot = [];
        foreach ($distinct as $k => $v) $slot[(string) $v] = $k;
        $histogram = fn() => ['counts' => array_fill(0, count($distinct), 0), 'n' => 0, 'from' => 0, 'to' => -1];
        $addDay = function (array &$h, int $k, int $sign) use ($days, $slot) {
            foreach ($days[$k]['lengths'] as $v) $h['counts'][$slot[(string) $v]] += $sign;
            $h['n'] += $sign * count($days[$k]['lengths']);
        };
        $moveTo = function (array &$h, int $s, int $i) use ($addDay) {
            if ($h['to'] < $h['from']) { $h['from'] = $s; $h['to'] = $s - 1; }
            while ($h['to'] < $i) { $h['to']++; $addDay($h, $h['to'], 1); }
            while ($h['from'] < $s) { $addDay($h, $h['from'], -1); $h['from']++; }
        };
        $lengthStats = function (array $h) use ($distinct): array {
            $n = $h['n'];
            if (!$n) return ['minLength' => null, 'q1Length' => null, 'medianLength' => null, 'q3Length' => null, 'maxLength' => null];
            $ranks = [0];
            foreach ([0.25, 0.5, 0.75] as $q) { $ranks[] = (int) floor(($n - 1) * $q); $ranks[] = (int) ceil(($n - 1) * $q); }
            $ranks[] = $n - 1;
            $values = [];
            $seen = 0;
            for ($k = 0; $k < count($distinct) && count($values) < count($ranks); $k++) {
                if (!$h['counts'][$k]) continue;
                $seen += $h['counts'][$k];
                while (count($values) < count($ranks) && $ranks[count($values)] < $seen) $values[] = $distinct[$k];
            }
            $quantile = function (int $j, float $q) use ($n, $values) { $pos = ($n - 1) * $q; return Js::round1($values[$j] + ($pos - floor($pos)) * ($values[$j + 1] - $values[$j])); };
            return ['minLength' => $values[0], 'q1Length' => $quantile(1, 0.25), 'medianLength' => $quantile(3, 0.5), 'q3Length' => $quantile(5, 0.75), 'maxLength' => $values[7]];
        };
        $weatherOf = $this->app->weather->byDate($revir, $range['from'], $range['to']); // počasí dne (includes/Weather.php)
        $points = [];
        $sliding = $histogram();
        for ($i = $index[$range['from']]; $i < count($days); $i++) {
            $d = $days[$i];
            $s = $i;
            if ($kind === 'month') $s = max(0, $i - 29);
            if ($kind === 'total') $s = 0;
            $raw = ['dayPressure' => $d['dayPressure'], 'expectedTickets' => $d['expectedTickets'], 'stockingKg' => Js::round2($d['stockingKg']), 'stockingPieces' => $d['stockingPieces'], 'stockingEvents' => $d['stockingEvents'], 'open' => $d['open']];
            $moveTo($sliding, $s, $i);
            $points[] = array_merge(['date' => $d['date'], 'windowFrom' => $days[$s]['date']], $windowValues($s, $i), $lengthStats($sliding), $raw, $fishUntil($d['date']), ['weather' => $weatherOf[$d['date']] ?? null]);
        }
        // Souhrn za období (bez okna).
        $s0 = $index[$range['from']];
        $span = array_slice($days, $s0);
        $spanHistogram = $histogram();
        $moveTo($spanHistogram, $s0, count($days) - 1);
        $spanLengths = $lengthStats($spanHistogram);
        // Jednotlivé úlovky zobrazených dnů (rozptyl délek v grafu): [den, délka].
        $catchLengths = [];
        foreach ($span as $d) { $lengths = $d['lengths']; sort($lengths, SORT_NUMERIC); foreach ($lengths as $v) $catchLengths[] = [$d['date'], $v]; }
        $totals = array_merge(['from' => $range['from'], 'to' => $range['to'], 'days' => count($span), 'openDays' => count(array_filter($span, fn($d) => $d['open']))], $windowValues($s0, count($days) - 1), $spanLengths, [
            'stockingKg' => Js::round2(array_sum(array_column($span, 'stockingKg'))), 'stockingPieces' => array_sum(array_column($span, 'stockingPieces')), 'stockingEvents' => count($stocking)], $fishUntil($range['to']));
        $bySpecies = [];
        foreach ($fish['stock'] as $key => $left) {
            [$id, $name] = explode('|', (string) $key, 2);
            $bySpecies[] = ['revirId' => $id, 'revir' => $this->revirName($id), 'species' => $name, 'remaining' => $left];
        }
        usort($bySpecies, fn($a, $b) => ($b['remaining'] <=> $a['remaining']) ?: strcmp($a['species'], $b['species']));
        $totals['remainingBySpecies'] = $bySpecies;
        $totals['stockingWithoutPieces'] = (int) Db::val("SELECT COUNT(*) AS n FROM {p}stocking_events WHERE deleted_at IS NULL AND planned = 0 AND (pieces IS NULL OR pieces <= 0) AND date <= ? AND {$scope} AND (? IS NULL OR species_name = ?)", $range['to'], $revir, $revir, $speciesName, $speciesName);
        // Druhy pro výběr: z úlovků a zarybnění revíru (celá historie).
        $speciesList = array_merge(
            array_column(Db::all("SELECT DISTINCT c.species AS species_name FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND (? IS NULL OR t.revir_id = ?)", $revir, $revir), 'species_name'),
            array_column(Db::all("SELECT DISTINCT species_name FROM {p}stocking_events WHERE deleted_at IS NULL AND planned = 0 AND {$scope}", $revir, $revir), 'species_name')
        );
        $speciesList = array_values(array_unique($speciesList));
        sort($speciesList, SORT_STRING);
        // Nejúspěšnější rybáři zobrazených dnů – tři žebříčky (viz topAnglersOf).
        $topAnglers = $this->topAnglersOf($range, $revir, $speciesName);
        return array_merge($range, [
            'window' => $kind, 'history' => $history, 'revirId' => $revir, 'revir' => $this->revirName($revir), 'species' => $speciesName, 'generatedAt' => Time::nowIso(),
            'points' => $points, 'totals' => $totals, 'topAnglers' => $topAnglers, 'stocking' => $stocking, 'catchLengths' => $catchLengths, 'speciesList' => $speciesList,
        ]);
    }

    // ---------- Export statistických dat (CSV pro analýzy a predikční modely; Node: reports.exportCsv) ----------
    // Strojový formát: čárka, desetinná tečka, data ISO, UTF-8 bez BOM, 0/1 místo ano/ne, prázdná buňka = neznámo.
    // days = den × revír (hodnoty dne, bez okna; úlovky po druzích ve sloupcích catches_<druh>; počasí),
    // tickets = vystavené místenky bez osobních údajů, catches = jednotlivé úlovky. Bez from/to: celá historie.
    private const EXPORT_KINDS = ['days', 'tickets', 'catches'];
    private const WEATHER_COLUMNS = ['temp_max_c', 'temp_min_c', 'wind_kmh', 'gusts_kmh', 'wind_dir_deg', 'wind_dir', 'cloud_cover_pct', 'weather_code', 'sky', 'conditions', 'precipitation_mm', 'pressure_hpa', 'sunrise', 'sunset', 'daylight_min', 'weather_final'];

    private static function csvCell($v): string
    {
        if ($v === null) return '';
        $text = is_bool($v) ? ($v ? '1' : '0') : (string) $v;
        return preg_match('/[",\n\r]/', $text) ? '"' . str_replace('"', '""', $text) . '"' : $text;
    }

    private static function csvOf(array $header, array $rows): string
    {
        return implode("\r\n", array_map(fn($r) => implode(',', array_map([self::class, 'csvCell'], $r)), array_merge([$header], $rows))) . "\r\n";
    }

    private static function isoWeekday(string $date): int
    {
        return (int) gmdate('N', strtotime($date . 'T12:00:00Z'));
    }

    private static function speciesSlug(string $name): string
    {
        $slug = trim((string) preg_replace('/[^a-z0-9]+/', '_', strtolower(remove_accents($name))), '_');
        return $slug === '' ? 'x' : $slug;
    }

    private static function minutesOf($hhmm): ?int
    {
        return preg_match('/^(\d{2}):(\d{2})$/', (string) $hhmm, $m) ? (int) $m[1] * 60 + (int) $m[2] : null;
    }

    private static function weatherCells(?array $w): array
    {
        if (!$w) return array_fill(0, count(self::WEATHER_COLUMNS), null);
        $rise = self::minutesOf($w['sunrise']);
        $set = self::minutesOf($w['sunset']);
        return [$w['tempMax'], $w['tempMin'], $w['windKmh'], $w['gustsKmh'], $w['windDir'], $w['wind'], $w['cloudCover'], $w['weatherCode'], $w['sky'], $w['conditions'],
            $w['precipitationMm'], $w['pressureHpa'], $w['sunrise'], $w['sunset'], $rise !== null && $set !== null ? $set - $rise : null, $w['final']];
    }

    // Nejúspěšnější rybáři zobrazených dnů (revír, druh filtruje úlovky), tři žebříčky po 3 (src/node/lib/reports.js):
    //   mostCatches – nejvíc úlovků (při shodě hmotnost, nejdelší ryba), biggestFish – nejdelší ryba (při shodě její
    //   hmotnost, dřívější den), mostEfficient – úlovků na místenku, jen kdo má aspoň TOP_MIN_TICKETS místenek (při shodě
    //   víc úlovků). Jméno z poslední místenky rybáře v období, angler = pseudonym jako v exportu CSV. Anonymizované
    //   místenky (bez čísla legitimace) se nepočítají.
    private const TOP_MIN_TICKETS = 3;

    private function topAnglersOf(array $range, ?string $revir, ?string $speciesName): array
    {
        $angler = self::anglerOf();
        $tickets = [];
        foreach (Db::all("SELECT member_id, COUNT(*) AS n FROM {p}tickets WHERE status = 'issued' AND member_id <> '' AND fishing_date BETWEEN ? AND ? AND (? IS NULL OR revir_id = ?) GROUP BY member_id", $range['from'], $range['to'], $revir, $revir) as $r) {
            $tickets[(string) $r['member_id']] = (int) $r['n'];
        }
        $by = [];
        foreach (Db::all("SELECT t.member_id, c.ticket_id, c.species, c.length_cm, c.weight_kg, t.fishing_date FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id
            WHERE t.status = 'issued' AND t.member_id <> '' AND t.fishing_date BETWEEN ? AND ? AND (? IS NULL OR t.revir_id = ?) AND (? IS NULL OR c.species = ?) ORDER BY c.id", $range['from'], $range['to'], $revir, $revir, $speciesName, $speciesName) as $c) {
            $id = (string) $c['member_id'];
            $a = $by[$id] ?? ['memberId' => $id, 'catches' => 0, 'kg' => 0.0, 'lucky' => [], 'biggest' => null];
            $a['catches']++;
            $w = (float) ($c['weight_kg'] ?? 0);
            $a['kg'] += $w;
            $a['lucky'][$c['ticket_id']] = true;
            $b = $a['biggest'];
            $len = (float) $c['length_cm'];
            if (!$b || $len > $b['length'] || ($len == $b['length'] && ($w > (float) ($b['weightKg'] ?? 0) || ($w == (float) ($b['weightKg'] ?? 0) && $c['fishing_date'] < $b['date'])))) {
                $a['biggest'] = ['species' => $c['species'], 'length' => $len, 'weightKg' => $c['weight_kg'] === null ? null : $w, 'date' => $c['fishing_date']];
            }
            $by[$id] = $a;
        }
        $list = array_values(array_map(function ($a) use ($tickets) {
            $a['tickets'] = $tickets[$a['memberId']] ?? count($a['lucky']);
            $a['perTicket'] = $a['catches'] / $a['tickets'];
            return $a;
        }, $by));
        $byId = fn($a, $b) => strcmp($a['memberId'], $b['memberId']);
        $cmp = fn($x, $y) => $x <=> $y;
        $names = [];
        $shape = function ($a) use (&$names, $angler, $range, $revir) {
            if (!isset($names[$a['memberId']])) {
                $t = Db::row("SELECT first_name, last_name FROM {p}tickets WHERE status = 'issued' AND member_id = ? AND fishing_date BETWEEN ? AND ? AND (? IS NULL OR revir_id = ?) ORDER BY fishing_date DESC, id DESC LIMIT 1", $a['memberId'], $range['from'], $range['to'], $revir, $revir);
                $names[$a['memberId']] = trim($t['first_name'] . ' ' . $t['last_name']);
            }
            return ['name' => $names[$a['memberId']], 'angler' => $angler($a['memberId']), 'catches' => $a['catches'], 'weightKg' => Js::round2($a['kg']), 'withCatch' => count($a['lucky']),
                'tickets' => $a['tickets'], 'catchesPerTicket' => Js::round2($a['perTicket']), 'biggest' => $a['biggest']];
        };
        $most = $list;
        usort($most, fn($a, $b) => $cmp($b['catches'], $a['catches']) ?: $cmp($b['kg'], $a['kg']) ?: $cmp($b['biggest']['length'], $a['biggest']['length']) ?: $byId($a, $b));
        $big = $list;
        usort($big, fn($a, $b) => $cmp($b['biggest']['length'], $a['biggest']['length']) ?: $cmp((float) ($b['biggest']['weightKg'] ?? 0), (float) ($a['biggest']['weightKg'] ?? 0)) ?: strcmp($a['biggest']['date'], $b['biggest']['date']) ?: $byId($a, $b));
        $eff = array_values(array_filter($list, fn($a) => $a['tickets'] >= self::TOP_MIN_TICKETS));
        usort($eff, fn($a, $b) => $cmp($b['perTicket'], $a['perTicket']) ?: $cmp($b['catches'], $a['catches']) ?: $byId($a, $b));
        return ['mostCatches' => array_map($shape, array_slice($most, 0, 3)), 'biggestFish' => array_map($shape, array_slice($big, 0, 3)),
            'mostEfficient' => array_map($shape, array_slice($eff, 0, 3)), 'minTickets' => self::TOP_MIN_TICKETS];
    }

    // Pseudonym rybáře (sloupec angler): prvních 10 znaků HMAC-SHA256 čísla legitimace s tajnou solí z meta
    // (vznikne při prvním exportu, je v záloze). Stejný rybář = stejný kód napříč exporty; bez soli z kódu číslo
    // legitimace zjistit nejde. Anonymizovaná místenka (po lhůtě uchování) pseudonym nemá.
    private static function anglerOf(): callable
    {
        Db::exec("INSERT IGNORE INTO {p}meta (name, value) VALUES ('stats_pseudonym_salt', ?)", bin2hex(random_bytes(32)));
        $salt = (string) Db::metaGet('stats_pseudonym_salt');
        return fn($memberId) => (string) $memberId !== '' ? substr(hash_hmac('sha256', (string) $memberId, $salt), 0, 10) : null;
    }

    public function exportCsv($kind, $from, $to, $revirId): array
    {
        $kind = Js::s($kind);
        if (!in_array($kind, self::EXPORT_KINDS, true)) throw new ApiError(400, 'invalid_kind', 'Neznámý export (days | tickets | catches).');
        $revir = $this->validRevir($revirId);
        $from = Js::s($from);
        $to = Js::s($to);
        $range = null;
        if ($from !== '' || $to !== '') {
            $range = self::validRange($from !== '' ? $from : $to, $to !== '' ? $to : $from);
            if (self::daysBetween($range['from'], $range['to']) + 1 > self::MAX_DAYS) throw new ApiError(400, 'invalid_date', 'Období může mít nejvýš 10 let.');
        }
        $filename = "mistenka-{$kind}-" . ($range ? "{$range['from']}_{$range['to']}" : 'vse') . ($revir ? "-{$revir}" : '') . '.csv';
        $scope = '(? IS NULL OR t.revir_id = ?) AND (? IS NULL OR t.fishing_date >= ?) AND (? IS NULL OR t.fishing_date <= ?)';
        $rf = $range['from'] ?? null;
        $rt = $range['to'] ?? null;
        $args = [$revir, $revir, $rf, $rf, $rt, $rt];

        if ($kind === 'catches') {
            $angler = self::anglerOf();
            $rows = array_map(fn($c) => [(int) $c['id'], (int) $c['ticket_id'], $angler($c['member_id']), $c['fishing_date'], self::isoWeekday($c['fishing_date']), $c['revir_id'], $c['subdistrict'], $c['species'],
                $c['length_cm'], $c['weight_kg'], $c['weight_kg'] === null ? null : (int) $c['weight_estimated'], $c['suspect'] ? 1 : 0],
                Db::all("SELECT c.id, c.ticket_id, t.member_id, t.fishing_date, t.revir_id, t.subdistrict, c.species, c.length_cm, c.weight_kg, c.weight_estimated, c.suspect
                    FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND {$scope} ORDER BY t.fishing_date, c.ticket_id, c.id", ...$args));
            return ['filename' => $filename, 'csv' => self::csvOf(['catch_id', 'ticket_id', 'angler', 'date', 'weekday', 'revir_id', 'subdistrict', 'species', 'length_cm', 'weight_kg', 'weight_estimated', 'suspect'], $rows)];
        }

        if ($kind === 'tickets') {
            $angler = self::anglerOf();
            $of = [];
            foreach (Db::all("SELECT c.ticket_id, c.species, c.length_cm, c.weight_kg FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND {$scope} ORDER BY c.id", ...$args) as $c) {
                $x = $of[$c['ticket_id']] ?? ['n' => 0, 'kg' => 0.0, 'weighed' => 0, 'max' => null, 'species' => []];
                $x['n']++;
                if ($c['weight_kg']) { $x['kg'] += $c['weight_kg']; $x['weighed']++; }
                $x['max'] = $x['max'] === null ? $c['length_cm'] : max($x['max'], $c['length_cm']);
                if (!in_array($c['species'], $x['species'], true)) $x['species'][] = $c['species'];
                $of[$c['ticket_id']] = $x;
            }
            $rows = [];
            foreach (Db::all("SELECT t.* FROM {p}tickets t WHERE t.status = 'issued' AND {$scope} ORDER BY t.fishing_date, t.id", ...$args) as $t) {
                $x = $of[$t['id']] ?? ['n' => 0, 'kg' => 0.0, 'weighed' => 0, 'max' => null, 'species' => []];
                $bought = Time::pragueToday(new \DateTimeImmutable($t['created_at']));
                $rows[] = [(int) $t['id'], $angler($t['member_id']), $t['fishing_date'], self::isoWeekday($t['fishing_date']), $t['revir_id'], $t['subdistrict'], $t['created_at'], self::daysBetween($bought, $t['fishing_date']),
                    $t['voucher_code'] ? 1 : 0, round((int) $t['price_halere']) / 100, $t['returned_at'] ? 1 : 0, $t['returned_at'], (int) $t['return_late'] ? 1 : 0, $t['closed_at'] ? 1 : 0,
                    (int) $t['no_catch'] ? 1 : 0, $t['seized_at'] ? 1 : 0, (int) $t['suspicious'] ? 1 : 0, $x['n'], round($x['kg'], 3), $x['weighed'], $x['max'], implode('|', $x['species'])];
            }
            return ['filename' => $filename, 'csv' => self::csvOf(['ticket_id', 'angler', 'date', 'weekday', 'revir_id', 'subdistrict', 'purchased_at', 'lead_days', 'voucher', 'price_czk', 'returned', 'returned_at', 'returned_late', 'closed_unreturned', 'no_catch', 'seized', 'suspicious', 'catches', 'weight_kg', 'weighed', 'max_length_cm', 'species'], $rows)];
        }

        // days: řada dne po revírech (timeline s oknem Den), místa z rybářského tlaku, úlovky po druzích.
        $ids = $revir ? [$revir] : array_map(fn($r) => $r['id'], $this->app->config['reviry']);
        $per = [];
        $species = [];
        foreach ($ids as $id) {
            $t = $this->timeline($rf ?? '', $rt ?? '', $id, '', 'day');
            $capacity = [];
            foreach (Pressure::daily($this->app->config, $id, $t['from'], $t['to']) as $d) $capacity[$d['date']] = $d['capacity'];
            $by = [];
            foreach (Db::all("SELECT t.fishing_date, c.species, COUNT(*) AS n FROM {p}catches c JOIN {p}tickets t ON t.id = c.ticket_id WHERE t.status = 'issued' AND t.revir_id = ? AND t.fishing_date BETWEEN ? AND ? GROUP BY t.fishing_date, c.species", $id, $t['from'], $t['to']) as $r) {
                $by[$r['fishing_date'] . '|' . $r['species']] = (int) $r['n'];
                $species[$r['species']] = true;
            }
            $per[] = ['id' => $id, 't' => $t, 'capacity' => $capacity, 'by' => $by];
        }
        $species = array_map('strval', array_keys($species));
        usort($species, fn($a, $b) => strcmp(self::speciesSlug($a), self::speciesSlug($b))); // pořadí podle názvu sloupce (stejně v Node)
        $slugs = [];
        foreach ($species as $name) { $slug = 'catches_' . self::speciesSlug($name); while (in_array($slug, $slugs, true)) $slug .= '_'; $slugs[] = $slug; }
        $header = array_merge(['date', 'weekday', 'revir_id', 'revir', 'open', 'capacity', 'tickets', 'expected_tickets', 'pressure', 'returned', 'with_catch', 'catches', 'weight_kg', 'weighed',
            'avg_length_cm', 'min_length_cm', 'q1_length_cm', 'median_length_cm', 'q3_length_cm', 'max_length_cm', 'stocking_kg', 'stocking_pieces', 'stocking_events',
            'remaining_fish', 'remaining_stocked', 'remaining_caught'], self::WEATHER_COLUMNS, $slugs);
        $rows = [];
        foreach ($per as $x) {
            foreach ($x['t']['points'] as $p) {
                $rows[] = array_merge([$p['date'], self::isoWeekday($p['date']), $x['id'], $this->revirName($x['id']), $p['open'], $x['capacity'][$p['date']] ?? null, $p['tickets'], $p['expectedTickets'], $p['dayPressure'],
                    $p['returned'], $p['withCatch'], $p['catches'], $p['weightKg'], $p['weighed'], $p['avgLength'], $p['minLength'], $p['q1Length'], $p['medianLength'], $p['q3Length'], $p['maxLength'],
                    $p['stockingKg'], $p['stockingPieces'], $p['stockingEvents'], $p['remaining'], $p['remainingStocked'], $p['remainingCaught']], self::weatherCells($p['weather']),
                    array_map(fn($name) => $x['by'][$p['date'] . '|' . $name] ?? 0, $species));
            }
        }
        usort($rows, fn($a, $b) => strcmp($a[0], $b[0])); // po dnech, v rámci dne revíry v pořadí konfigurace (usort je stabilní)
        return ['filename' => $filename, 'csv' => self::csvOf($header, $rows)];
    }

    // ---------- uzávěrky ----------
    private function reportMeta(array $r): array
    {
        $season = $r['season_id'] ? Db::val('SELECT name FROM {p}seasons WHERE id = ?', $r['season_id']) : null;
        return ['id' => $r['id'], 'name' => $r['name'], 'kind' => $r['kind'], 'seasonId' => $r['season_id'], 'season' => $season !== null ? (string) $season : null, 'revirId' => $r['revir_id'], 'revir' => $this->revirName($r['revir_id']), 'from' => $r['date_from'], 'to' => $r['date_to'], 'createdAt' => $r['created_at']];
    }

    public function listReports(): array
    {
        return ['reports' => array_map([$this, 'reportMeta'], Db::all('SELECT * FROM {p}season_reports ORDER BY id DESC LIMIT 200'))];
    }

    public function getReport($id): array
    {
        $row = Db::row('SELECT * FROM {p}season_reports WHERE id = ?', (int) $id);
        if (!$row) throw new ApiError(404, 'not_found', 'Uzávěrka neexistuje.');
        return array_merge($this->reportMeta($row), ['data' => json_decode($row['data'], true)]);
    }

    private function insertReport(string $name, string $kind, ?int $seasonId, ?string $revirId, string $from, string $to, ?array $actor): array
    {
        $data = $seasonId ? $this->stats(null, null, null, $seasonId) : $this->stats($from, $to, $revirId);
        $id = Db::insert('INSERT INTO {p}season_reports (name, kind, season_id, revir_id, date_from, date_to, data, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            $name, $kind, $seasonId, $revirId ?: null, $from, $to, wp_json_encode($data), $actor['id'] ?? null, Time::nowIso());
        return ['id' => $id, 'data' => $data];
    }

    // Ruční uzávěrka za sezonu (seasonId), nebo za libovolné období (from/to, klidně přes více sezon).
    public function createReport(array $actor, array $body): array
    {
        $bound = Js::truthy($body['seasonId'] ?? null) ? $this->seasonRange($body['seasonId']) : null;
        $range = self::validRange($bound ? $bound['from'] : ($body['from'] ?? null), $bound ? $bound['to'] : ($body['to'] ?? null));
        $revirId = $this->validRevir($bound ? $bound['revirId'] : ($body['revirId'] ?? null));
        $seasonId = $bound ? (int) $bound['season']['id'] : null;
        $name = Js::slice(trim(Js::s($body['name'] ?? null)), 0, 120) ?: ($bound ? 'Uzávěrka – ' . $bound['season']['name'] : "Uzávěrka {$range['from']} – {$range['to']}");
        return Db::transaction(function () use ($actor, $range, $revirId, $name, $seasonId) {
            $id = $this->insertReport($name, 'manual', $seasonId, $revirId, $range['from'], $range['to'], $actor)['id'];
            $this->audit($actor, 'report_created', 'report', $id, array_merge($range, ['revirId' => $revirId, 'seasonId' => $seasonId]));
            return $this->getReport($id);
        });
    }

    // Plánovaná úloha: po skončení sezony automatická uzávěrka, e-mail správci a trvalá záloha.
    public function closeSeasons(): array
    {
        $today = Time::pragueToday();
        // Uzávěrka je konečná až po lhůtě pro odevzdání posledního dne sezony (lateReturnDays revíru, u sezony MO nejdelší).
        $returnDays = function (array $season): int {
            $reviry = $season['revir_id'] ? [Config::getRevir($this->app->config, $season['revir_id'])] : $this->app->config['reviry'];
            return max(0, ...array_map(fn($r) => (int) ($r['lateReturnDays'] ?? 7), $reviry));
        };
        $due = array_values(array_filter(Db::all('SELECT * FROM {p}seasons WHERE deleted_at IS NULL AND closes_on IS NOT NULL AND closes_on < ? AND closed_report_at IS NULL', $today),
            fn($season) => Time::addDays($season['closes_on'], $returnDays($season)) < $today));
        $created = [];
        foreach ($due as $season) {
            Db::transaction(function () use ($season, &$created) {
                $report = $this->insertReport('Uzávěrka – ' . $season['name'], 'season', $season['id'], $season['revir_id'], $season['opens_on'], $season['closes_on'], null);
                Db::exec('UPDATE {p}seasons SET closed_report_at = ? WHERE id = ?', Time::nowIso(), $season['id']);
                $this->audit(null, 'season_report_created', 'report', $report['id'], ['seasonId' => $season['id']]);
                $recipients = Mailer::noticeRecipients();
                if ($recipients) {
                    $mail = Emails::seasonReport($this->app->config, ['name' => $season['name'], 'revir' => $this->revirName($season['revir_id']), 'data' => $report['data'], 'link' => $this->app->appUrl . '/manage.html#reports/' . $report['id']]);
                    foreach ($recipients as $to) $this->app->queueEmail(null, 'season_report', $to, $mail);
                }
                $created[] = $report['id'];
            });
        }
        foreach ($created as $id) {
            try { $this->app->backups->afterSeasonReport($this->getReport($id)); } catch (\Throwable $e) { error_log('[Místenka uzávěrka] ' . $e->getMessage()); }
        }
        return ['created' => count($created)];
    }
}
