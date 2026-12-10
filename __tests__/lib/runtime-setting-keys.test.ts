import { describe, it, expect, vi } from 'vitest';
import { isRuntimeSettingKey, RUNTIME_SETTING_KEYS } from '@/lib/runtime-setting-keys';
import { TAB_CONFIG_KEYS } from '@/app/admin/settings/tabs/dirty';

// Modules that own two of the keys, loaded only for their constants.
vi.mock('@/lib/db', () => ({ prisma: {} }));
vi.mock('@/lib/notifications', () => ({ SystemNotifier: { sendAlert: vi.fn() } }));
vi.mock('@/lib/pages/remove-pages-core', () => ({ removePagesFromIssue: vi.fn() }));
vi.mock('@/lib/metadata/metadata-cache', () => ({ getCachedResponse: vi.fn(), putCachedResponse: vi.fn() }));

describe('runtime setting keys: what a Settings Save never writes', () => {
    it('lists no key an admin edits, or Settings would silently stop saving it', () => {
        const owned = Object.values(TAB_CONFIG_KEYS).flat();
        expect(owned.length).toBeGreaterThan(50);
        for (const key of owned) expect(isRuntimeSettingKey(key), key).toBe(false);
        // Written through the same route by the wizard, the Jobs, Logs and Email Templates pages and the
        // first-steps banner.
        for (const key of ['setup_complete', 'first_run_completed', 'hide_first_steps_banner', 'system_log_level',
            'metadata_sync_schedule', 'backup_sync_day', 'email_template_welcome', 'prowlarr_manga_categories']) {
            expect(isRuntimeSettingKey(key), key).toBe(false);
        }
    });

    it("covers the app's own rows: flags, counters, caches, job markers and the encryption key", () => {
        for (const key of ['metron_rate_status', 'getcomics_rate_limit_time', 'hoster_rate_limit_time', 'hoster_rate_limit_hoster',
            'cloudflare_block_time', 'solver_unresponsive_time', 'cv_api_usage', 'metron_api_usage', 'system_health_cache',
            'last_backup_sync', 'last_page_sweep_result', 'DATABASE_ENCRYPTION_KEY']) {
            expect(isRuntimeSettingKey(key), key).toBe(true);
        }
    });

    it('spells two keys the way their modules do', async () => {
        const { METRON_RATE_STATUS_KEY } = await import('@/lib/metron/client');
        const { PAGE_SWEEP_CANCEL_KEY } = await import('@/lib/pages/page-sweep');
        expect(RUNTIME_SETTING_KEYS.has(METRON_RATE_STATUS_KEY)).toBe(true);
        expect(RUNTIME_SETTING_KEYS.has(PAGE_SWEEP_CANCEL_KEY)).toBe(true);
    });
});
