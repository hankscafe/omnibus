import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from '@/app/api/request/retry/route';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
    userFindUnique: vi.fn(),
    requestFindUnique: vi.fn(),
    requestFindFirst: vi.fn(),
    requestUpdate: vi.fn(),
    requestUpdateMany: vi.fn(),
    queueAdd: vi.fn(),
    seriesFindFirst: vi.fn(),
    settingFindMany: vi.fn(),
    settingFindUnique: vi.fn(),
    downloadDirectFile: vi.fn(),
    importRequest: vi.fn(),
    scrapeDeepLinkViaEngine: vi.fn(),
    fetch: vi.fn(),
    log: vi.fn(),
    // The queue's ghost-job purge (#240 finding 3): honours the states it is asked for, so a job can
    // never be found by a state list that does not include its own.
    queueGetJobs: vi.fn(async (_states: string[]) => [] as { id: string; state: string; name?: string; data?: { requestId?: string }; timestamp?: number; opts?: { delay?: number; priority?: number }; remove: () => Promise<void> }[]),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        user: { findUnique: mocks.userFindUnique },
        request: { findUnique: mocks.requestFindUnique, findFirst: mocks.requestFindFirst, findMany: vi.fn().mockResolvedValue([]), update: mocks.requestUpdate, updateMany: mocks.requestUpdateMany },
        series: { findFirst: mocks.seriesFindFirst },
        systemSetting: { findMany: mocks.settingFindMany, findUnique: mocks.settingFindUnique },
    }
}));

vi.mock('next-auth/jwt', () => ({ getToken: vi.fn().mockResolvedValue({ id: 'user_1', role: 'ADMIN' }) }));
vi.mock('@/lib/download-clients', () => ({ DownloadService: { downloadDirectFile: mocks.downloadDirectFile } }));
vi.mock('@/lib/importer', () => ({ Importer: { importRequest: mocks.importRequest } }));
vi.mock('@/lib/queue', () => ({ omnibusQueue: { getJobs: mocks.queueGetJobs, add: mocks.queueAdd } }));
vi.mock('@/lib/getcomics', () => ({
    enabledHostersFromSetting: vi.fn().mockReturnValue(['getcomics_direct', 'getcomics_main', 'mediafire']),
    scrapeDeepLinkViaEngine: mocks.scrapeDeepLinkViaEngine,
}));
vi.mock('@/lib/engine', () => ({
    ENGINE_URL: 'http://engine',
    engineHeaders: (extra?: Record<string, string>) => extra || {},
}));

function retryRequest(id = 'req_1') {
    return POST(new NextRequest('http://localhost/api/request/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id })
    }));
}

describe('API Route: Request Retry (engine recovery search)', () => {
    beforeEach(() => {
        vi.stubGlobal('fetch', mocks.fetch);
        mocks.userFindUnique.mockResolvedValue({ id: 'user_1', role: 'ADMIN' });
        // A lost link: no downloadLink at all → falls straight through to the recovery search.
        mocks.requestFindUnique.mockResolvedValue({
            id: 'req_1', userId: 'user_1', activeDownloadName: 'Batman 001', volumeId: '0', failedLinks: '[]', downloadLink: null
        });
        mocks.requestFindFirst.mockResolvedValue(null);
        mocks.settingFindMany.mockResolvedValue([{ key: 'download_path', value: '/downloads' }]);
        mocks.settingFindUnique.mockResolvedValue(null); // ddl_enabled unset → enabled
        mocks.downloadDirectFile.mockResolvedValue(false);
        mocks.fetch.mockRejectedValue(new Error('engine unavailable'));
    });

    it('recovers via the engine automation search and starts the top enabled-hoster candidate', async () => {
        mocks.fetch.mockResolvedValue({
            ok: true,
            json: async () => ({
                success: true,
                best_match: { title: 'Batman 001 (2016)', protocol: 'ddl', downloadUrl: 'https://x/best', indexer: 'getcomics_direct' },
                // First candidate's hoster is NOT enabled → the airtight check must skip to the second.
                ddl_candidates: [
                    { url: 'https://x/blocked', hoster: 'terabox' },
                    { url: 'https://x/file.cbz', hoster: 'mediafire' },
                ]
            })
        });

        const res = await retryRequest();
        const data = await res.json();

        expect(data.success).toBe(true);
        // The engine got the DDL-only recovery search (the retired Node GetComics stack is never used).
        const body = JSON.parse(mocks.fetch.mock.calls[0][1].body);
        expect(body).toMatchObject({ name: 'Batman 001', skip_indexers: true, request_id: 'req_1' });
        // Disabled-hoster candidate skipped; download started on the enabled one.
        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'DOWNLOADING', downloadLink: 'https://x/file.cbz' })
        }));
        expect(mocks.downloadDirectFile).toHaveBeenCalledWith('https://x/file.cbz', expect.any(String), '/downloads', 'req_1', 'mediafire');
    });

    it('holds a manual-only recovery as MANUAL_DDL', async () => {
        mocks.fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ success: false, manual_ddl: { url: 'https://getcomics.org/dls/x', name: 'Batman 001' } })
        });

        const res = await retryRequest();
        const data = await res.json();

        expect(data.success).toBe(true);
        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'MANUAL_DDL', downloadLink: 'https://getcomics.org/dls/x' })
        }));
        expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
    });

    // #240 finding 3: a queued search now carries a priority, so it waits in BullMQ's `prioritized`
    // state — a state list without it no longer finds the request's own queued search to purge.
    it('purges a queued search that is waiting in the prioritized state', async () => {
        const remove = vi.fn().mockResolvedValue(undefined);
        mocks.queueGetJobs.mockImplementation(async (states: string[]) => [
            { id: 'SEARCH_req_1', state: 'prioritized', data: { requestId: 'req_1' }, remove }
        ].filter(job => states.includes(job.state)));

        await retryRequest();

        expect(mocks.queueGetJobs).toHaveBeenCalledWith(expect.arrayContaining(['prioritized']));
        expect(remove).toHaveBeenCalled();
    });

    // beta.022: an import stopped after failing (importer.ts) is of a download that is done.
    describe('a request whose import was stopped', () => {
        const stopped = (over: Record<string, unknown>) => mocks.requestFindUnique.mockResolvedValue({
            id: 'req_1', userId: 'user_1', activeDownloadName: 'Batman 001', volumeId: '0', failedLinks: '[]',
            status: 'STALLED', retryCount: 3, ...over,
        });

        it('imports a download client\'s finished download again instead of searching', async () => {
            stopped({ downloadLink: 'abc123hash', importFailures: 3 });

            const data = await (await retryRequest()).json();

            expect(data).toEqual({ success: true, message: expect.stringMatching(/imported again at the next download check/) });
            expect(mocks.requestUpdate).toHaveBeenCalledWith({ where: { id: 'req_1' }, data: { status: 'DOWNLOADING', retryCount: 0, holdCount: 0, importFailures: 0 } });
            expect(mocks.fetch).not.toHaveBeenCalled();
            expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
        });

        it('searches again for a stall of another kind: three releases tried, nothing imported', async () => {
            stopped({ downloadLink: 'abc123hash', importFailures: 0 });

            await retryRequest();

            expect(mocks.fetch).toHaveBeenCalled();
            expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ importFailures: 0 }) }));
        });

        it('downloads a direct download again: nothing of it is left to import', async () => {
            stopped({ downloadLink: 'https://files.example/batman-001.cbz', importFailures: 1 });

            await retryRequest();

            expect(mocks.downloadDirectFile).toHaveBeenCalledWith('https://files.example/batman-001.cbz', 'Batman 001', '/downloads', 'req_1', undefined);
        });

        // beta.035: a request held for a paused service keeps the hoster it waits on, so a mirror link
        // behind GetComics' /dls/ redirect is resolved before it is downloaded.
        it("passes a held request's hoster with its link, an enabled one for GetComics' redirect", async () => {
            stopped({ downloadLink: 'https://pixeldrain.com/u/abc', importFailures: 1, heldFor: 'pixeldrain' });
            await retryRequest();
            expect(mocks.downloadDirectFile).toHaveBeenLastCalledWith('https://pixeldrain.com/u/abc', 'Batman 001', '/downloads', 'req_1', 'pixeldrain');

            // Behind GetComics' redirect: the held hoster when it is enabled (the mock enables direct, main
            // and MediaFire), else GetComics' own link as before.
            stopped({ downloadLink: 'https://getcomics.org/dls/batman-001', importFailures: 1, heldFor: 'mediafire' });
            await retryRequest();
            expect(mocks.downloadDirectFile).toHaveBeenLastCalledWith('https://getcomics.org/dls/batman-001', 'Batman 001', '/downloads', 'req_1', 'mediafire');

            stopped({ downloadLink: 'https://getcomics.org/dls/batman-001', importFailures: 1, heldFor: 'pixeldrain' });
            await retryRequest();
            expect(mocks.downloadDirectFile).toHaveBeenLastCalledWith('https://getcomics.org/dls/batman-001', 'Batman 001', '/downloads', 'req_1', 'getcomics_main');
        });

        it('leaves a request that waits on a match alone', async () => {
            stopped({ downloadLink: 'PENDING_MATCH', importFailures: 2 });

            await retryRequest();

            expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ importFailures: 0 }) }));
        });

        it('searches again for a request that is not stalled', async () => {
            stopped({ status: 'NEEDS_REVIEW', downloadLink: 'abc123hash', importFailures: 3 });

            await retryRequest();

            expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ importFailures: 0 }) }));
        });
    });

    // beta.040: a manga list import's request (no series) is searched as manga; any other series-less
    // request isn't, and a request with a series takes the series' flag.
    it.each([
        { metadataSource: 'ANILIST', volumeId: '0', series: null, manga: true },
        { metadataSource: 'MAL', volumeId: '0', series: null, manga: true },
        { metadataSource: 'COMICVINE', volumeId: '0', series: null, manga: false },
        { metadataSource: 'COMICVINE', volumeId: '555', series: { year: 2016, isManga: false }, manga: false },
        { metadataSource: 'COMICVINE', volumeId: '555', series: { year: 2018, isManga: true }, manga: true },
    ])('asks the engine to search a $metadataSource request (volume $volumeId) as manga: $manga', async ({ metadataSource, volumeId, series, manga }) => {
        mocks.requestFindUnique.mockResolvedValue({
            id: 'req_1', userId: 'user_1', activeDownloadName: 'Chainsaw Man v01', volumeId, metadataSource, failedLinks: '[]', downloadLink: null
        });
        mocks.seriesFindFirst.mockResolvedValue(series);
        mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ success: false }) });

        await retryRequest();

        expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).is_manga).toBe(manga);
    });

    // beta.070: Retry clears the request's queued search, one put off until GetComics' rate limit ends too, and its
    // own search meets the same limit: the request stayed Pending with nothing left to search it.
    describe('while GetComics is rate limiting searches', () => {
        const MIN = 60_000;
        const waiting = (over: Record<string, unknown> = {}) => {
            const job = {
                id: 'SEARCH_req_1_after_1', state: 'delayed', name: 'SEARCH_AND_DOWNLOAD', timestamp: Date.now() - 10 * MIN, opts: { delay: 30 * MIN, priority: 7 },
                data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_1', name: 'Batman #1', year: '2016', publisher: 'DC Comics', isManga: false, skipIndexers: false, searchDeferrals: 5 },
                remove: vi.fn().mockResolvedValue(undefined), ...over,
            };
            mocks.queueGetJobs.mockResolvedValue([job]);
            return job;
        };
        const answers = (answer: Record<string, unknown>) => mocks.fetch.mockResolvedValue({ ok: true, json: async () => answer });
        const added = () => mocks.queueAdd.mock.calls.filter((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD');
        beforeEach(() => {
            mocks.queueAdd.mockReset().mockResolvedValue({});
            mocks.queueGetJobs.mockReset().mockResolvedValue([]);
            mocks.requestUpdateMany.mockReset().mockResolvedValue({ count: 1 });
        });

        it('searches it again when the limit ends, as the search it cleared would have', async () => {
            const job = waiting();
            const retryAt = Date.now() + 40 * MIN;
            answers({ success: false, retry_at: retryAt });

            const res = await retryRequest();

            expect(res.status).toBe(200);
            expect((await res.json()).message).toMatch(/^GetComics is rate limiting searches\. It is searched again in about 4\d minutes\.$/);
            expect(job.remove).toHaveBeenCalled();
            expect(added()).toHaveLength(1);
            const [, data, opts] = added()[0] as any[];
            // A person asked, so the waits in a row start over.
            expect(data).toEqual({ ...job.data, searchDeferrals: 0 });
            expect(opts.jobId).toMatch(/^SEARCH_req_1_after_\d+$/);
            expect(opts.priority).toBe(7);
            expect(opts.delay).toBeGreaterThan(39 * MIN);
            expect(opts.delay).toBeLessThanOrEqual(41 * MIN);
            expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
                where: expect.objectContaining({ id: 'req_1' }),
                data: { status: 'PENDING', statusNote: expect.stringMatching(/^GetComics is rate limiting searches, so it is searched again in about 4\d minutes\.$/) },
            }));
        });

        it('queues a search of its own when none was waiting', async () => {
            mocks.requestFindUnique.mockResolvedValue({ id: 'req_1', userId: 'user_1', activeDownloadName: 'Batman 001', volumeId: '101', metadataSource: 'COMICVINE', failedLinks: '[]', downloadLink: null });
            mocks.seriesFindFirst.mockResolvedValue({ year: 2016, isManga: false, publisher: 'DC Comics' });
            answers({ success: false, retry_at: Date.now() + 40 * MIN });

            expect((await retryRequest()).status).toBe(200);
            expect(added()[0][1]).toEqual({ type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_1', name: 'Batman 001', year: '2016', publisher: 'DC Comics', isManga: false, skipIndexers: false, searchDeferrals: 0 });
        });

        it('puts the search it cleared back, at its own time, when this one finds nothing', async () => {
            const job = waiting();
            answers({ success: false });

            const res = await retryRequest();

            expect(res.status).toBe(200);
            expect((await res.json()).message).toMatch(/^Nothing could be downloaded now\. It is searched again in about (19|20) minutes\.$/);
            const [, data, opts] = added()[0] as any[];
            expect(data).toEqual(job.data);
            expect(opts.delay).toBeGreaterThan(19 * MIN);
            expect(opts.delay).toBeLessThanOrEqual(20 * MIN);
            // It keeps the note it waits with.
            expect(mocks.requestUpdateMany.mock.calls.map((c: any[]) => c[0].data)).toEqual([{ progress: 0 }]);
        });

        it('puts one back that was next in line, to run at once', async () => {
            waiting({ id: 'SEARCH_req_1', state: 'prioritized', opts: { priority: 1 } });
            const res = await retryRequest();
            expect((await res.json()).message).toBe('Nothing could be downloaded now. It is searched again when its turn comes.');
            expect(added()[0][2]).toMatchObject({ delay: 0, priority: 1 });
        });

        it("doesn't put it back when Retry started a download", async () => {
            waiting();
            answers({ success: true, best_match: { title: 'Batman 001 (2016)', protocol: 'ddl', downloadUrl: 'https://x/b', indexer: 'mediafire' }, ddl_candidates: [{ url: 'https://x/file.cbz', hoster: 'mediafire' }] });
            expect((await (await retryRequest()).json()).success).toBe(true);
            expect(added()).toEqual([]);
        });

        it('queues nothing for a request that was closed meanwhile, and another kind of job is no search', async () => {
            waiting();
            mocks.requestUpdateMany.mockResolvedValue({ count: 0 });
            answers({ success: false, retry_at: Date.now() + 40 * MIN });
            expect((await retryRequest()).status).toBe(400);
            expect(added()).toEqual([]);

            mocks.requestUpdateMany.mockResolvedValue({ count: 1 });
            waiting({ name: 'SOMETHING_ELSE' });
            answers({ success: false });
            expect((await retryRequest()).status).toBe(400);
            expect(added()).toEqual([]);
        });
    });

    it('returns the lost-link error when the engine is unreachable', async () => {
        const res = await retryRequest();
        expect(res.status).toBe(400);
        expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
    });
});
