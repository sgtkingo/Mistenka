<?php
// Stránka v administraci WordPressu (Nastavení → Místenka):
//   Průvodce – adresa aplikace (uloží se do wp_options, ověří se), pravidla .htaccess, cron hostingu, první admin;
//   Stav     – přehled instalace (konfigurace, platby, e-maily, mapa, vývojový režim).
// Po aktivaci pluginu se průvodce otevře sám (Plugin::activationRedirect).
// Vše ostatní (organizace, revíry, e-maily, role) se spravuje v manažerském portálu aplikace.
namespace Mistenka;

defined('ABSPATH') || exit;

final class Admin
{
    private const PAGE = 'mistenka';
    private const CRON_FRESH = 15 * MINUTE_IN_SECONDS; // cron hostingu běží každou minutu – po 15 minutách bez běhu varovat

    public static function menu(): void
    {
        add_options_page('Místenka', 'Místenka', 'manage_options', self::PAGE, [self::class, 'page']);
    }

    // Upozornění na Pluginech a Nástěnce, dokud není nastavená adresa aplikace (např. obecný balíček se vzorovou adresou).
    public static function pluginsNotice(): void
    {
        $screen = function_exists('get_current_screen') ? get_current_screen() : null;
        if (!$screen || !in_array($screen->id, ['plugins', 'dashboard'], true) || !current_user_can('manage_options')) return;
        if (!TestMode::answered()) echo '<div class="notice notice-warning"><p><b>Místenka:</b> je tento web ostrý, nebo testovací? Odpovězte v <a href="' . esc_url(self::url('stav')) . '">Nastavení → Místenka</a>.</p></div>';
        if (!Plugin::appUrlNeedsSetup()) return;
        echo '<div class="notice notice-warning"><p><b>Místenka:</b> dokončete nastavení – zadejte nebo potvrďte adresu aplikace v <a href="' . esc_url(self::url('pruvodce')) . '">průvodci</a>.</p></div>';
    }

    private static function url(string $tab): string
    {
        return admin_url('options-general.php?page=' . self::PAGE . '&tab=' . $tab);
    }

    private static function row(string $label, string $valueHtml, ?bool $ok = null): string
    {
        return '<tr><th scope="row">' . esc_html($label) . '</th><td>' . self::mark($ok) . $valueHtml . '</td></tr>';
    }

    private static function mark(?bool $ok): string
    {
        return $ok === null ? '' : ($ok ? '<span style="color:#1b7a43">✔</span> ' : '<span style="color:#b42318">✘</span> ');
    }

    private static function notice(string $type, string $html): string
    {
        return '<div class="notice notice-' . $type . '"><p>' . $html . '</p></div>';
    }

    private static function stepStart(int $n, string $title, bool $done): void
    {
        $color = $done ? '#1b7a43' : '#2271b1';
        echo '<div style="background:#fff;border:1px solid #c3c4c7;border-left:4px solid ' . $color . ';padding:4px 16px 12px;margin:0 0 14px;max-width:900px">';
        echo '<h2 style="display:flex;gap:10px;align-items:center"><span style="display:inline-flex;width:26px;height:26px;border-radius:50%;background:' . $color . ';color:#fff;font-size:14px;align-items:center;justify-content:center">' . ($done ? '✔' : $n) . '</span>' . esc_html($title) . '</h2>';
    }

    private static function stepEnd(): void
    {
        echo '</div>';
    }

    public static function page(): void
    {
        if (!current_user_can('manage_options')) return;
        $notice = '';
        $setupLink = null;
        $typedUrl = null; // po chybě zůstane v poli, co uživatel zadal

        // Akce se zpracují před App::get() – instance si adresu aplikace načte při vytvoření.
        if (isset($_POST['mistenka_app_url_save']) && check_admin_referer('mistenka_admin')) {
            $error = null;
            $typed = sanitize_text_field(wp_unslash($_POST['mistenka_app_url'] ?? ''));
            $url = Plugin::normalizeAppUrl($typed, $error);
            if ($url === null) {
                $typedUrl = $typed;
                $notice = self::notice('error', esc_html($error));
            } else {
                $check = Plugin::saveAppUrl($url);
                $notice = self::notice($check['ok'] ? 'success' : 'warning', 'Adresa <b>' . esc_html($url) . '</b> uložena. ' . esc_html($check['message']));
            }
        }
        if (isset($_POST['mistenka_app_url_verify']) && check_admin_referer('mistenka_admin')) {
            $check = Plugin::verifyAppUrl(Plugin::appUrl());
            $notice = self::notice($check['ok'] ? 'success' : 'warning', esc_html($check['message']));
        }
        if (isset($_POST['mistenka_site_kind']) && check_admin_referer('mistenka_admin')) {
            try {
                TestMode::answer($_POST['mistenka_site_kind'] === 'test');
                $notice = self::notice('success', $_POST['mistenka_site_kind'] === 'test' ? 'Testovací režim zapnut – web běží nad testovací databází (kopie nastavení a účtů správců z provozu).' : 'Uloženo: ostrý web.');
            } catch (ApiError $e) {
                $notice = self::notice('error', esc_html($e->getMessage()));
            }
        }
        if (isset($_POST['mistenka_test_off']) && check_admin_referer('mistenka_admin')) {
            TestMode::set(null, ['enabled' => false]); // nouzové vypnutí (např. když se admin v testu nepřihlásí)
            $notice = self::notice('success', 'Testovací režim vypnut – web běží nad provozní databází.');
        }
        // Nastavení webu (náhrada konstant ve wp-config.php): klíč pro cron, zákaz testovacího režimu, data při
        // smazání pluginu, přešifrování tajných údajů na klíč v datové složce.
        if (isset($_POST['mistenka_cron_key']) && check_admin_referer('mistenka_admin')) {
            if (Env::cronKeySource() === 'constant') {
                $notice = self::notice('warning', 'Klíč pro cron je ve wp-config.php (MISTENKA_CRON_KEY) – tady ho nejde změnit.');
            } elseif ($_POST['mistenka_cron_key'] === 'remove') {
                delete_option(Env::CRON_KEY_OPTION);
                $notice = self::notice('success', 'Klíč pro cron smazán – volání přes URL přestalo fungovat, PHP cron běží dál.');
            } else {
                Env::newCronKey();
                $notice = self::notice('success', 'Vygenerován nový klíč pro cron – příkaz s ním je v kroku 3 průvodce. Předchozí klíč přestal platit.');
            }
        }
        if (isset($_POST['mistenka_test_lock']) && check_admin_referer('mistenka_admin') && !TestMode::lockedByConstant()) {
            $lock = $_POST['mistenka_test_lock'] === '1';
            try {
                if ($lock && TestMode::state()['enabled']) TestMode::set(null, ['enabled' => false]);
                update_option(Env::TEST_LOCK_OPTION, $lock ? 1 : 0, false);
                $notice = self::notice('success', $lock ? 'Testovací režim je na tomto webu zakázaný – admini Místenky ho v portálu nezapnou.' : 'Testovací režim je povolený – admin Místenky ho může zapnout v portálu (Admin → Testování).');
            } catch (ApiError $e) {
                $notice = self::notice('error', esc_html($e->getMessage()));
            }
        }
        if (isset($_POST['mistenka_delete_data']) && check_admin_referer('mistenka_admin')) {
            update_option(Env::DELETE_DATA_OPTION, $_POST['mistenka_delete_data'] === '1' ? 1 : 0, false);
            $notice = self::notice('success', $_POST['mistenka_delete_data'] === '1' ? 'Při smazání pluginu se smažou i data Místenky (zálohy v datové složce zůstanou).' : 'Při smazání pluginu data Místenky zůstanou.');
        }
        if (isset($_POST['mistenka_secret_move']) && check_admin_referer('mistenka_admin')) {
            $result = Security::moveToFileKey();
            $notice = self::notice($result['unreadable'] ? 'warning' : 'success', 'Přešifrováno: ' . (int) $result['done'] . ' údajů na klíč v datové složce. Konstantu <code>MISTENKA_SECRET_KEY</code> teď můžete z wp-config.php smazat.'
                . ($result['unreadable'] ? ' <b>' . (int) $result['unreadable'] . ' údajů nešlo přečíst</b> (zašifrované jiným klíčem) – zadejte je v portálu znovu (token Fio / GitHub, hesla SMTP účtů).' : ''));
        }
        if (isset($_POST['mistenka_htaccess']) && check_admin_referer('mistenka_admin')) {
            $notice = Plugin::writeHtaccess()
                ? self::notice('success', 'Pravidla .htaccess zapsána.')
                : self::notice('error', 'Soubor .htaccess nelze zapsat – vložte pravidla ručně na jeho začátek (viz níže).');
        }

        $app = null;
        $appError = null;
        try {
            $app = App::get();
        } catch (\Throwable $e) {
            $appError = $e->getMessage();
        }
        // Volitelný krok: napojení hlášení chyb na GitHub (stejné uložení jako v portálu – token zašifrovaný v databázi).
        if ($app && isset($_POST['mistenka_github_save']) && check_admin_referer('mistenka_admin')) {
            $wpUser = wp_get_current_user();
            try {
                GithubToken::set(['id' => null, 'first_name' => $wpUser->display_name . ' (WordPress)', 'last_name' => '', 'email' => $wpUser->user_email], [
                    'repo' => sanitize_text_field(wp_unslash($_POST['mistenka_github_repo'] ?? '')),
                    'token' => trim((string) wp_unslash($_POST['mistenka_github_token'] ?? '')), // token se nesanitizuje (ověří ho regulární výraz)
                ]);
                $notice = self::notice('success', 'Napojení na GitHub uloženo – nahlášené chyby půjde v portálu převést na GitHub issue.');
            } catch (ApiError $e) {
                $notice = self::notice('error', esc_html($e->getMessage()));
            }
        }
        if ($app && isset($_POST['mistenka_setup']) && check_admin_referer('mistenka_admin')) {
            $setupLink = $app->accounts->createSetupToken();
            if (!$setupLink) $notice = self::notice('warning', 'Admin Místenky už existuje.');
        }

        $appUrl = Plugin::appUrl();
        $htaccess = Plugin::htaccessStatus();
        $cronAt = (int) get_option(Plugin::CRON_OPTION, 0);
        $done = [
            'url' => !Plugin::appUrlNeedsSetup(),
            'htaccess' => in_array($htaccess, ['ok', 'not_needed'], true),
            'cron' => $cronAt > 0 && time() - $cronAt < self::CRON_FRESH,
            'admin' => $app && !$app->accounts->setupNeeded(),
        ];
        $allDone = !in_array(false, $done, true);
        $tab = sanitize_key($_GET['tab'] ?? '');
        if (!in_array($tab, ['pruvodce', 'stav'], true)) $tab = $allDone ? 'stav' : 'pruvodce';
        ?>
        <div class="wrap">
            <h1>Místenka</h1>
            <?php echo $notice; // phpcs:ignore -- sestaveno výše s escapováním ?>
            <?php if ($appError) : ?>
                <div class="notice notice-error"><p><b>Aplikace se nenačetla:</b> <?php echo esc_html($appError); ?></p></div>
            <?php endif; ?>
            <?php if (!TestMode::answered()) : ?>
                <div class="notice notice-warning" style="padding:10px 12px">
                    <p><b>Je tento web ostrý, nebo testovací?</b> Místenka už nemá zvláštní balíček s falešnou bankou – testovací web zapne <b>testovací režim</b> (oddělená testovací databáze, simulované nebo ostré platby; přepíná ho pak admin v portálu, Admin → Testování).</p>
                    <form method="post" style="display:flex;gap:8px;flex-wrap:wrap">
                        <?php wp_nonce_field('mistenka_admin'); ?>
                        <button class="button button-primary" name="mistenka_site_kind" value="production">Ostrý web</button>
                        <button class="button" name="mistenka_site_kind" value="test"<?php echo TestMode::locked() ? ' disabled' : ''; ?>>Testovací web – zapnout testovací režim</button>
                    </form>
                </div>
            <?php endif; ?>
            <nav class="nav-tab-wrapper" style="margin-bottom:16px">
                <a href="<?php echo esc_url(self::url('pruvodce')); ?>" class="nav-tab<?php echo $tab === 'pruvodce' ? ' nav-tab-active' : ''; ?>">Průvodce nastavením<?php echo $allDone ? '' : ' (' . count(array_filter($done)) . '/' . count($done) . ')'; ?></a>
                <a href="<?php echo esc_url(self::url('stav')); ?>" class="nav-tab<?php echo $tab === 'stav' ? ' nav-tab-active' : ''; ?>">Stav</a>
            </nav>
            <?php
            if ($tab === 'pruvodce') self::wizard($app, $appUrl, $htaccess, $cronAt, $done, $allDone, $setupLink, $typedUrl);
            else self::status($app, $appUrl, $htaccess);
            ?>
        </div>
        <?php
    }

    private static function wizard(?App $app, string $appUrl, string $htaccess, int $cronAt, array $done, bool $allDone, ?array $setupLink, ?string $typedUrl): void
    {
        $source = Plugin::appUrlSource();
        $check = Plugin::lastAppUrlCheck();
        $cronUrl = $appUrl . '/?rest_route=/' . App::NS . '/jobs/run';
        if ($allDone) {
            echo self::notice('success', 'Instalace je nastavená. Organizaci, revíry, e-maily a role spravujete v <a href="' . esc_url($appUrl . '/manage.html') . '" target="_blank">manažerském portálu</a>.'); // phpcs:ignore
        } else {
            echo '<p>Aplikace běží na vlastní subdoméně (například <code>mistenka.vasemo.cz</code>), která míří do složky tohoto WordPressu. Projděte kroky níže; organizaci, revíry a e-maily pak nastavíte v manažerském portálu.</p>';
        }

        // 1. Adresa aplikace
        self::stepStart(1, 'Adresa aplikace', $done['url']);
        echo '<p>Subdoménu nejdřív založte v administraci hostingu tak, aby mířila do složky tohoto WordPressu, a zapněte pro ni HTTPS. Na adrese se pak místo webu zobrazí Místenka; používá se i v odkazech v e-mailech.</p>';
        if ($source === 'constant') {
            echo '<p>' . self::mark(true) . 'Adresa <a href="' . esc_url($appUrl . '/') . '" target="_blank"><b>' . esc_html($appUrl) . '</b></a> je pevně nastavená ve <code>wp-config.php</code> (<code>MISTENKA_APP_URL</code>). Pro změnu v průvodci konstantu odstraňte.</p>';
        } else {
            $value = $typedUrl ?? ($source === 'option' ? $appUrl : Plugin::suggestAppUrl());
            ?>
            <form method="post">
                <?php wp_nonce_field('mistenka_admin'); ?>
                <p>
                    <input type="text" name="mistenka_app_url" class="regular-text code" value="<?php echo esc_attr($value); ?>" placeholder="https://mistenka.vasemo.cz" spellcheck="false">
                    <button class="button button-primary" name="mistenka_app_url_save" value="1">Uložit a ověřit</button>
                </p>
            </form>
            <?php
            if ($source === 'config') echo '<p class="description">Teď se používá adresa z konfigurace pluginu: <code>' . esc_html($appUrl) . '</code>' . (str_ends_with(strtolower((string) wp_parse_url($appUrl, PHP_URL_HOST)), 'example.cz') ? ' – je to vzorová adresa, zadejte vlastní.' : ($done['url'] ? '. Uložením ji pevně nastavíte pro tuto instalaci.' : '. Potvrďte ji uložením – ověří se, že patří tomuto webu (ZIP může nést adresu jiné instalace, např. produkce na testovacím webu).')) . '</p>';
            if ($source === 'site') echo '<p class="description">Adresa zatím není nastavená – používá se adresa webu.</p>';
        }
        if ($source !== 'constant' && Plugin::sameHostAsSite($appUrl) && $source !== 'site') {
            echo '<p style="color:#b42318">Adresa je stejná jako adresa webu – Místenka převezme jeho úvodní stránku. Hodí se jen pro WordPress vyhrazený Místence.</p>';
        }
        if ($check) {
            echo '<p>' . self::mark($check['ok']) . esc_html($check['message']) . ' <span class="description">(ověřeno ' . esc_html(human_time_diff($check['at'])) . ' zpět)</span></p>';
        }
        if ($done['url']) {
            echo '<form method="post">';
            wp_nonce_field('mistenka_admin');
            echo '<p><button class="button" name="mistenka_app_url_verify" value="1">Ověřit znovu</button> <a class="button" href="' . esc_url($appUrl . '/') . '" target="_blank">Otevřít aplikaci</a></p></form>';
        }
        self::stepEnd();

        // 2. Pravidla .htaccess
        self::stepStart(2, 'Pravidla .htaccess', $done['htaccess']);
        $labels = ['not_needed' => 'nejsou potřeba (frontend leží mimo složku webu, soubory servíruje WordPress)', 'ok' => 'zapsaná a aktuální', 'outdated' => 'zastaralá – zapište je znovu', 'absent' => 'chybí', 'missing' => 'soubor .htaccess neexistuje'];
        echo '<p>Na subdoméně aplikace servíruje Apache stránky a skripty přímo ze složky pluginu (rychlejší). Bez pravidel aplikace funguje také, jen pomaleji.</p>';
        echo '<p>' . self::mark($done['htaccess']) . 'Stav: ' . esc_html($labels[$htaccess]) . '</p>';
        if ($htaccess !== 'not_needed') {
            echo '<form method="post">';
            wp_nonce_field('mistenka_admin');
            echo '<p><button class="button' . ($done['htaccess'] ? '' : ' button-primary') . '" name="mistenka_htaccess" value="1">Zapsat pravidla .htaccess</button></p></form>';
            echo '<details><summary>Pravidla pro ruční vložení</summary><p class="description">Na začátek souboru <code>' . esc_html(ABSPATH . '.htaccess') . '</code>.</p>';
            echo '<pre style="background:#f6f7f7;padding:12px;border:1px solid #ccd0d4;overflow:auto">' . esc_html(implode("\n", Plugin::htaccessLines())) . '</pre></details>';
        }
        self::stepEnd();

        // 3. Cron hostingu
        self::stepStart(3, 'Plánované úlohy (cron hostingu)', $done['cron']);
        echo '<p>Platby, připomínky, uzávěrky, zálohy a e-maily zpracovává úloha, kterou má cron hostingu spouštět <b>každou minutu</b>.</p>';
        echo '<p><b>PHP cron</b> (doporučeno, bez klíče – skript nejde spustit z webu), PHP soubor:</p>';
        echo '<pre style="background:#f6f7f7;padding:12px;border:1px solid #ccd0d4;overflow:auto">' . esc_html(MISTENKA_DIR . 'cron.php') . '</pre>';
        $cronKeySource = Env::cronKeySource();
        echo '<p><b>Nebo příkaz</b> (když hosting umí jen zavolat adresu – POST s klíčem v hlavičce):</p>';
        if ($cronKeySource !== '') {
            echo '<pre style="background:#f6f7f7;padding:12px;border:1px solid #ccd0d4;overflow:auto">curl -fsS -X POST -H "X-Mistenka-Cron-Key: ' . esc_html($cronKeySource === 'constant' ? '<MISTENKA_CRON_KEY z wp-config.php>' : Env::cronKey()) . '" "' . esc_html($cronUrl) . '"</pre>';
            if ($cronKeySource === 'option') {
                echo '<form method="post" style="display:flex;gap:8px;flex-wrap:wrap">';
                wp_nonce_field('mistenka_admin');
                echo '<button class="button" name="mistenka_cron_key" value="new" onclick="return confirm(\'Vygenerovat nový klíč? Předchozí přestane platit – příkaz v cronu hostingu bude potřeba upravit.\')">Vygenerovat nový klíč</button>';
                echo '<button class="button-link" name="mistenka_cron_key" value="remove" onclick="return confirm(\'Smazat klíč? Volání přes URL přestane fungovat.\')">Smazat klíč</button></form>';
            } else {
                echo '<p class="description">Klíč je ve wp-config.php (<code>MISTENKA_CRON_KEY</code>).</p>';
            }
        } else {
            echo '<form method="post">';
            wp_nonce_field('mistenka_admin');
            echo '<p><button class="button" name="mistenka_cron_key" value="new">Vygenerovat klíč pro příkaz</button> <span class="description">PHP cron klíč nepotřebuje.</span></p></form>';
        }
        if ($cronAt > 0) echo '<p>' . self::mark($done['cron']) . 'Poslední běh z cronu hostingu: před ' . esc_html(human_time_diff($cronAt)) . ($done['cron'] ? '' : ' – cron neběží pravidelně, zkontrolujte jeho nastavení.') . '</p>';
        else echo '<p>' . self::mark(false) . 'Cron hostingu zatím neběžel. Po nastavení stránku obnovte.</p>';
        echo '<p class="description">Jako záloha běží úlohy i přes WP-cron každých 5 minut (jen když web někdo navštíví).</p>';
        self::stepEnd();

        // 4. První admin
        self::stepStart(4, 'První admin Místenky', $done['admin']);
        if (!$app) {
            echo '<p>' . self::mark(false) . 'Aplikace se nenačetla – viz chyba nahoře.</p>';
        } elseif ($done['admin']) {
            echo '<p>' . self::mark(true) . 'Admin existuje. Přihlášení: <a href="' . esc_url($appUrl . '/manage.html') . '" target="_blank">manažerský portál</a>.</p>';
        } else {
            echo '<p>Vygenerujte jednorázový odkaz na průvodce (platí 60 minut, jen jednou); admin vznikne rovnou s dvoufázovým ověřením.' . ($done['url'] ? '' : ' <b>Nejdřív nastavte adresu aplikace</b> – odkaz na ní vede.') . '</p>';
            if ($setupLink) {
                echo '<p><input type="text" class="large-text code" readonly value="' . esc_attr($setupLink['link']) . '" onclick="this.select()"></p>';
                echo '<p><a class="button button-primary" href="' . esc_url($setupLink['link']) . '" target="_blank">Otevřít průvodce</a></p>';
            } else {
                echo '<form method="post">';
                wp_nonce_field('mistenka_admin');
                echo '<p><button class="button button-primary" name="mistenka_setup" value="1">Vygenerovat odkaz</button></p></form>';
            }
        }
        self::stepEnd();

        // 5. GitHub (volitelné – nepočítá se do dokončení průvodce)
        $gh = $app ? GithubToken::status() : null;
        self::stepStart(5, 'Hlášení chyb na GitHub (volitelné)', (bool) ($gh['configured'] ?? false));
        echo '<p>Chyby nahlášené z webu (tlačítko s broukem) přijdou adminům e-mailem a jsou v portálu. S tokenem GitHubu z nich admin jedním tlačítkem založí issue v repozitáři projektu. Krok můžete přeskočit a nastavit později v portálu (<b>Admin → Hlášení chyb → Napojení na GitHub</b>).</p>';
        if (!$gh) {
            echo '<p>' . self::mark(false) . 'Aplikace se nenačetla – viz chyba nahoře.</p>';
        } elseif ($gh['source'] === 'env') {
            echo '<p>' . self::mark(true) . 'Token je ve <code>wp-config.php</code> (<code>MISTENKA_GITHUB_TOKEN</code>), repozitář <code>' . esc_html($gh['repo']) . '</code>.</p>';
        } else {
            if ($gh['configured']) echo '<p>' . self::mark(true) . 'Nastaveno: repozitář <code>' . esc_html($gh['repo']) . '</code>' . ($gh['updatedBy'] ? ' · ' . esc_html($gh['updatedBy']) : '') . '. Token se znovu nezobrazí; nový nahradí uložený.</p>';
            elseif ($gh['unreadable']) echo '<p>' . self::mark(false) . 'Uložený token nejde přečíst (změnil se šifrovací klíč) – zadejte ho znovu.</p>';
            ?>
            <form method="post">
                <?php wp_nonce_field('mistenka_admin'); ?>
                <p><label>Repozitář<br><input type="text" name="mistenka_github_repo" class="regular-text code" value="<?php echo esc_attr($gh['repo']); ?>" placeholder="<?php echo esc_attr(GithubToken::DEFAULT_REPO); ?>" spellcheck="false"<?php echo $gh['repoFromEnv'] ? ' disabled' : ''; ?>></label></p>
                <p><label>Token<br><input type="password" name="mistenka_github_token" class="regular-text code" autocomplete="off" spellcheck="false" placeholder="<?php echo $gh['hasToken'] ? 'nový token (prázdné = ponechat uložený)' : 'github_pat_…'; ?>"></label></p>
                <p class="description">Fine-grained token (GitHub → Settings → Developer settings → Fine-grained tokens) s přístupem jen k tomuto repozitáři a oprávněním <b>Issues: Read and write</b>. Uloží se zašifrovaný.</p>
                <p><button class="button<?php echo $gh['configured'] ? '' : ' button-primary'; ?>" name="mistenka_github_save" value="1">Uložit</button></p>
            </form>
            <?php
        }
        self::stepEnd();
    }

    private static function status(?App $app, string $appUrl, string $htaccess): void
    {
        $dataDir = Env::dataDir();
        $sources = ['constant' => 'konstanta MISTENKA_APP_URL ve wp-config.php', 'option' => 'nastaveno v průvodci', 'config' => 'z konfigurace pluginu (organization.appUrl)', 'site' => 'adresa webu – nastavte v průvodci'];
        echo '<p>Organizaci, revíry, e-mailové účty a role spravujete v <a href="' . esc_url($appUrl . '/manage.html') . '" target="_blank">manažerském portálu</a>.</p>';
        echo '<table class="form-table" role="presentation">';
        echo self::row('Adresa aplikace', '<a href="' . esc_url($appUrl . '/') . '" target="_blank">' . esc_html($appUrl) . '</a> <span class="description">(' . esc_html($sources[Plugin::appUrlSource()]) . ' · <a href="' . esc_url(self::url('pruvodce')) . '">změnit</a>)</span>', !Plugin::appUrlNeedsSetup());
        echo self::row('Verze', esc_html(MISTENKA_VERSION . ' · schéma ' . Db::SCHEMA_VERSION . ' · PHP ' . PHP_VERSION));
        echo self::row('Konfigurace', esc_html(Env::configFile()), is_readable(Env::configFile()));
        echo self::row('Datová složka (zálohy)', esc_html($dataDir), is_dir($dataDir) && is_writable($dataDir));
        $fio = $app && $app->config['payment']['provider'] === 'fio';
        // Falešná banka mimo vývojový režim = kdokoli může „zaplatit“ místenku přes /dev/payments.
        $fioSource = ['env' => 'token ve wp-config.php', 'portal' => 'token zadaný v portálu'][FioToken::status()['source'] ?? ''] ?? '';
        echo self::row('Platby', $app ? esc_html($fio ? 'Fio API' . (FioToken::token() !== '' ? " ({$fioSource})" : ' – chybí token: zadejte ho v portálu (Bankovní spojení → Párování s bankou), nebo MISTENKA_FIO_TOKEN ve wp-config.php') : 'falešná banka – jen pro vývoj, platby jde simulovat!') : '—', $app ? ($fio ? FioToken::token() !== '' : Env::dev()) : null);
        $gh = $app ? GithubToken::status() : null;
        echo self::row('Hlášení chyb → GitHub', $gh ? ($gh['configured'] ? 'napojeno na <code>' . esc_html($gh['repo']) . '</code>' . ($gh['source'] === 'env' ? ' (wp-config.php)' : ' (portál)') : ($gh['unreadable'] ? 'token nejde přečíst – zadejte ho znovu' : 'nenapojeno (volitelné – <a href="' . esc_url(self::url('pruvodce')) . '">průvodce</a> nebo portál)')) : '—', $gh ? ($gh['configured'] ? true : ($gh['unreadable'] ? false : null)) : null);
        $map = $app ? MapTiles::status() : null;
        echo self::row('Podklad mapy revíru', !$map ? '—' : ($map['provider'] === 'mapy' ? 'Mapy.com (' . ($map['source'] === 'env' ? 'MISTENKA_MAPY_API_KEY ve wp-config.php' : 'klíč z portálu') . ')' : 'OpenStreetMap – klíč Mapy.com zadá admin v portálu (Mapy revírů → Podklad mapy)'), $map && $map['provider'] === 'mapy' ? true : null);
        $cronSource = Env::cronKeySource();
        echo self::row('Klíč pro cron', ['constant' => 'nastaven (MISTENKA_CRON_KEY ve wp-config.php)', 'option' => 'vygenerovaný ve wp-admin – příkaz je v <a href="' . esc_url(self::url('pruvodce')) . '">průvodci</a> (krok 3)', '' => 'není potřeba (PHP cron); pro volání přes URL ho vygenerujte v <a href="' . esc_url(self::url('pruvodce')) . '">průvodci</a> (krok 3)'][$cronSource], $cronSource !== '' ? true : null);
        $secretSource = Env::secretKeySource();
        $secretForm = '<form method="post" style="margin-top:6px">' . wp_nonce_field('mistenka_admin', '_wpnonce', true, false) . '<button class="button" name="mistenka_secret_move" value="1" onclick="return confirm(\'Přešifrovat tokeny Fio a GitHub a hesla SMTP účtů na klíč v datové složce? Konstantu MISTENKA_SECRET_KEY pak půjde z wp-config.php smazat.\')">Přešifrovat na klíč v datové složce</button></form>';
        echo self::row('Šifrovací klíč', [
            'file' => 'soubor <code>secret.key</code> v datové složce (tokeny Fio a GitHub, hesla SMTP účtů)',
            'constant' => 'konstanta <code>MISTENKA_SECRET_KEY</code> ve wp-config.php. Přešifrováním na klíč v datové složce ji už nebudete potřebovat.' . $secretForm,
            'file_with_constant' => 'soubor <code>secret.key</code> v datové složce – údaje jsou přešifrované, konstantu <code>MISTENKA_SECRET_KEY</code> můžete z wp-config.php smazat. <span class="description">Zálohy starší než přešifrování mají údaje zašifrované starým klíčem – po jejich obnově bez konstanty by bylo potřeba tokeny a hesla SMTP zadat znovu.</span>',
        ][$secretSource], $secretSource === 'constant' ? null : true);
        $cronAt = (int) get_option(Plugin::CRON_OPTION, 0);
        echo self::row('Cron hostingu', $cronAt ? 'poslední běh před ' . esc_html(human_time_diff($cronAt)) : 'zatím neběžel', $cronAt > 0 && time() - $cronAt < self::CRON_FRESH);
        $missing = Mailer::missing();
        echo self::row('Odesílání e-mailů', esc_html((Env::mailTransport() === 'file' ? 'jen do datové složky (MISTENKA_MAIL_TRANSPORT = file)' : 'vlastní SMTP klient přes účty z portálu (Admin → Emailoví klienti)') . ($missing ? ' – nenastaveno: chybí odesílatelé nebo příjemci upozornění' : ' – nastaveno')), !$missing);
        echo self::row('Spuštění služby', Db::serviceLaunched() ? 'spuštěno' : 'zatím ne – rybáři vidí uzavřenou sezonu; službu spustí otevření první sezony v portálu (po nastavení e-mailů)', Db::serviceLaunched());
        $tm = TestMode::state();
        $lockForm = fn(string $value, string $label, string $confirm) => '<form method="post" style="display:inline-block;margin:6px 8px 0 0">' . wp_nonce_field('mistenka_admin', '_wpnonce', true, false) . '<button class="button" name="mistenka_test_lock" value="' . $value . '" onclick="return confirm(\'' . $confirm . '\')">' . $label . '</button></form>';
        if (TestMode::lockedByConstant()) {
            $tmText = TestMode::locked() ? 'zakázaný na tomto webu (MISTENKA_TEST_MODE ve wp-config.php)' : 'povolený konstantou MISTENKA_TEST_MODE ve wp-config.php';
        } elseif (TestMode::locked()) {
            $tmText = 'zakázaný na tomto webu – admini Místenky ho v portálu nezapnou.<br>' . $lockForm('0', 'Povolit testovací režim', 'Povolit testovací režim? Admin Místenky ho pak může zapnout v portálu.');
        } else {
            $tmText = ($tm['enabled'] ? '<b>zapnutý</b> – web běží nad testovací databází, platby v testu: ' . ($tm['payments'] === 'fio' ? 'ostré přes Fio' : 'simulované') : 'vypnutý')
                . ' <span class="description">(přepíná admin v portálu: Admin → Testování; na ostrém webu ho tady zakažte)</span><br>'
                . $lockForm('1', $tm['enabled'] ? 'Vypnout a zakázat na tomto webu' : 'Zakázat na tomto webu', 'Zakázat testovací režim na tomto webu? Admini Místenky ho pak v portálu nezapnou; povolit ho jde jen tady.');
        }
        if ($tm['enabled']) $tmText .= '<form method="post" style="display:inline-block;margin-top:6px">' . wp_nonce_field('mistenka_admin', '_wpnonce', true, false) . '<button class="button" name="mistenka_test_off" value="1" onclick="return confirm(\'Vypnout testovací režim? Web se vrátí na provozní databázi.\')">Vypnout testovací režim</button></form>';
        echo self::row('Testovací režim', $tmText, $tm['enabled'] ? false : null);
        $deleteForm = fn(string $value, string $label, string $confirm) => '<form method="post" style="margin-top:6px">' . wp_nonce_field('mistenka_admin', '_wpnonce', true, false) . '<button class="button" name="mistenka_delete_data" value="' . $value . '" onclick="return confirm(\'' . $confirm . '\')">' . $label . '</button></form>';
        if (defined('MISTENKA_UNINSTALL_DELETE_DATA')) $deleteText = (Env::deleteDataOnUninstall() ? '<b>smažou se</b>' : 'zachovají se') . ' (MISTENKA_UNINSTALL_DELETE_DATA ve wp-config.php)';
        elseif (Env::deleteDataOnUninstall()) $deleteText = '<b>smažou se</b> všechna data Místenky (místenky, platby, účty); zálohy v datové složce zůstanou.' . $deleteForm('0', 'Data zachovat', 'Při smazání pluginu data zachovat?');
        else $deleteText = 'zachovají se (místenky podléhají evidenci a účetním lhůtám); deaktivace ani smazání pluginu data nemaže.' . $deleteForm('1', 'Při smazání pluginu smazat i data', 'Opravdu při smazání pluginu smazat všechna data Místenky (místenky, platby, účty)? Nejde to vrátit – zálohy v datové složce zůstanou.');
        echo self::row('Data při smazání pluginu', $deleteText, Env::deleteDataOnUninstall() ? false : null);
        echo self::row('Vývojový režim', Env::dev() ? '<b>zapnutý</b> (MISTENKA_DEV) – jen pro testovací web!' : 'vypnutý', !Env::dev());
        $labels = ['not_needed' => 'nepoužívají se (frontend mimo složku webu)', 'ok' => 'v pořádku', 'outdated' => 'zastaralá – zapište znovu v průvodci', 'absent' => 'chybí – zapište v průvodci', 'missing' => 'soubor .htaccess neexistuje'];
        echo self::row('Pravidla .htaccess', esc_html($labels[$htaccess]), in_array($htaccess, ['ok', 'not_needed'], true));
        echo '</table>';
    }
}
