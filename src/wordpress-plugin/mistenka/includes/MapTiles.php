<?php
namespace Mistenka;

defined('ABSPATH') || exit;

// Podklad interaktivní mapy revíru (stejně v Node, lib/map-tiles.js): Mapy.com s API klíčem, jinak OpenStreetMap.
// Klíč zadá admin v portálu (Mapy revírů → Podklad mapy), konstanta MISTENKA_MAPY_API_KEY ve wp-config.php má
// přednost. Klíč není tajný – používá ho prohlížeč návštěvníků (dlaždice mapy); zneužití brání omezení na doménu
// v účtu developer.mapy.com. Uložený je v provozní databázi (meta mapy), testovací režim používá provozní.
final class MapTiles
{
    private const META = 'mapy';
    private const KEY_RE = '/^[A-Za-z0-9_.-]{10,200}$/';

    private static function stored(): ?array
    {
        $raw = TestMode::withMode(false, fn() => Db::metaGet(self::META));
        $data = $raw ? json_decode($raw, true) : null;
        return is_array($data) ? $data : null;
    }

    private static function envKey(): string
    {
        return trim(Env::mapyApiKey());
    }

    public static function apiKey(): string
    {
        return self::envKey() !== '' ? self::envKey() : (string) (self::stored()['apiKey'] ?? '');
    }

    // Pro veřejnou konfiguraci (frontend).
    public static function tiles(): array
    {
        return self::apiKey() !== '' ? ['provider' => 'mapy', 'apiKey' => self::apiKey()] : ['provider' => 'osm'];
    }

    public static function status(): array
    {
        $s = self::stored();
        $env = self::envKey() !== '';
        return [
            'provider' => self::apiKey() !== '' ? 'mapy' : 'osm', 'source' => $env ? 'env' : (!empty($s['apiKey']) ? 'portal' : null), 'apiKey' => self::apiKey(),
            'updatedAt' => $env ? null : ($s['updatedAt'] ?? null), 'updatedBy' => $env ? null : ($s['updatedBy'] ?? null),
        ];
    }

    // Uložení klíče; prázdný = smazat (zpět na OpenStreetMap).
    public static function set(?array $actor, array $body): array
    {
        if (self::envKey() !== '') throw new ApiError(409, 'mapy_key_env', 'Klíč Mapy.com je ve wp-config.php (MISTENKA_MAPY_API_KEY) – v portálu ho nejde změnit.');
        $value = trim(Js::str($body['apiKey'] ?? ''));
        if ($value !== '' && !preg_match(self::KEY_RE, $value)) throw new ApiError(400, 'invalid_mapy_key', 'Klíč Mapy.com má 10–200 písmen, číslic, teček, pomlček a podtržítek – zkopírujte ho z developer.mapy.com.');
        $now = Time::nowIso();
        $actorName = $actor ? (trim(($actor['first_name'] ?? '') . ' ' . ($actor['last_name'] ?? '')) ?: (string) $actor['email']) : 'systém';
        TestMode::withMode(false, function () use ($value, $now, $actorName, $actor) {
            if ($value !== '') Db::metaSet(self::META, wp_json_encode(['apiKey' => $value, 'updatedAt' => $now, 'updatedBy' => $actorName]));
            else Db::metaDelete(self::META);
            Db::exec("INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, 'settings', 'mapy', NULL)", $now, $actor['id'] ?? null, $value !== '' ? 'mapy_key_changed' : 'mapy_key_removed');
        });
        return self::status();
    }
}
