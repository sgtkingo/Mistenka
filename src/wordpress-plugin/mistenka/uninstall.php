<?php
// Smazání pluginu v administraci. Data (místenky, platby, účty) se mažou jen tehdy, když to administrátor zapnul
// ve wp-admin (Místenka → Stav → Data při smazání pluginu), případně define('MISTENKA_UNINSTALL_DELETE_DATA', true)
// ve wp-config.php (má přednost) – místenky podléhají evidenci a účetním lhůtám. Zálohy v datové složce zůstávají vždy.
defined('WP_UNINSTALL_PLUGIN') || exit;

$mistenka_delete_data = defined('MISTENKA_UNINSTALL_DELETE_DATA') ? (bool) MISTENKA_UNINSTALL_DELETE_DATA : (bool) get_option('mistenka_uninstall_delete_data', false);

foreach (['mistenka_uninstall_delete_data', 'mistenka_cron_key', 'mistenka_test_mode_locked', 'mistenka_htaccess_version', 'mistenka_db_version', 'mistenka_dev_clock', 'mistenka_fake_bank_queue', 'mistenka_last_payment_sync', 'mistenka_app_url', 'mistenka_app_url_check', 'mistenka_last_hosting_cron', 'mistenka_test_mode', 'mistenka_test_db_version', 'mistenka_fake_bank_queue_test', 'mistenka_last_payment_sync_test'] as $option) delete_option($option);
wp_clear_scheduled_hook('mistenka_jobs');

if ($mistenka_delete_data) {
    define('MISTENKA_DIR', plugin_dir_path(__FILE__));
    require_once MISTENKA_DIR . 'includes/Util.php';
    require_once MISTENKA_DIR . 'includes/Db.php';
    Mistenka\Db::uninstall();
    Mistenka\Db::useTest(true); // testovací databáze
    Mistenka\Db::uninstall();
}
