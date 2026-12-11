// __tests__/api/import-anilist.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from '@/app/api/reading-lists/import-anilist/route';
import { processAutomationQueue } from '@/lib/automation';
import { JOB_PRIORITY } from '@/lib/job-priority';

const mocks = vi.hoisted(() => ({
    userFindUnique: vi.fn(),
    seriesFindMany: vi.fn(),
    requestFindFirst: vi.fn(),
    requestCreate: vi.fn().mockResolvedValue({ id: 'req_123' }),
    readingListDeleteMany: vi.fn(),
    readingListCreate: vi.fn().mockResolvedValue({ id: 'list_123' }),
    issueFindMany: vi.fn().mockResolvedValue([]),
    readingListItemCreateMany: vi.fn(),
    settingFindUnique: vi.fn(),
    log: vi.fn()
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        user: { findUnique: mocks.userFindUnique },
        series: { findMany: mocks.seriesFindMany },
        request: { findFirst: mocks.requestFindFirst, create: mocks.requestCreate },
        readingList: { deleteMany: mocks.readingListDeleteMany, create: mocks.readingListCreate },
        issue: { findMany: mocks.issueFindMany },
        readingListItem: { createMany: mocks.readingListItemCreateMany },
        systemSetting: { findUnique: mocks.settingFindUnique }
    }
}));

vi.mock('next-auth/next', () => ({
    getServerSession: vi.fn().mockResolvedValue({ user: { id: 'user_1', role: 'ADMIN' } })
}));

vi.mock('@/lib/automation', () => ({ processAutomationQueue: vi.fn().mockResolvedValue(true) }));

global.fetch = vi.fn();

describe('API Route: AniList Import', () => {
    beforeEach(() => {
        // Requester has the Request permission so auto-request-missing proceeds (gated in Phase 1).
        mocks.userFindUnique.mockResolvedValue({ role: 'ADMIN', canRequest: true });
    });

    it('should fuzzy match AniList titles to local series and queue missing ones', async () => {
        // Mock local database having "Attack on Titan"
        mocks.seriesFindMany.mockResolvedValue([
            { id: 'series_aot', name: 'Attack on Titan' }
        ]);

        // Mock AniList GraphQL Response (One matched, one missing)
        vi.mocked(global.fetch).mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                data: {
                    MediaListCollection: {
                        lists: [{
                            name: "Reading",
                            entries: [
                                { media: { title: { english: "Attack on Titan", romaji: "Shingeki no Kyojin" } } },
                                { media: { title: { english: "Chainsaw Man" } } } // Missing locally
                            ]
                        }]
                    }
                }
            })
        } as any);

        mocks.requestFindFirst.mockResolvedValue(null); // Simulate no existing requests for missing manga

        const req = new Request('http://localhost/api/reading-lists/import-anilist', {
            method: 'POST',
            body: JSON.stringify({ username: 'testuser', requestMissing: true, isGlobal: false })
        });

        const res = await POST(req);
        const data = await res.json();

        expect(data.success).toBe(true);
        expect(data.message).toContain('Synced 1 manga');
        expect(data.message).toContain('Queued 1 missing');

        // Verify the matched series was put in a list
        expect(mocks.readingListCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ name: 'AniList: Reading', userId: 'user_1' })
        }));

        // Verify the missing series was requested
        expect(mocks.requestCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ activeDownloadName: 'Chainsaw Man' })
        }));

        // An import's searches are a bulk ask: behind a reader's single request, ahead of the
        // Series Monitor's own searches.
        expect(processAutomationQueue).toHaveBeenCalledWith(
            [expect.objectContaining({ id: 'req_123', name: 'Chainsaw Man' })],
            JOB_PRIORITY.BULK
        );
    });
});

// v1.4.12-beta.040: the manga-requests switch holds for a list import, a light novel is never requested,
// and the requests it makes say they came from AniList (so the import files them as manga).
describe('API Route: AniList Import requests only manga, only while manga requests are on', () => {
    const list = (entries: unknown[]) => vi.mocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: { MediaListCollection: { lists: [{ name: 'Reading', entries }] } } })
    } as any);
    const importList = async () => (await POST(new Request('http://localhost/api/reading-lists/import-anilist', {
        method: 'POST',
        body: JSON.stringify({ username: 'testuser', requestMissing: true, isGlobal: false })
    }))).json();

    beforeEach(() => {
        mocks.userFindUnique.mockResolvedValue({ role: 'ADMIN', canRequest: true });
        mocks.seriesFindMany.mockResolvedValue([]);
        mocks.requestFindFirst.mockResolvedValue(null);
        mocks.settingFindUnique.mockResolvedValue(null);
    });

    it('marks its requests as AniList imports, skips a light novel and asks AniList for the format', async () => {
        list([
            { media: { title: { english: 'Chainsaw Man' }, format: 'MANGA' } },
            { media: { title: { english: 'Solo Leveling' }, format: 'NOVEL' } },
        ]);

        const data = await importList();

        expect(mocks.requestCreate).toHaveBeenCalledTimes(1);
        expect(mocks.requestCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ activeDownloadName: 'Chainsaw Man', volumeId: '0', metadataSource: 'ANILIST' }) });
        expect(data.message).toContain('Queued 1 missing');
        expect(data.message).toContain('1 light novel not requested.');
        expect(JSON.parse((vi.mocked(global.fetch).mock.calls.at(-1)![1] as RequestInit).body as string).query).toMatch(/\bformat\b/);
    });

    it('requests nothing while an admin has switched manga requests off, and says so', async () => {
        mocks.settingFindUnique.mockResolvedValue({ key: 'manga_requests_enabled', value: 'false' });
        list([{ media: { title: { english: 'Chainsaw Man' }, format: 'MANGA' } }]);

        const data = await importList(); // nothing matched or requested: the 404 says why

        expect(mocks.settingFindUnique).toHaveBeenCalledWith({ where: { key: 'manga_requests_enabled' } });
        expect(mocks.requestCreate).not.toHaveBeenCalled();
        expect(processAutomationQueue).not.toHaveBeenCalled();
        expect(data.error).toContain('1 missing manga not requested: manga requests are switched off');
    });
});

