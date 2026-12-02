<?php
// Napojení hlášení chyb na GitHub (zakládání issues) – token a repozitář (odpovídá src/node/lib/github-token.js).
//
// Zdroj: konstanty MISTENKA_GITHUB_TOKEN / MISTENKA_GITHUB_REPO ve wp-config.php (mají přednost, v portálu je nejde
// změnit), jinak údaje zadané adminem v portálu (Hlášení chyb → Napojení na GitHub). Token je v provozní databázi
// jen zašifrovaný (meta github, klíč MISTENKA_SECRET_KEY / secret.key v datové složce) a server ho nikdy nevrací.
// Testovací režim používá provozní nastavení (jde o nastavení instalace, ne o data).
namespace Mistenka;

defined('ABSPATH') || exit;

final class GithubToken
{
    private const META = 'github';
    private const TOKEN_RE = '/^[A-Za-z0-9_]{20,255}$/';
    // Výchozí repozitář hlášení (projekt Místenka); admin ho může přepsat, MISTENKA_GITHUB_REPO má přednost.
    public const DEFAULT_REPO = 'sgtkingo/Mistenka';

    // Přijme „vlastník/repozitář“ i celou adresu (https://github.com/vlastník/repozitář[.git]).
    public static function normalizeRepo($value): string
    {
        $v = preg_replace('#^(https?://)?(www\.)?github\.com/#i', '', trim((string) $value));
        $v = preg_replace('#(\.git)?/*$#i', '', $v);
        return preg_match('#^[\w.-]{1,100}/[\w.-]{1,100}$#', $v) ? $v : '';
    }

    private static function envToken(): string
    {
        return defined('MISTENKA_GITHUB_TOKEN') ? (string) MISTENKA_GITHUB_TOKEN : '';
    }

    private static function envRepo(): string
    {
        return defined('MISTENKA_GITHUB_REPO') ? self::normalizeRepo((string) MISTENKA_GITHUB_REPO) : '';
    }

    private static function stored(): ?array
    {
        $raw = TestMode::withMode(false, fn() => Db::metaGet(self::META));
        $data = $raw ? json_decode($raw, true) : null;
        return is_array($data) ? $data : null;
    }

    public static function token(): string
    {
        if (self::envToken() !== '') return self::envToken();
        $s = self::stored();
        return !empty($s['enc']) ? Security::decrypt($s['enc']) : ''; // jiný klíč → prázdné, token je potřeba zadat znovu
    }

    public static function repo(): string
    {
        return self::envRepo() ?: (self::normalizeRepo(self::stored()['repo'] ?? '') ?: self::DEFAULT_REPO);
    }

    public static function status(): array
    {
        $s = self::stored();
        $env = self::envToken() !== '';
        $hasToken = $env || (!empty($s['enc']) && self::token() !== '');
        $repo = self::repo();
        return [
            'configured' => $hasToken && $repo !== '', 'source' => $env ? 'env' : (!empty($s['enc']) ? 'portal' : null), 'repo' => $repo, 'repoFromEnv' => self::envRepo() !== '', 'defaultRepo' => self::DEFAULT_REPO,
            'hasToken' => $hasToken, 'unreadable' => !$env && !empty($s['enc']) && self::token() === '', 'updatedAt' => $s['updatedAt'] ?? null, 'updatedBy' => $s['updatedBy'] ?? null,
        ];
    }

    // Uložení: token + repozitář (bez nového tokenu jen změna repozitáře k uloženému tokenu); remove = smazání.
    public static function set(?array $actor, array $body): array
    {
        if (self::envToken() !== '') throw new ApiError(409, 'github_token_env', 'GitHub je nastavený ve wp-config.php (MISTENKA_GITHUB_TOKEN) – v portálu ho nejde změnit.');
        $now = Time::nowIso();
        $actorName = $actor ? (trim(($actor['first_name'] ?? '') . ' ' . ($actor['last_name'] ?? '')) ?: (string) $actor['email']) : 'systém';
        $audit = function (string $action) use ($now, $actor): void {
            Db::exec("INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, 'settings', 'github', ?)", $now, $actor['id'] ?? null, $action, wp_json_encode(['repo' => self::repo() ?: null]));
        };
        if (($body['remove'] ?? null) === true) {
            TestMode::withMode(false, function () use ($audit) {
                Db::metaDelete(self::META);
                $audit('github_token_removed');
            });
            return self::status();
        }
        $value = trim(Js::str($body['token'] ?? ''));
        $repo = trim(Js::str($body['repo'] ?? '')) === '' ? self::DEFAULT_REPO : self::normalizeRepo(Js::str($body['repo'] ?? ''));
        if ($repo === '') throw new ApiError(400, 'invalid_github_repo', 'Zadejte repozitář jako vlastník/repozitář (nebo adresu https://github.com/vlastník/repozitář).');
        if ($value !== '' && !preg_match(self::TOKEN_RE, $value)) throw new ApiError(400, 'invalid_github_token', 'Token GitHubu má 20–255 písmen, číslic a podtržítek (začíná github_pat_ nebo ghp_).');
        $s = self::stored();
        if ($value === '' && !(!empty($s['enc']) && self::token() !== '')) throw new ApiError(400, 'invalid_github_token', 'Vložte token GitHubu.');
        $enc = $value !== '' ? Security::encrypt($value) : $s['enc'];
        TestMode::withMode(false, function () use ($enc, $repo, $now, $actorName, $audit) {
            Db::metaSet(self::META, wp_json_encode(['enc' => $enc, 'repo' => $repo, 'updatedAt' => $now, 'updatedBy' => $actorName]));
            $audit('github_token_changed');
        });
        return self::status();
    }

    // Ověření: přístup k repozitáři a zapnuté issues (nic se nezakládá).
    public static function verify(): array
    {
        $token = self::token();
        $repo = self::repo();
        if ($token === '' || $repo === '') throw new ApiError(400, 'github_not_configured', 'GitHub není nastavený (token a repozitář).');
        $response = wp_remote_get('https://api.github.com/repos/' . $repo, ['timeout' => 20, 'headers' => ['Authorization' => 'Bearer ' . $token, 'Accept' => 'application/vnd.github+json', 'User-Agent' => 'mistenka']]);
        if (is_wp_error($response)) return ['ok' => false, 'message' => 'GitHub není dostupný – zkuste to později.'];
        $status = (int) wp_remote_retrieve_response_code($response);
        if ($status === 401) return ['ok' => false, 'message' => 'GitHub token odmítl – je neplatný nebo vypršel.'];
        if ($status === 403 || $status === 404) return ['ok' => false, 'message' => "Repozitář {$repo} nenalezen, nebo k němu token nemá přístup."];
        if ($status < 200 || $status >= 300) return ['ok' => false, 'message' => "GitHub odpověděl chybou (HTTP {$status})."];
        $data = json_decode((string) wp_remote_retrieve_body($response), true) ?: [];
        $name = $data['full_name'] ?? $repo;
        if (($data['has_issues'] ?? true) === false) return ['ok' => false, 'message' => "Repozitář {$name} má vypnuté issues."];
        return ['ok' => true, 'message' => "Token funguje – repozitář {$name}. Issue se ověří až při prvním založení (token potřebuje právo Issues: zápis)."];
    }
}
