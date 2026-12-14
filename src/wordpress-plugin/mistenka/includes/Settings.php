<?php
// Nastavení organizace v databázi (src/node/lib/settings.js). Soubor konfigurace zůstává výchozími hodnotami;
// každá změna z manažerského portálu se uloží jako nová verze celé části (scope) s autorem.
// Části: organization | payment | revir:<id> | species:<odkaz na soubor pravidel> | map:<id revíru>
namespace Mistenka;

defined('ABSPATH') || exit;

final class Settings
{
    private const ORG_KEYS = ['organization', 'returnPolicy', 'salesPolicy', 'publicCheck', 'statsPolicy', 'checkPolicy', 'stockingPolicy', 'seasonPolicy', 'limitPolicy', 'penaltyPolicy', 'privacy'];
    private const PAYMENT_KEYS = ['accountNumber', 'bankCode', 'recipientName', 'reservationMinutes', 'messagePrefix'];
    // Balíček exportu nastavení (Admin → Import/Export): části odpovídají skupinám scope.
    private const PACKAGE_FORMAT = 'mistenka-settings';
    private const PACKAGE_VERSION = 1;
    private const PACKAGE_PARTS = ['organization', 'payment', 'reviry', 'species', 'maps'];

    private App $app;
    private array $source;

    public function __construct(App $app, array $source)
    {
        $this->app = $app;
        $this->source = $source;
    }

    // Sestaví platnou konfiguraci při startu požadavku (soubor + uložené verze).
    public function boot(): array
    {
        if ($this->latestRows()) {
            try {
                return $this->build();
            } catch (ApiError $e) {
                throw new \RuntimeException('Uložené nastavení není platné (' . $e->getMessage() . '). Opravte ho, nebo smažte poslední verzi v tabulce settings_versions.');
            }
        }
        return Config::build($this->source['raw'], $this->source['species'], $this->source['maps'] ?? []);
    }

    private static function pick($object, array $keys): array
    {
        $out = [];
        if (!is_array($object)) return $out;
        foreach ($keys as $key) if (array_key_exists($key, $object)) $out[$key] = $object[$key];
        return $out;
    }

    private function latestRows(): array
    {
        return Db::all('SELECT v.* FROM {p}settings_versions v JOIN (SELECT scope, MAX(id) AS id FROM {p}settings_versions GROUP BY scope) m ON m.id = v.id');
    }

    private function latest(string $scope): ?array
    {
        return Db::row('SELECT * FROM {p}settings_versions WHERE scope = ? ORDER BY id DESC LIMIT 1', $scope);
    }

    private function fileDoc(string $scope)
    {
        $raw = $this->source['raw'];
        if ($scope === 'organization') return self::pick($raw, self::ORG_KEYS);
        if ($scope === 'payment') return self::pick($raw['payment'] ?? [], self::PAYMENT_KEYS);
        if (str_starts_with($scope, 'revir:')) {
            foreach ($raw['reviry'] as $revir) {
                if ($revir['id'] === substr($scope, 6)) {
                    unset($revir['id']);
                    return $revir;
                }
            }
            return null;
        }
        if (str_starts_with($scope, 'species:')) return $this->source['species'][substr($scope, 8)] ?? null;
        if (str_starts_with($scope, 'map:')) return $this->source['maps'][substr($scope, 4)] ?? null;
        return null;
    }

    // Zdroj + uložené verze (+ navrhovaná změna) → data pro Config::build.
    private function effective(array $overrides = []): array
    {
        $docs = [];
        foreach ($this->latestRows() as $row) $docs[$row['scope']] = json_decode($row['data'], true);
        foreach ($overrides as $scope => $data) $docs[$scope] = $data;
        $raw = $this->source['raw'];
        if (isset($docs['organization'])) foreach (self::ORG_KEYS as $key) if (array_key_exists($key, $docs['organization'])) $raw[$key] = $docs['organization'][$key];
        if (isset($docs['payment'])) $raw['payment'] = array_merge($docs['payment'], ['provider' => $this->source['raw']['payment']['provider'] ?? 'fake', 'testMode' => !empty($this->source['raw']['payment']['testMode'])]);
        foreach ($docs as $scope => $data) {
            if (!str_starts_with($scope, 'revir:')) continue;
            $revir = array_merge(is_array($data) ? $data : [], ['id' => substr($scope, 6)]);
            $index = null;
            foreach ($raw['reviry'] as $i => $r) if ($r['id'] === $revir['id']) $index = $i;
            if ($index !== null) $raw['reviry'][$index] = $revir; else $raw['reviry'][] = $revir;
        }
        $species = $this->source['species'];
        foreach ($docs as $scope => $data) if (str_starts_with($scope, 'species:')) $species[substr($scope, 8)] = $data;
        $maps = $this->source['maps'] ?? [];
        foreach ($docs as $scope => $data) if (str_starts_with($scope, 'map:')) $maps[substr($scope, 4)] = $data;
        return ['raw' => $raw, 'species' => $species, 'maps' => $maps];
    }

    private function build(array $overrides = []): array
    {
        $e = $this->effective($overrides);
        try {
            return Config::build($e['raw'], $e['species'], $e['maps']);
        } catch (ConfigError $error) {
            throw new ApiError(400, 'invalid_settings', preg_replace('/^Chybná konfigurace: /u', '', $error->getMessage()));
        }
    }

    // ---------- čtení ----------
    private function versionMeta(string $scope): array
    {
        $row = $this->latest($scope);
        if (!$row) return ['version' => null, 'source' => 'file'];
        $by = $row['created_by'] ? Db::row('SELECT first_name, last_name FROM {p}users WHERE id = ?', $row['created_by']) : null;
        return ['version' => $row['id'], 'source' => 'database', 'updatedAt' => $row['created_at'], 'updatedBy' => $by ? $by['first_name'] . ' ' . $by['last_name'] : ''];
    }

    private static function rolesOf(?array $user): array
    {
        return explode(',', (string) ($user['roles'] ?? ''));
    }

    public function view(?array $actor): array
    {
        $config = $this->app->config;
        $species = $this->effective()['species'];
        $reviry = [];
        foreach ($config['reviry'] as $revir) {
            $data = $revir;
            unset($data['fishRules'], $data['id']);
            $reviry[] = array_merge(['id' => $revir['id'], 'data' => Js::obj($data)], $this->versionMeta('revir:' . $revir['id']));
        }
        $speciesList = [];
        foreach ($species as $ref => $doc) $speciesList[] = array_merge(['ref' => $ref, 'data' => $doc], $this->versionMeta('species:' . $ref));
        // Mapy revírů bez náhledu PNG (editor si ho při uložení vykreslí znovu).
        $maps = [];
        foreach ($config['reviry'] as $revir) {
            $map = $config['maps'][$revir['id']] ?? null;
            $maps[] = array_merge(['revirId' => $revir['id'], 'data' => $map, 'hasFile' => !empty($this->source['maps'][$revir['id']])], $this->versionMeta('map:' . $revir['id']));
        }
        return [
            'organization' => array_merge(['data' => Js::obj(self::pick($config, self::ORG_KEYS))], $this->versionMeta('organization')),
            'payment' => array_merge(['data' => Js::obj(self::pick($config['payment'], self::PAYMENT_KEYS)), 'iban' => $config['iban'], 'provider' => $config['payment']['provider']], $this->versionMeta('payment')),
            'reviry' => $reviry,
            'species' => $speciesList,
            'maps' => $maps,
            'canEditPayment' => in_array('admin', self::rolesOf($actor), true),
        ];
    }

    // ---------- uložení ----------
    private function checkScope(string $scope, ?array $actor, bool $creating): void
    {
        if ($scope === 'organization') return;
        if ($scope === 'payment') {
            if (!in_array('admin', self::rolesOf($actor), true)) throw new ApiError(403, 'forbidden_role', 'Platební údaje smí měnit jen admin.');
            return;
        }
        if (str_starts_with($scope, 'revir:')) {
            $id = substr($scope, 6);
            if (!preg_match('/^[a-z0-9-]{1,40}$/', $id)) throw new ApiError(400, 'invalid_settings', 'Identifikátor revíru smí obsahovat jen a–z, 0–9 a pomlčku.');
            $exists = (bool) Config::getRevir($this->app->config, $id);
            if ($creating && $exists) throw new ApiError(409, 'revir_exists', 'Revír s tímto identifikátorem už existuje.');
            if (!$creating && !$exists) throw new ApiError(404, 'not_found', 'Revír neexistuje.');
            return;
        }
        if (str_starts_with($scope, 'species:')) {
            if (empty($this->effective()['species'][substr($scope, 8)])) throw new ApiError(404, 'not_found', 'Pravidla druhů neexistují.');
            return;
        }
        if (str_starts_with($scope, 'map:')) {
            if (!Config::getRevir($this->app->config, substr($scope, 4))) throw new ApiError(404, 'not_found', 'Revír neexistuje.');
            return;
        }
        throw new ApiError(400, 'invalid_scope', 'Neznámá část nastavení.');
    }

    private function normalize(string $scope, $data): array
    {
        if (!is_array($data) || ($data && !Js::isAssoc($data))) throw new ApiError(400, 'invalid_settings', 'Nastavení musí být objekt.');
        if ($scope === 'organization') return self::pick($data, self::ORG_KEYS);
        if ($scope === 'payment') return self::pick($data, self::PAYMENT_KEYS);
        if (str_starts_with($scope, 'revir:')) {
            unset($data['id'], $data['fishRules'], $data['map']);
            return $data;
        }
        if (str_starts_with($scope, 'map:')) unset($data['preview']); // náhled PNG starších verzí se neukládá
        return $data;
    }

    public function save(?array $actor, string $scope, $data, string $note = '', bool $creating = false): array
    {
        $this->checkScope($scope, $actor, $creating);
        $doc = $this->normalize($scope, $data);
        return Db::transaction(function () use ($actor, $scope, $doc, $note) {
            $ids = $this->commit($actor, [$scope => $doc], $note);
            return ['scope' => $scope, 'version' => $ids[0], 'settings' => $this->view($actor)];
        });
    }

    // Uloží nové verze částí (volat v transakci): kontrola celé konfigurace, zápis, audit, e-mail adminům při změně účtu.
    private function commit(?array $actor, array $docs, string $note): array
    {
        $config = $this->app->config;
        $before = array_key_exists('payment', $docs) ? array_merge(self::pick($config['payment'], self::PAYMENT_KEYS), ['iban' => $config['iban']]) : null;
        $next = $this->build($docs); // kontrola celé konfigurace, než se cokoli uloží
        $now = Time::nowIso();
        $noteText = Js::slice(trim($note), 0, 200);
        $ids = [];
        foreach ($docs as $scope => $doc) {
            $scope = (string) $scope;
            $id = Db::insert('INSERT INTO {p}settings_versions (scope, data, note, created_by, created_at) VALUES (?, ?, ?, ?, ?)', $scope, wp_json_encode(Js::obj($doc)), $noteText !== '' ? $noteText : null, $actor['id'] ?? null, $now);
            Db::exec("INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, 'settings_changed', 'settings', ?, ?)", $now, $actor['id'] ?? null, $scope, wp_json_encode(['version' => $id, 'note' => $note]));
            $ids[] = $id;
        }
        $this->app->config = $next;
        // Změna účtu pro platby je nejcitlivější změna – dozví se o ní všichni admini.
        if ($before !== null) {
            $after = array_merge(self::pick($next['payment'], self::PAYMENT_KEYS), ['iban' => $next['iban']]);
            $actorName = $actor ? "{$actor['first_name']} {$actor['last_name']} ({$actor['email']})" : 'systém';
            $mail = Emails::paymentSettingsChanged($next, ['actorName' => $actorName, 'before' => $before, 'after' => $after, 'at' => $now]);
            foreach (Db::all("SELECT email FROM {p}users WHERE FIND_IN_SET('admin', roles) > 0") as $admin) {
                $this->app->queueEmail(null, 'payment_settings_changed', $admin['email'], $mail);
            }
        }
        return $ids;
    }

    public function history(string $scope): array
    {
        $rows = Db::all('SELECT v.id, v.note, v.created_at, u.first_name, u.last_name FROM {p}settings_versions v LEFT JOIN {p}users u ON u.id = v.created_by WHERE v.scope = ? ORDER BY v.id DESC LIMIT 100', $scope);
        $versions = array_map(fn($r) => ['version' => $r['id'], 'note' => $r['note'] ?? '', 'createdAt' => $r['created_at'], 'createdBy' => $r['first_name'] ? $r['first_name'] . ' ' . $r['last_name'] : ''], $rows);
        return ['scope' => $scope, 'versions' => $versions, 'hasFile' => (bool) $this->fileDoc($scope)];
    }

    public function versionData($versionId): array
    {
        $row = Db::row('SELECT * FROM {p}settings_versions WHERE id = ?', (int) $versionId);
        if (!$row) throw new ApiError(404, 'not_found', 'Verze neexistuje.');
        return ['scope' => $row['scope'], 'version' => $row['id'], 'data' => Js::obj(json_decode($row['data'], true)), 'createdAt' => $row['created_at']];
    }

    // Obnovení starší verze = uložení její kopie jako nové verze (historie se nepřepisuje).
    public function restore(?array $actor, $versionId): array
    {
        $version = $this->versionData($versionId);
        $data = $version['data'] instanceof \stdClass ? [] : $version['data'];
        return $this->save($actor, $version['scope'], $data, 'Obnovena verze #' . $version['version']);
    }

    public function resetToFile(?array $actor, $scope): array
    {
        $scope = Js::str($scope);
        $doc = $this->fileDoc($scope);
        if (!$doc) throw new ApiError(404, 'not_found', 'Tato část nemá výchozí hodnoty v souboru.');
        return $this->save($actor, $scope, $doc, 'Obnoveny výchozí hodnoty ze souboru');
    }

    // ---------- import / export (Admin → Import/Export) ----------
    private static function isObject($value): bool
    {
        return is_array($value) && (!$value || Js::isAssoc($value));
    }

    // Porovnání dokumentů bez ohledu na pořadí klíčů.
    private static function stable($value)
    {
        if (!is_array($value)) return $value;
        $value = array_map([self::class, 'stable'], $value);
        if (Js::isAssoc($value)) ksort($value, SORT_STRING);
        return $value;
    }

    // Platné dokumenty všech částí ve tvaru, v jakém se ukládají (token Fio ani hesla SMTP v nastavení nejsou).
    private function currentDocs(): array
    {
        $e = $this->effective();
        $docs = ['organization' => self::pick($e['raw'], self::ORG_KEYS), 'payment' => self::pick($e['raw']['payment'] ?? [], self::PAYMENT_KEYS)];
        foreach ($e['raw']['reviry'] as $revir) $docs['revir:' . $revir['id']] = $this->normalize('revir:' . $revir['id'], $revir);
        foreach ($e['species'] as $ref => $doc) $docs['species:' . $ref] = $doc;
        foreach ($e['raw']['reviry'] as $revir) {
            if (!empty($e['maps'][$revir['id']])) $docs['map:' . $revir['id']] = $this->normalize('map:' . $revir['id'], $e['maps'][$revir['id']]);
        }
        return $docs;
    }

    public function exportPackage(array $parts): array
    {
        $wanted = $parts ? array_values(array_filter(self::PACKAGE_PARTS, fn($part) => in_array($part, $parts, true))) : self::PACKAGE_PARTS;
        if (!$wanted) throw new ApiError(400, 'invalid_parts', 'Vyberte, co exportovat.');
        $docs = $this->currentDocs();
        $of = function (string $prefix) use ($docs): array {
            $out = [];
            foreach ($docs as $scope => $doc) if (str_starts_with((string) $scope, $prefix)) $out[substr((string) $scope, strlen($prefix))] = $doc;
            return $out;
        };
        $data = [];
        if (in_array('organization', $wanted, true)) $data['organization'] = Js::obj($docs['organization']);
        if (in_array('payment', $wanted, true)) $data['payment'] = Js::obj($docs['payment']);
        if (in_array('reviry', $wanted, true)) {
            $data['reviry'] = [];
            foreach ($of('revir:') as $id => $doc) $data['reviry'][] = array_merge(['id' => (string) $id], $doc);
        }
        if (in_array('species', $wanted, true)) $data['species'] = Js::obj($of('species:'));
        if (in_array('maps', $wanted, true)) $data['maps'] = Js::obj($of('map:'));
        $org = $this->app->config['organization'] ?? [];
        return ['format' => self::PACKAGE_FORMAT, 'formatVersion' => self::PACKAGE_VERSION, 'exportedAt' => Time::nowIso(), 'organization' => (string) (($org['name'] ?? '') ?: ($org['shortName'] ?? '')), 'parts' => $wanted, 'data' => Js::obj($data)];
    }

    // Import balíčku: vybrané části se porovnají s platným nastavením; změněné a nové se uloží jako nové verze
    // najednou (celá konfigurace se předem zkontroluje). dryRun = jen přehled změn a kontrola. Nic se nemaže.
    public function importPackage(?array $actor, array $body): array
    {
        $pkg = $body['package'] ?? null;
        if (!self::isObject($pkg) || ($pkg['format'] ?? null) !== self::PACKAGE_FORMAT || !self::isObject($pkg['data'] ?? null)) throw new ApiError(400, 'invalid_import', 'Soubor není export nastavení Místenky.');
        if (($pkg['formatVersion'] ?? null) !== self::PACKAGE_VERSION) throw new ApiError(400, 'invalid_import', 'Export pochází z nepodporované verze Místenky.');
        $data = $pkg['data'];
        $parts = $body['parts'] ?? null;
        $wanted = array_values(array_filter(self::PACKAGE_PARTS, fn($part) => array_key_exists($part, $data) && (!is_array($parts) || in_array($part, $parts, true))));
        if (!$wanted) throw new ApiError(400, 'invalid_parts', 'Vyberte, co importovat.');
        $bad = function (string $what): void { throw new ApiError(400, 'invalid_import', "Soubor obsahuje chybná data: $what."); };
        $incoming = [];
        if (in_array('organization', $wanted, true)) { if (!self::isObject($data['organization'])) $bad('organizace'); $incoming['organization'] = $this->normalize('organization', $data['organization']); }
        if (in_array('payment', $wanted, true)) { if (!self::isObject($data['payment'])) $bad('platební údaje'); $incoming['payment'] = $this->normalize('payment', $data['payment']); }
        if (in_array('reviry', $wanted, true)) {
            if (!is_array($data['reviry']) || !array_is_list($data['reviry'])) $bad('revíry');
            foreach ($data['reviry'] as $revir) {
                if (!self::isObject($revir) || !preg_match('/^[a-z0-9-]{1,40}$/', (string) ($revir['id'] ?? ''))) $bad('identifikátor revíru');
                $incoming['revir:' . $revir['id']] = $this->normalize('revir:' . $revir['id'], $revir);
            }
        }
        if (in_array('species', $wanted, true)) {
            if (!self::isObject($data['species'])) $bad('pravidla druhů');
            foreach ($data['species'] as $ref => $doc) { if (!self::isObject($doc)) $bad("pravidla druhů $ref"); $incoming['species:' . $ref] = $doc; }
        }
        $changes = [];
        if (in_array('maps', $wanted, true)) {
            if (!self::isObject($data['maps'])) $bad('mapy');
            foreach ($data['maps'] as $id => $doc) {
                if (!self::isObject($doc)) $bad("mapa $id");
                // Mapa jen k revíru, který tu je (nebo se právě importuje).
                if (!Config::getRevir($this->app->config, (string) $id) && !isset($incoming['revir:' . $id])) { $changes[] = ['scope' => 'map:' . $id, 'status' => 'skipped']; continue; }
                $incoming['map:' . $id] = $this->normalize('map:' . $id, $doc);
            }
        }
        $current = $this->currentDocs();
        $docs = [];
        foreach ($incoming as $scope => $doc) {
            $scope = (string) $scope;
            $status = !array_key_exists($scope, $current) ? 'new' : (wp_json_encode(self::stable($current[$scope])) === wp_json_encode(self::stable($doc)) ? 'same' : 'changed');
            $changes[] = ['scope' => $scope, 'status' => $status];
            if ($status !== 'same') $docs[$scope] = $doc;
        }
        $count = count($docs);
        $dryRun = !empty($body['dryRun']);
        if ($dryRun || !$count) {
            if ($count) $this->build($docs); // kontrola bez uložení
            return ['dryRun' => $dryRun, 'parts' => $wanted, 'changes' => $changes, 'imported' => 0];
        }
        $note = trim(Js::s($body['note'] ?? null));
        return Db::transaction(function () use ($actor, $docs, $note, $wanted, $changes, $count, $pkg) {
            $this->commit($actor, $docs, $note !== '' ? $note : 'Import nastavení ze souboru');
            Db::exec("INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, 'settings_imported', 'settings', NULL, ?)", Time::nowIso(), $actor['id'] ?? null, wp_json_encode(['parts' => $wanted, 'scopes' => array_keys($docs), 'exportedAt' => (string) ($pkg['exportedAt'] ?? '')]));
            return ['dryRun' => false, 'parts' => $wanted, 'changes' => $changes, 'imported' => $count, 'settings' => $this->view($actor)];
        });
    }

    // Verze pravidel druhů pro revír – ukládá se k odevzdané místence.
    public function rulesVersion(string $revirId): string
    {
        $config = $this->app->config;
        $revir = Config::getRevir($config, $revirId);
        $ref = $revir['speciesRules'] ?? ($config['speciesRules'] ?? null);
        $row = $ref ? $this->latest('species:' . $ref) : null;
        return ($revir['fishRules']['id'] ?? ($ref ?: '?')) . '@' . ($row ? 'v' . $row['id'] : 'soubor');
    }

    // Po obnově databáze: nastavení se znovu sestaví z obnovených verzí.
    public function reload(): void
    {
        $this->app->config = $this->latestRows() ? $this->build() : Config::build($this->source['raw'], $this->source['species'], $this->source['maps'] ?? []);
    }
}
