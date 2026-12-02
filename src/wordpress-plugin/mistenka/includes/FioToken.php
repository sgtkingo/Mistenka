<?php
// Token Fio API (jen pro čtení) pro automatické párování plateb (odpovídá src/node/lib/fio-token.js).
//
// Zdroj tokenu: konstanta MISTENKA_FIO_TOKEN ve wp-config.php (má přednost, v portálu ji nejde změnit), jinak token
// zadaný adminem v portálu (Bankovní spojení → Párování s bankou). Ten je v provozní databázi jen zašifrovaný
// (meta fio_token, klíč MISTENKA_SECRET_KEY / secret.key v datové složce) a server ho nikdy nevrací. Testovací
// databáze provozní token nedostane. Testovací režim může mít vlastní token ($test = true, v testovací databázi):
// pak si test stahuje platby sám ze svého účtu; bez něj je stahuje provoz a testu předá platby s testovacím VS
// (TestMode::forward). Token testu musí být jiný než provozní – zarážka stahování („last“) patří tokenu.
namespace Mistenka;

defined('ABSPATH') || exit;

final class FioToken
{
    private const META = 'fio_token';
    private const TOKEN_RE = '/^[A-Za-z0-9]{20,128}$/';

    private static function stored(bool $test = false): ?array
    {
        if ($test && !TestMode::testDatabaseExists()) return null;
        $raw = TestMode::withMode($test, fn() => Db::metaGet(self::META));
        $data = $raw ? json_decode($raw, true) : null;
        return is_array($data) ? $data : null;
    }

    public static function token(bool $test = false): string
    {
        if (!$test && Env::fioToken() !== '') return Env::fioToken(); // konstanta platí jen pro provoz
        $s = self::stored($test);
        return !empty($s['enc']) ? Security::decrypt($s['enc']) : ''; // jiný klíč → prázdné, token je potřeba zadat znovu
    }

    // Vlastní token testovacího režimu, jen když se liší od provozního (pojistka – stejný token by stahoval i provoz).
    public static function ownTestToken(): string
    {
        $token = self::token(true);
        return $token !== '' && $token !== self::token(false) ? $token : '';
    }

    public static function status(bool $test = false): array
    {
        if (!$test && Env::fioToken() !== '') return ['configured' => true, 'source' => 'env', 'updatedAt' => null, 'updatedBy' => null];
        $s = self::stored($test);
        $has = !empty($s['enc']);
        $readable = $has && self::token($test) !== '';
        return ['configured' => $readable, 'source' => $has ? 'portal' : null, 'updatedAt' => $s['updatedAt'] ?? null, 'updatedBy' => $s['updatedBy'] ?? null, 'unreadable' => $has && !$readable];
    }

    // Uložení / smazání (prázdný token). Audit a e-mail všem adminům jako u změny platebních údajů – v databázi
    // provozu, nebo testu ($test = token testovacího režimu).
    public static function set(?array $actor, array $body, bool $test = false): array
    {
        if (!$test && Env::fioToken() !== '') throw new ApiError(409, 'fio_token_env', 'Token je nastavený ve wp-config.php (MISTENKA_FIO_TOKEN) – v portálu ho nejde změnit.');
        $value = trim(Js::str($body['token'] ?? ''));
        if ($value !== '' && !preg_match(self::TOKEN_RE, $value)) throw new ApiError(400, 'invalid_fio_token', 'Token Fio má 20–128 písmen a číslic (vygenerujte ho v internetovém bankovnictví Fio: Nastavení → API, jen pro čtení).');
        if ($value !== '' && $value === self::token(!$test)) throw new ApiError(409, 'fio_token_same', $test
            ? 'Tento token používá provoz. Pro testovací režim vygenerujte ve Fio nový token (ke stejnému nebo jinému účtu) – zarážka stahování patří tokenu, se stejným by si provoz a test platby rozebraly.'
            : 'Tento token používá testovací režim. Pro provoz použijte jiný token – zarážka stahování patří tokenu, se stejným by si provoz a test platby rozebraly.');
        $before = self::status($test)['configured'];
        $now = Time::nowIso();
        $actorName = $actor ? (trim(($actor['first_name'] ?? '') . ' ' . ($actor['last_name'] ?? '')) ?: (string) $actor['email']) : 'systém';
        TestMode::withMode($test, function () use ($value, $now, $actorName, $actor, $before, $test) {
            if ($value !== '') Db::metaSet(self::META, wp_json_encode(['enc' => Security::encrypt($value), 'updatedAt' => $now, 'updatedBy' => $actorName]));
            else Db::metaDelete(self::META);
            Db::exec("INSERT INTO {p}audit_events (at, actor_user_id, action, target_type, target_id, detail) VALUES (?, ?, ?, 'settings', ?, NULL)", $now, $actor['id'] ?? null, $value !== '' ? 'fio_token_changed' : 'fio_token_removed', $test ? 'fio_token_test' : 'fio_token');
            $app = App::get();
            $key = $test ? 'fioTokenTest' : 'fioToken';
            $mail = Emails::paymentSettingsChanged($app->config, ['actorName' => $actor ? "{$actorName} ({$actor['email']})" : $actorName, 'before' => [$key => $before ? 'nastaven' : 'nenastaven'], 'after' => [$key => $value !== '' ? ($before ? 'nastaven (nový)' : 'nastaven') : 'nenastaven'], 'at' => $now]);
            foreach (Db::all("SELECT email FROM {p}users WHERE CONCAT(',', roles, ',') LIKE '%,admin,%'") as $admin) $app->queueEmail(null, 'payment_settings_changed', $admin['email'], $mail);
        });
        return self::status($test);
    }

    // Účet bez předčíslí a úvodních nul; nevyplněný = samé nuly (např. 0000000000/0000).
    private static function core($number): string
    {
        return ltrim((string) array_slice(explode('-', (string) $number), -1)[0], '0');
    }

    public static function sameAccount(array $a, array $b): bool
    {
        return self::core($a['accountNumber'] ?? '') === self::core($b['accountNumber'] ?? '') && (string) ($a['bankCode'] ?? '') === (string) ($b['bankCode'] ?? '');
    }

    public static function accountUnset(array $payment): bool
    {
        return self::core($payment['accountNumber'] ?? '') === '' || preg_match('/^0*$/', (string) ($payment['bankCode'] ?? ''));
    }

    // Ověření bez posunu zarážky „last“: pohyby za dnešek (endpoint periods). Fio povoluje 1 dotaz za 30 s na token.
    // Platby stahuje provoz, takže se účet porovnává s provozním Bankovním spojením ($config). V testovacím režimu
    // ($testConfig) formulář ukazuje testovací nastavení – zpráva pak rozliší, kde účet chybí nebo nesouhlasí.
    public static function verify(array $config, ?array $testConfig = null, bool $test = false): array
    {
        $token = self::token($test);
        if ($token === '') throw new ApiError(400, 'fio_token_missing', 'Token Fio není nastavený.');
        $day = Time::pragueToday();
        $response = wp_remote_get('https://fioapi.fio.cz/v1/rest/periods/' . rawurlencode($token) . "/{$day}/{$day}/transactions.json", ['timeout' => 20]);
        if (is_wp_error($response)) return ['ok' => false, 'message' => 'Fio API není dostupné – zkuste to později.']; // bez detailu – URL obsahuje token
        $status = (int) wp_remote_retrieve_response_code($response);
        if ($status === 409) return ['ok' => false, 'message' => 'Fio povoluje jeden dotaz za 30 sekund na token (platby se právě stahují) – zkuste to za chvíli.'];
        if ($status < 200 || $status >= 300) return ['ok' => false, 'message' => "Fio token odmítlo (HTTP {$status}) – zkontrolujte, že je platný a má oprávnění jen pro čtení."];
        $info = json_decode(wp_remote_retrieve_body($response), true)['accountStatement']['info'] ?? [];
        $account = !empty($info['accountId']) ? $info['accountId'] . '/' . ($info['bankId'] ?? '') : '';
        if ($account === '') return ['ok' => true, 'account' => '', 'matchesAccount' => null, 'message' => 'Token funguje.'];
        $same = fn(array $payment) => self::core($info['accountId']) === self::core($payment['accountNumber'] ?? '') && (string) ($info['bankId'] ?? '') === (string) ($payment['bankCode'] ?? '');
        if ($same($config['payment'])) return ['ok' => true, 'account' => $account, 'matchesAccount' => true, 'message' => "Token funguje – účet {$account}."];
        $where = $testConfig ? 'provozní Bankovní spojení (mimo testovací režim)' : 'Bankovní spojení';
        $prod = self::accountUnset($config['payment']) ? "{$where} zatím nemá vyplněný účet" : "{$where} má účet {$config['payment']['accountNumber']}/{$config['payment']['bankCode']}";
        if ($testConfig && $same($testConfig['payment'])) {
            return ['ok' => true, 'account' => $account, 'matchesAccount' => true, 'warning' => true, 'message' => "Token funguje – účet {$account} odpovídá tomuto (testovacímu) nastavení, ale {$prod}. Platby z banky stahuje provoz: po vypnutí testovacího režimu nastavte stejný účet i tam (nebo ho přeneste přes Admin → Import/Export)."];
        }
        $here = $testConfig ? 'tady je ' . (self::accountUnset($testConfig['payment']) ? 'účet nevyplněný' : "{$testConfig['payment']['accountNumber']}/{$testConfig['payment']['bankCode']}") . ' a ' : '';
        return ['ok' => true, 'account' => $account, 'matchesAccount' => false, 'message' => "Token funguje, ale patří účtu {$account} – {$here}{$prod}."];
    }
}
