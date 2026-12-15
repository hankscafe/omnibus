// SystemSetting rows the app writes on its own while it runs: rate-limit pauses and stamps, API usage
// counters, health and cache snapshots, ignore lists kept from other pages, and job markers.
//
// The Settings page loads every row and posts them all back on Save (api/admin/config). Before
// v1.4.12-beta.032 the POST rewrote each of these with the value it had when the page was opened:
// a Save could undo a Metron pause or a fresh rate-limit stamp, bring back a cleared one, or drop a
// download ignored in another tab meanwhile. The POST now never writes these from a Save; whatever
// writes them keeps them.
//
// Nothing an admin edits may be listed here: Settings would silently stop saving it
// (__tests__/lib/runtime-setting-keys.test.ts checks every key the Settings tabs own).
// (metron_rate_status and page_sweep_cancel are spelled out rather than imported: their modules pull
// in the Metron client and the page-removal job. The test checks them against those constants.)
import { RESTORE_WARNINGS_KEY } from '@/lib/restore-warnings';
import { SCHEDULE_SEED_KEY } from '@/lib/schedule-jitter';

export const RUNTIME_SETTING_KEYS = new Set<string>([
    // Rate limits and blocks (Node's markSystemFlag / noteHosterLimit, the engine's flag writers).
    'metron_rate_status',
    'cv_rate_limit_time',
    'metron_rate_limit_time',
    'getcomics_rate_limit_time',
    'hoster_rate_limit_time',
    'hoster_rate_limit_hoster',
    'cloudflare_block_time',
    'solver_unresponsive_time',
    // beta.035: a download service's pause (service-pause.ts and the engine's service_pause.rs).
    'download_pause_getcomics',
    'download_pause_pixeldrain',
    'download_pause_mega',
    // beta.039: AniList's lookups pause after a 429 (anilist-manga.ts and the engine's manga_detector.rs).
    'lookup_pause_anilist',
    // beta.045: MangaUpdates' lookups pause after a 429 or a 5xx (mangaupdates.ts).
    'lookup_pause_mangaupdates',
    // beta.046: how many undecided manga titles were looked up today (manga-verdict-fill.ts).
    'manga_verdict_fill_day',
    // API usage counters (Node and the engine).
    'cv_api_usage',
    'metron_api_usage',
    // Health, cache and other snapshots.
    'system_health_cache',
    'is_disk_full',
    'discover_cache_new',
    'discover_cache_popular',
    'discover_cache_for_you',
    'storage_deep_dive_cache',
    'duplicate_alert_signature',
    // Kept by other pages and jobs.
    'ignored_downloads',
    'ignored_orphans',
    'page_sweep_cancel',
    RESTORE_WARNINGS_KEY,
    SCHEDULE_SEED_KEY,
]);

// Never sent to the browser and never written from it: the key that encrypts stored credentials.
// It sat in the Settings page's GET reply in the clear and went back with every Save.
export const SERVER_ONLY_SETTING_KEYS = new Set<string>(['DATABASE_ENCRYPTION_KEY']);

/** A row the Settings page's Save must not write: one the app keeps itself (including every job's
 *  `last_*` marker) or a server-only one. */
export function isRuntimeSettingKey(key: string): boolean {
    return RUNTIME_SETTING_KEYS.has(key) || SERVER_ONLY_SETTING_KEYS.has(key) || key.startsWith('last_');
}
