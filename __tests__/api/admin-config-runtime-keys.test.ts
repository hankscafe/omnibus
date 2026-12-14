import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GET, POST } from '@/app/api/admin/config/route';
import { auditLog } from '../helpers/setup-global';

// v1.4.12-beta.032: the Settings page loads every SystemSetting row and posts them all back on Save.
// Rows the app keeps itself (rate-limit pauses and stamps, usage counters, caches, job markers) were
// rewritten with the values they had when the page opened - undoing a Metron pause or a fresh
// rate-limit stamp. And the key that encrypts stored credentials went to the browser in the clear.

const mocks = vi.hoisted(() => ({
    getServerSession: vi.fn(),
    settingFindUnique: vi.fn(),
    settingFindMany: vi.fn(),
    settingUpsert: vi.fn(),
    transaction: vi.fn(),
    syncSchedules: vi.fn(),
    mangaFilterSettings: vi.fn(),
    queueSyncs: vi.fn(),
}));
vi.mock('@/lib/discover-manga-filter', () => ({ mangaFilterSettings: mocks.mangaFilterSettings, queueSyncsIfMangaFilterChanged: mocks.queueSyncs }));

vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));

vi.mock('@/lib/db', () => {
    const none = { findMany: async () => [] };
    return {
        prisma: {
            systemSetting: { findUnique: mocks.settingFindUnique, findMany: mocks.settingFindMany },
            $transaction: mocks.transaction,
            library: none, downloadClient: none, hosterAccount: none, indexer: none,
            customHeader: none, searchAcronym: none, discordWebhook: none,
        }
    };
});

vi.mock('@/lib/queue', () => ({ syncSchedules: mocks.syncSchedules }));
vi.mock('@/lib/encryption', () => ({
    encryptSecret: vi.fn(async (v: string) => `enc:v2:${v}`),
    decryptSecret: vi.fn(async (v: string) => v),
}));
vi.mock('@/lib/annas-test', () => ({ testAnnasArchiveKey: vi.fn() }));

const mockReq = (body: any) => ({
    json: async () => body,
    url: 'http://localhost/api/admin/config',
    headers: new Headers({ 'content-type': 'application/json' }),
}) as unknown as Request;

const saved = () => Object.fromEntries(mocks.settingUpsert.mock.calls.map(([arg]: any[]) => [arg.where.key, arg.update.value]));

describe("Settings save leaves the app's own rows alone", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getServerSession.mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } });
        mocks.settingFindUnique.mockResolvedValue({ key: 'setup_complete', value: 'true' });
        mocks.transaction.mockImplementation(async (fn: any) => fn({ systemSetting: { upsert: mocks.settingUpsert } }));
        auditLog.mockResolvedValue(undefined);
        mocks.syncSchedules.mockResolvedValue(undefined);
    });

    // beta.044: a save hands the manga filter as it was and the rows it wrote to the Discover rebuild check.
    it('hands the manga filter before and after the save to the Discover rebuild check', async () => {
        mocks.mangaFilterSettings.mockResolvedValue({ discover_manga_filter_mode: 'SHOW_ALL' });
        mocks.queueSyncs.mockResolvedValue(true);

        const res = await POST(mockReq({ settings: { discover_manga_filter_mode: 'HIDE_ALL', setup_complete: 'true' } }));

        expect(res.status).toBe(200);
        expect(mocks.queueSyncs).toHaveBeenCalledWith({ discover_manga_filter_mode: 'SHOW_ALL' }, expect.arrayContaining([['discover_manga_filter_mode', 'HIDE_ALL']]));
    });

    it('writes the admin settings and skips every runtime row the page posted back', async () => {
        const res = await POST(mockReq({ settings: {
            // What the admin edits...
            download_retry_delay: '10',
            prowlarr_categories: '7030',
            setup_complete: 'true',
            // ...and what rode along from the page's load.
            metron_rate_status: '{"blockedUntil":0}',
            getcomics_rate_limit_time: '0',
            hoster_rate_limit_time: '0',
            cv_api_usage: '{}',
            system_health_cache: '{}',
            ignored_downloads: '[]',
            last_backup_sync: '1700000000000',
            DATABASE_ENCRYPTION_KEY: 'a-key-the-browser-should-never-have',
        } }));

        expect(res.status).toBe(200);
        expect(saved()).toEqual({ download_retry_delay: '10', prowlarr_categories: '7030', setup_complete: 'true' });
    });

    it('never sends the credential encryption key to the browser, but still sends the rest', async () => {
        mocks.settingFindMany.mockResolvedValue([
            { key: 'DATABASE_ENCRYPTION_KEY', value: 'f00dfeed' },
            { key: 'download_retry_delay', value: '5' },
            { key: 'last_backup_sync', value: '1700000000000' },
        ]);

        const res = await GET(mockReq({}));
        const { settings } = await res.json();
        const keys = settings.map((s: any) => s.key);

        expect(keys).not.toContain('DATABASE_ENCRYPTION_KEY');
        expect(JSON.stringify(settings)).not.toContain('f00dfeed');
        // Other pages read their markers from this reply; only the key is withheld.
        expect(keys).toEqual(expect.arrayContaining(['download_retry_delay', 'last_backup_sync']));
    });
});
