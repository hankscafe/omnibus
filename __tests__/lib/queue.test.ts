import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initWorker, MAX_SEARCH_DEFERRALS } from '@/lib/queue';
import { ENGINE_URL } from '@/lib/engine';
import { JOB_PRIORITY } from '@/lib/job-priority';
import { discordSendAlert, notifierSendAlert } from '../helpers/setup-global';
import { HeldDownloadError } from '@/lib/held-downloads';
import { PIXELDRAIN_LIMIT_FREE, PIXELDRAIN_LIMIT_WITH_KEY } from '@/lib/hosters/pixeldrain';

// 1. Hoist our mocks
const mocks = vi.hoisted(() => ({
    jobLogCreate: vi.fn(),
    runSystemHealthCheck: vi.fn(),
    seriesUpdate: vi.fn(),
    seriesFindMany: vi.fn(),
    issueFindMany: vi.fn(),
    userFindMany: vi.fn(),
    systemSettingUpsert: vi.fn(),
    systemSettingFindMany: vi.fn(),
    systemSettingFindUnique: vi.fn(),
    queueAdd: vi.fn(),
    axiosGet: vi.fn(),
    requestFindUnique: vi.fn(),
    requestFindFirst: vi.fn(),
    requestFindMany: vi.fn(),
    requestCreate: vi.fn(),
    requestUpdate: vi.fn(),
    requestUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
    userFindFirst: vi.fn(),
    seriesFindFirst: vi.fn(),
    issueCount: vi.fn(),
    downloadClientFindMany: vi.fn(),
    addDownload: vi.fn(),
    downloadDirectFile: vi.fn(),
    searchAndDownload: vi.fn().mockResolvedValue(undefined),
    waitForSearchSlot: vi.fn().mockResolvedValue(undefined),
    processPageSweepChunk: vi.fn().mockResolvedValue(undefined),
    sendWeeklyDigest: vi.fn().mockResolvedValue(true),
    digestHistoryCreate: vi.fn(),
    transaction: vi.fn().mockResolvedValue([]),
    engineFetch: vi.fn(),
    closeFulfilledParked: vi.fn().mockResolvedValue(0),
    workerCb: { current: null as any }
}));

// beta.064: the clean-up's panel and temp-file steps are tested on their own (panel-cache, temp-sweep).
const panelSweep = vi.hoisted(() => ({ run: vi.fn().mockResolvedValue(0) }));
vi.mock('@/lib/panel-cache', () => ({ sweepPanelCache: panelSweep.run }));
vi.mock('@/lib/temp-sweep', () => ({ sweepTempLeftovers: vi.fn().mockResolvedValue({ files: 0, folders: 0, failed: 0 }) }));

// 2. Mock Dependencies
vi.mock('@/lib/db', () => ({
    prisma: {
        $transaction: mocks.transaction,
        jobLog: { create: mocks.jobLogCreate },
        systemSetting: {
            upsert: mocks.systemSettingUpsert,
            findMany: mocks.systemSettingFindMany,
            findUnique: mocks.systemSettingFindUnique,
            deleteMany: vi.fn()
        },
        series: { findMany: mocks.seriesFindMany, findFirst: mocks.seriesFindFirst, update: mocks.seriesUpdate },
        issue: { findMany: mocks.issueFindMany, count: mocks.issueCount },
        user: { findMany: mocks.userFindMany, findFirst: mocks.userFindFirst },
        request: { findUnique: mocks.requestFindUnique, findFirst: mocks.requestFindFirst, findMany: mocks.requestFindMany, create: mocks.requestCreate, update: mocks.requestUpdate, updateMany: mocks.requestUpdateMany },
        downloadClient: { findMany: mocks.downloadClientFindMany },
        digestHistory: {
            deleteMany: vi.fn(),
            findMany: vi.fn().mockResolvedValue([]),
            create: mocks.digestHistoryCreate,
            createMany: mocks.digestHistoryCreate
        }
    }
}));

// BullMQ uses apiClient inside the queue dynamically
vi.mock('@/lib/api-client', () => ({
    apiClient: { get: mocks.axiosGet }
}));

vi.mock('@/lib/health-checker', () => ({ runSystemHealthCheck: mocks.runSystemHealthCheck }));
vi.mock('@/lib/download-clients', () => ({ DownloadService: { addDownload: mocks.addDownload, downloadDirectFile: mocks.downloadDirectFile } }));
vi.mock('@/lib/automation', () => ({ searchAndDownload: mocks.searchAndDownload, waitForSearchSlot: mocks.waitForSearchSlot }));
vi.mock('@/lib/pages/page-sweep', () => ({ processPageSweepChunk: mocks.processPageSweepChunk }));
// beta.009: which parked requests the monitor closes is request-fulfilment.ts's business (tested there).
vi.mock('@/lib/request-fulfilment', () => ({ closeFulfilledParkedRequests: mocks.closeFulfilledParked }));

// Mock the mailer for the digest
vi.mock('@/lib/mailer', () => ({
    Mailer: { sendWeeklyDigest: mocks.sendWeeklyDigest }
}));

// queue.ts opens a real Redis connection at import time; BullMQ itself is mocked below,
// so a no-op stand-in prevents the unhandled ECONNREFUSED noise in test output.
vi.mock('ioredis', () => ({
    default: class IORedisMock {
        on() { return this; }
        once() { return this; }
        quit() { return Promise.resolve(); }
        disconnect() { }
        duplicate() { return this; }
    }
}));

// 3. Intercept BullMQ Worker creation
vi.mock('bullmq', () => ({
    Queue: class QueueMock {
        add = mocks.queueAdd;
        getRepeatableJobs = vi.fn().mockResolvedValue([]);
        removeRepeatableByKey = vi.fn();
    },
    Worker: class WorkerMock {
        constructor(name: string, cb: any) {
            mocks.workerCb.current = cb;
        }
        on = vi.fn();
    }
}));

// beta.011: a search writes its outcome only while its request is still open - never over one a
// person closed meanwhile (cancelled, marked completed) or one already imported or handed on.
const openRequest = (id: string) => ({ id, status: { notIn: ['CANCELLED', 'COMPLETED', 'IMPORTED', 'IMPORTING'] } });

describe('Cron: BullMQ Worker Router', () => {
    let originalSetTimeout: typeof setTimeout;

    beforeEach(() => {
        (globalThis as any).omnibusWorker = null;
        process.env.NEXTAUTH_SECRET = 'test-secret';

        // Heavy jobs are forwarded to the Rust engine over HTTP; default to "engine accepted".
        mocks.engineFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
        vi.stubGlobal('fetch', mocks.engineFetch);

        // Bypass all the API-ban delays in the fetcher/sync loops to prevent 5000ms test timeouts
        originalSetTimeout = global.setTimeout;
        vi.stubGlobal('setTimeout', (cb: (...args: unknown[]) => void) => originalSetTimeout(cb, 0));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('should forward a targeted METADATA_SYNC to the engine without bumping the schedule timer', async () => {
        initWorker();

        const mockJob = {
            id: 'job_meta',
            data: { type: 'METADATA_SYNC', seriesIds: ['series_1'] },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/sync`,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({
                    'Content-Type': 'application/json',
                    'X-Internal-Secret': 'test-secret'
                }),
                body: JSON.stringify({ series_ids: ['series_1'] })
            })
        );

        // Targeted syncs must not bump the scheduled-run timer
        expect(mocks.systemSettingUpsert).not.toHaveBeenCalledWith(
            expect.objectContaining({ where: { key: 'last_metadata_sync' } })
        );

        // The engine owns the COMPLETED JobLog + notification for this job now
        expect(mocks.jobLogCreate).not.toHaveBeenCalled();
    });

    // Metron beta 4: a person's yes to the Refresh button's per-issue credits ask reaches the engine.
    it('should forward a refresh\'s fetchCredits to the engine as fetch_credits', async () => {
        initWorker();

        await mocks.workerCb.current({ id: 'job_meta_credits', data: { type: 'METADATA_SYNC', seriesIds: ['series_1'], fetchCredits: true }, updateProgress: vi.fn() });

        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/sync`,
            expect.objectContaining({ body: JSON.stringify({ series_ids: ['series_1'], fetch_credits: true }) })
        );
    });

    it('should forward a scheduled METADATA_SYNC with series_ids null and bump the schedule timer', async () => {
        initWorker();

        const mockJob = {
            id: 'job_meta_sched',
            data: { type: 'METADATA_SYNC' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        expect(mocks.systemSettingUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ where: { key: 'last_metadata_sync' } })
        );
        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/sync`,
            expect.objectContaining({ body: JSON.stringify({ series_ids: null }) })
        );
    });

    it('should fail the METADATA_SYNC job with a FAILED JobLog when the engine rejects it', async () => {
        initWorker();
        mocks.engineFetch.mockResolvedValueOnce({ ok: false, status: 503 });

        const mockJob = {
            id: 'job_meta_down',
            data: { type: 'METADATA_SYNC', seriesIds: ['series_1'] },
            updateProgress: vi.fn()
        };

        await expect(mocks.workerCb.current(mockJob)).rejects.toThrow('Rust returned error status 503');

        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ jobType: 'METADATA_SYNC', status: 'FAILED' })
        }));
    });

    it('should catch errors thrown by jobs and log them as FAILED in the database', async () => {
        initWorker();
        mocks.runSystemHealthCheck.mockRejectedValueOnce(new Error("Drive C: disconnected"));

        const mockJob = { id: 'job_health', data: { type: 'SYSTEM_HEALTH_CHECK' }, updateProgress: vi.fn() };

        await expect(mocks.workerCb.current(mockJob)).rejects.toThrow("Drive C: disconnected");

        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ jobType: 'SYSTEM_HEALTH_CHECK', status: 'FAILED', message: 'Drive C: disconnected' })
        }));
    });

    it('should forward a targeted EMBED_METADATA to the engine without bumping the embed timer', async () => {
        initWorker();

        const mockJob = {
            id: 'job_embed',
            data: { type: 'EMBED_METADATA', seriesId: 'series_99' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/embed`,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({ 'X-Internal-Secret': 'test-secret' }),
                body: JSON.stringify({ series_id: 'series_99', issue_ids: null })
            })
        );

        // Targeted embeds must not bump the scheduled-run timer
        expect(mocks.systemSettingUpsert).not.toHaveBeenCalledWith(
            expect.objectContaining({ where: { key: 'last_embed_sync' } })
        );
        expect(mocks.jobLogCreate).not.toHaveBeenCalled();
    });

    it('should bump the embed timer for a scheduled bulk EMBED_METADATA run', async () => {
        initWorker();

        const mockJob = {
            id: 'job_embed_sched',
            data: { type: 'EMBED_METADATA' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        expect(mocks.systemSettingUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ where: { key: 'last_embed_sync' } })
        );
        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/embed`,
            expect.objectContaining({ body: JSON.stringify({ series_id: null, issue_ids: null }) })
        );
    });

    // #251: the scheduled embed (and its Run Now) is a library-wide rewrite; "Write metadata to
    // ComicInfo.xml" off means it never runs.
    it('should skip a scheduled bulk EMBED_METADATA while ComicInfo writing is off', async () => {
        initWorker();
        mocks.systemSettingFindUnique.mockResolvedValueOnce({ key: 'metadata_write_comicinfo', value: 'false' });

        await mocks.workerCb.current({ id: 'job_embed_off', data: { type: 'EMBED_METADATA' }, updateProgress: vi.fn() });

        expect(mocks.systemSettingFindUnique).toHaveBeenCalledWith({ where: { key: 'metadata_write_comicinfo' } });
        expect(mocks.engineFetch).not.toHaveBeenCalled();
        expect(mocks.systemSettingUpsert).not.toHaveBeenCalledWith(
            expect.objectContaining({ where: { key: 'last_embed_sync' } })
        );
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                jobType: 'EMBED_METADATA',
                status: 'COMPLETED_WITH_ERRORS',
                message: expect.stringContaining('Skipped')
            })
        }));
    });

    it('should still forward a targeted EMBED_METADATA while writing is off: the edit already chose to write', async () => {
        initWorker();
        mocks.systemSettingFindUnique.mockImplementation(async () => ({ key: 'metadata_write_comicinfo', value: 'false' }));
        try {
            await mocks.workerCb.current({ id: 'job_embed_edit', data: { type: 'EMBED_METADATA', issueIds: ['i1'] }, updateProgress: vi.fn() });

            expect(mocks.engineFetch).toHaveBeenCalledWith(
                `${ENGINE_URL}/api/metadata/embed`,
                expect.objectContaining({ body: JSON.stringify({ series_id: null, issue_ids: ['i1'] }) })
            );
        } finally {
            mocks.systemSettingFindUnique.mockReset();
        }
    });

    // #251 (#230 item 7): the Smart Matcher's "Write to file" toggle reaches the engine's sync.
    it('should forward a sync\'s writeComicInfo choice to the engine as write_comicinfo', async () => {
        initWorker();

        await mocks.workerCb.current({ id: 'job_meta_write', data: { type: 'METADATA_SYNC', seriesIds: ['series_1'], writeComicInfo: false }, updateProgress: vi.fn() });

        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/sync`,
            expect.objectContaining({ body: JSON.stringify({ series_ids: ['series_1'], write_comicinfo: false }) })
        );
    });

    it('should forward EXPORT_SERIES_JSON to the engine when the export is enabled', async () => {
        initWorker();

        mocks.systemSettingFindUnique.mockResolvedValueOnce({ value: 'true' });
        mocks.engineFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ exported: 1, total: 1 }) });

        const mockJob = {
            id: 'job_export',
            data: { type: 'EXPORT_SERIES_JSON', seriesIds: ['series_99'] },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        // The Mylar-spec writer lives in the engine; the job is a thin forwarder.
        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/export-series-json`,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({ 'X-Internal-Secret': 'test-secret' }),
                body: JSON.stringify({ series_ids: ['series_99'] })
            })
        );
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                jobType: 'EXPORT_SERIES_JSON',
                status: 'COMPLETED',
                message: expect.stringContaining('Wrote 1 of 1')
            })
        }));
    });

    it('should run EXPORT_SERIES_JSON when the setting row is absent (default ON, discussion #182)', async () => {
        initWorker();

        // Fresh install / never-touched toggle: no SystemSetting row at all.
        mocks.systemSettingFindUnique.mockResolvedValueOnce(null);
        mocks.engineFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ exported: 2, total: 3 }) });

        const mockJob = {
            id: 'job_export_default',
            data: { type: 'EXPORT_SERIES_JSON' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/metadata/export-series-json`,
            expect.objectContaining({ method: 'POST' })
        );
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ jobType: 'EXPORT_SERIES_JSON', status: 'COMPLETED' })
        }));
    });

    it('should skip EXPORT_SERIES_JSON with a warning log when the export feature is disabled', async () => {
        initWorker();

        mocks.systemSettingFindUnique.mockResolvedValueOnce({ value: 'false' });

        const mockJob = {
            id: 'job_export_disabled',
            data: { type: 'EXPORT_SERIES_JSON' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        expect(mocks.engineFetch).not.toHaveBeenCalled();
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                jobType: 'EXPORT_SERIES_JSON',
                status: 'COMPLETED_WITH_ERRORS',
                message: expect.stringContaining('Skipped')
            })
        }));
    });

    it('should compile and send a WEEKLY_DIGEST if new issues are found', async () => {
        initWorker();

        // Mock new issues found within the last 7 days
        mocks.issueFindMany.mockResolvedValueOnce([
            {
                id: 'issue_1',
                number: '1',
                seriesId: 'series_1',
                series: { id: 'series_1', name: 'Batman', isManga: false, publisher: 'DC Comics' }
            }
        ]);

        // Mock the user recipient list
        mocks.userFindMany.mockResolvedValueOnce([
            { email: 'reader@omnibus.com' }
        ]);

        const mockJob = {
            id: 'job_digest',
            data: { type: 'WEEKLY_DIGEST' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        // The week's arrivals are by Issue.fileAddedAt (#206 follow-up) — a download filling an old
        // placeholder is this week's news even though its row was born earlier.
        const digestQuery = mocks.issueFindMany.mock.calls.map((c: any) => c[0]).find((a: any) => a?.where?.filePath);
        expect(digestQuery.where.fileAddedAt.gte).toBeInstanceOf(Date);
        expect(digestQuery.where.createdAt).toBeUndefined();

        // Verify the Mailer was dispatched with the correct compiled payload
        expect(mocks.sendWeeklyDigest).toHaveBeenCalledWith(
            ['reader@omnibus.com'],
            expect.arrayContaining([expect.objectContaining({ name: 'Batman' })]),
            [] // Empty manga array
        );

        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ jobType: 'WEEKLY_DIGEST', status: 'COMPLETED' })
        }));
    });

    it('should forward DISCOVER_SYNC to the engine and bump the popular-sync timer', async () => {
        initWorker();

        const mockJob = {
            id: 'job_discover',
            data: { type: 'DISCOVER_SYNC' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        // Node still owns the schedule timer; the engine owns the fetch/filter/cache work
        expect(mocks.systemSettingUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ where: { key: 'last_popular_sync' } })
        );
        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/discover/sync`,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({ 'X-Internal-Secret': 'test-secret' })
            })
        );
        // The engine writes the DISCOVER_SYNC JobLog itself
        expect(mocks.jobLogCreate).not.toHaveBeenCalled();
    });

    // ==== Issue #174: the same pack NZB must not be added to the download client once per issue
    // request. The DDL path already dedups against the primary link (queue.ts duplicateDownload);
    // the external-client (Prowlarr → SAB/qBit) path must do the same on the tracking hash.

    const runExternalClientSearch = async (siblings: { id: string; status: string; userId?: string }[], req: Record<string, unknown> = { id: 'req_2', status: 'PENDING', volumeId: '0', failedLinks: '[]' }) => {
        initWorker();

        // freshReq: volumeId "0" skips the series/issue-year block — these tests target routing only.
        mocks.requestFindUnique.mockResolvedValue(req);
        mocks.systemSettingFindMany.mockResolvedValue([]);
        mocks.downloadClientFindMany.mockResolvedValue([{ id: 'dc1', name: 'SAB', protocol: 'usenet' }]);
        // The dedupe now loads every request holding this link, not just the first one.
        mocks.requestFindMany.mockResolvedValue(siblings);

        // Engine matched the same whole-run pack this request's sibling already grabbed.
        mocks.engineFetch.mockResolvedValueOnce({
            ok: true, status: 200,
            json: async () => ({
                success: true,
                best_match: {
                    title: "Batman '89 - Echoes 1-6 Pack",
                    protocol: 'usenet',
                    downloadUrl: 'http://nzbgeek/get/abc',
                    guid: 'nzbgeek-abc',
                    infoHash: null,
                    indexer: 'NZBGeek'
                },
                ddl_candidates: []
            })
        });

        await mocks.workerCb.current({
            id: 'job_search',
            data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_2', name: "Batman '89: Echoes #2", year: '2024', isManga: false, publisher: 'DC', skipIndexers: false },
            updateProgress: vi.fn()
        });
    };

    it('parks a duplicate external-client pack instead of re-adding it to the client (issue #174)', async () => {
        await runExternalClientSearch([{ id: 'req_1', status: 'DOWNLOADING' }]); // sibling is on it now

        // The pack must NOT be sent to SABnzbd a second time…
        expect(mocks.addDownload).not.toHaveBeenCalled();
        // …the request is parked against the sibling's link so the shared-link completion sweep
        // (importer updateMany on downloadLink) closes it out when the one download imports.
        expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: openRequest('req_2'),
            data: expect.objectContaining({ status: 'DOWNLOADING', downloadLink: 'nzbgeek-abc' })
        }));
    });

    // ==== #240: the sibling has FINISHED, so the importer's shared-link sweep will never run again
    // for that link and the parked row would stay DOWNLOADING forever (10 such rows in the report).
    // Settle it instead — and download nothing.

    it('settles the request as NEEDS_REVIEW when the link\'s earlier request already finished and the issue never arrived (#240)', async () => {
        await runExternalClientSearch([{ id: 'req_1', status: 'COMPLETED' }]);

        expect(mocks.addDownload).not.toHaveBeenCalled();
        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'req_2' },
            data: { status: 'NEEDS_REVIEW', statusNote: expect.stringContaining('already used') }
        }));
    });

    it('closes the request as COMPLETED when the finished sibling\'s pack did put the issue in the library (#240)', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ id: 's1', metadataId: '101', metadataSource: 'COMICVINE' });
        mocks.issueFindMany.mockResolvedValue([{ number: '2' }]);

        await runExternalClientSearch([{ id: 'req_1', status: 'COMPLETED', userId: 'u1' }], {
            id: 'req_2', status: 'PENDING', volumeId: '101', metadataSource: 'COMICVINE', issueNumber: '2',
            activeDownloadName: "Batman '89: Echoes #2", userId: 'u1', failedLinks: '[]'
        });

        expect(mocks.addDownload).not.toHaveBeenCalled();
        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'req_2' },
            data: { status: 'COMPLETED', progress: 100, notified: true }
        }));
    });

    // #240 review: the "the pack's import already told this user" claim only holds for the user who
    // owns the finished request on the link. Another user's request closes silently unless it rings.
    it('rings the bell for the closer when the finished sibling on the link belongs to another user (#240)', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ id: 's1', metadataId: '101', metadataSource: 'COMICVINE' });
        mocks.issueFindMany.mockResolvedValue([{ number: '2' }]);

        await runExternalClientSearch([{ id: 'req_1', status: 'COMPLETED', userId: 'someone_else' }], {
            id: 'req_2', status: 'PENDING', volumeId: '101', metadataSource: 'COMICVINE', issueNumber: '2',
            activeDownloadName: "Batman '89: Echoes #2", userId: 'u1', failedLinks: '[]'
        });

        expect(mocks.addDownload).not.toHaveBeenCalled();
        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'req_2' },
            data: { status: 'COMPLETED', progress: 100, notified: false }
        }));
    });

    it('adds the download normally when no sibling holds the same tracking hash', async () => {
        await runExternalClientSearch([]);

        expect(mocks.addDownload).toHaveBeenCalledTimes(1);
        expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: openRequest('req_2'),
            data: expect.objectContaining({ status: 'DOWNLOADING', downloadLink: 'nzbgeek-abc' })
        }));
    });

    it('forwards UNMATCHED_SWEEP to the engine matcher and bumps its schedule timer', async () => {
        initWorker();

        const mockJob = {
            id: 'job_unmatched',
            data: { type: 'UNMATCHED_SWEEP' },
            updateProgress: vi.fn()
        };

        await mocks.workerCb.current(mockJob);

        expect(mocks.systemSettingUpsert).toHaveBeenCalledWith(
            expect.objectContaining({ where: { key: 'last_unmatched_sweep' } })
        );
        expect(mocks.engineFetch).toHaveBeenCalledWith(
            `${ENGINE_URL}/api/matcher/sweep`,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({ 'X-Internal-Secret': 'test-secret' })
            })
        );
        // The engine owns the UNMATCHED_SWEEP JobLog (detached run), like the watched-folder sweep.
        expect(mocks.jobLogCreate).not.toHaveBeenCalled();
    });

    it('should fail DISCOVER_SYNC when the engine is unreachable', async () => {
        initWorker();
        mocks.engineFetch.mockRejectedValueOnce(new Error('fetch failed'));

        const mockJob = {
            id: 'job_discover_down',
            data: { type: 'DISCOVER_SYNC' },
            updateProgress: vi.fn()
        };

        await expect(mocks.workerCb.current(mockJob)).rejects.toThrow('fetch failed');

        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ jobType: 'DISCOVER_SYNC', status: 'FAILED' })
        }));
    });

    // ==== Self-healing request lifecycle: no more dead-end states that require deleting the
    // request before the monitor will look at the issue again. ====

    const runMonitor = async (candidates: any[]) => {
        initWorker();
        mocks.userFindFirst.mockResolvedValue({ id: 'admin1', role: 'ADMIN' });
        mocks.requestCreate.mockImplementation(async ({ data }: any) => ({ id: 'new_req', ...data }));
        mocks.seriesFindMany.mockResolvedValue([]);
        // Monitor engine phase response.
        mocks.engineFetch.mockResolvedValueOnce({
            ok: true, status: 200,
            json: async () => ({ skeletons_created: 0, metron_fetched: 0, notes: [], candidates })
        });
        await mocks.workerCb.current({ id: 'job_monitor', data: { type: 'SERIES_MONITOR' }, updateProgress: vi.fn() });
    };

    it('parks a date-less "released" monitor candidate as AWAITING_RELEASE instead of searching prematurely', async () => {
        // is_released defaults true when the provider has no date at all — has_date:false is the
        // engine's signal that this is a just-solicited issue with nothing to search for yet.
        // Fresh array per call: the candidate loop pushes created requests into the dedup result
        // it got back, and a shared mockResolvedValue array would leak that into the later sweeps.
        mocks.requestFindMany.mockImplementation(async () => []);
        await runMonitor([{
            volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'Spawn #360', issue_number: '360',
            issue_year: '2026', is_released: true, has_date: false, publisher: 'Image', is_manga: false, image_url: null
        }]);

        expect(mocks.requestCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'AWAITING_RELEASE' })
        }));
        expect(mocks.searchAndDownload).not.toHaveBeenCalled();
    });

    it('still searches immediately for a dated, released candidate (has_date guard regression)', async () => {
        mocks.requestFindMany.mockImplementation(async () => []);
        await runMonitor([{
            volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'Spawn #359', issue_number: '359',
            issue_year: '2026', is_released: true, has_date: true, publisher: 'Image', is_manga: false, image_url: null
        }]);

        expect(mocks.requestCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'PENDING' })
        }));
        expect(mocks.searchAndDownload).toHaveBeenCalledTimes(1);
    });

    it('re-uses an existing COMPLETED request whose name became the pack title (#240)', async () => {
        // The download overwrites activeDownloadName with the release's own title, so a request for
        // #37 reads "X-Men #34-40". Parsing that name back gives 34, never 37 — on dev the monitor
        // saw no request for the candidate, created a fresh one, and downloaded the pack again.
        mocks.requestFindMany.mockImplementation(async (args: { where?: { volumeId?: { in?: string[] } } }) =>
            args.where?.volumeId?.in ? [{ id: 'req_37', volumeId: 'v1', activeDownloadName: 'X-Men #34-40 (2004)', issueNumber: '37', status: 'COMPLETED' }] : []
        );

        await runMonitor([{
            volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'X-Men #37', issue_number: '37',
            issue_year: '2004', is_released: true, has_date: true, publisher: 'Marvel', is_manga: false, image_url: null
        }]);

        expect(mocks.requestCreate).not.toHaveBeenCalled();
        expect(mocks.searchAndDownload).not.toHaveBeenCalled();
    });

    it('still re-requests an issue the pack title genuinely does not cover (#240 regression guard)', async () => {
        mocks.requestFindMany.mockImplementation(async (args: { where?: { volumeId?: { in?: string[] } } }) =>
            args.where?.volumeId?.in ? [{ id: 'req_37', volumeId: 'v1', activeDownloadName: 'X-Men #34-40 (2004)', issueNumber: '37', status: 'COMPLETED' }] : []
        );

        await runMonitor([{
            volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'X-Men #41', issue_number: '41',
            issue_year: '2004', is_released: true, has_date: true, publisher: 'Marvel', is_manga: false, image_url: null
        }]);

        expect(mocks.requestCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'PENDING', issueNumber: '41' })
        }));
    });

    it('stores the candidate issue number on the request it creates (#240)', async () => {
        mocks.requestFindMany.mockImplementation(async () => []);

        await runMonitor([{
            volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'Spawn #360', issue_number: '360',
            issue_year: '2026', is_released: true, has_date: true, publisher: 'Image', is_manga: false, image_url: null
        }]);

        expect(mocks.requestCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ issueNumber: '360' })
        }));
    });

    // 15D: the monitor's candidates are the run's issues. A request for an annual, a trade's book or
    // a Special's #1 is filed under the series' volume with the same number - and used to stand in
    // for the run's #1: no request for the run's own issue, and an unreleased annual's request
    // "upgraded" and searched under the run's name.
    describe('the lane a request is for (15D)', () => {
        const batman1 = {
            volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'Batman #1', issue_number: '1',
            issue_year: '2016', is_released: true, has_date: true, publisher: 'DC Comics', is_manga: false, image_url: null,
        };
        const asked = (rows: Record<string, unknown>[]) =>
            mocks.requestFindMany.mockImplementation(async (args: { where?: { volumeId?: { in?: string[] } } }) =>
                args.where?.volumeId?.in ? rows.map(r => ({ volumeId: 'v1', issueNumber: '1', ...r })) : []);

        it("never takes another lane's request for the run's issue", async () => {
            asked([
                { id: 'req_annual', activeDownloadName: 'Batman Annual #1', status: 'UNRELEASED', isAnnual: true, attachedVolumeId: 'av_96' },
                { id: 'req_loose_annual', activeDownloadName: 'Batman Annual #1', status: 'NOT_FOUND', isAnnual: true, attachedVolumeId: null },
                { id: 'req_trade', activeDownloadName: 'Batman: The Court of Owls', status: 'NOT_FOUND', isAnnual: false, attachedVolumeId: 'av_owls' },
            ]);

            await runMonitor([batman1]);

            expect(mocks.requestCreate).toHaveBeenCalledTimes(1);
            expect(mocks.requestCreate).toHaveBeenCalledWith(expect.objectContaining({
                data: expect.objectContaining({ issueNumber: '1', activeDownloadName: 'Batman #1', status: 'PENDING' })
            }));
            expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'req_annual' } }));
            expect(mocks.searchAndDownload).toHaveBeenCalledTimes(1);
            expect(mocks.searchAndDownload).toHaveBeenCalledWith('new_req', 'Batman #1', '2016', 'DC Comics', false, false, expect.anything());
            expect(mocks.requestFindMany).toHaveBeenCalledWith(expect.objectContaining({
                where: { volumeId: { in: ['v1'] } },
                select: expect.objectContaining({ isAnnual: true, attachedVolumeId: true }),
            }));
        });

        it("takes the run's own request for the run's issue", async () => {
            asked([{ id: 'req_run', activeDownloadName: 'Batman #1', status: 'UNRELEASED', isAnnual: false, attachedVolumeId: null }]);

            await runMonitor([batman1]);

            expect(mocks.requestCreate).not.toHaveBeenCalled();
            expect(mocks.requestUpdate).toHaveBeenCalledWith({ where: { id: 'req_run' }, data: { status: 'PENDING' } });
        });

        it('reads a request with no lane by its number, as before', async () => {
            asked([{ id: 'req_old', activeDownloadName: 'Batman Annual #1', status: 'COMPLETED' }]);

            await runMonitor([batman1]);

            expect(mocks.requestCreate).not.toHaveBeenCalled();
        });

        it('files the requests it makes in the run', async () => {
            asked([]);

            await runMonitor([batman1]);

            expect(mocks.requestCreate).toHaveBeenCalledWith(expect.objectContaining({
                data: expect.objectContaining({ isAnnual: false, attachedVolumeId: null })
            }));
        });
    });

    it('re-searches parked MANUAL_DDL and dead STALLED requests on the awaiting cadence, leaving live retries to the cron', async () => {
        // No candidates → the first request.findMany call is the UNRELEASED sweep, the second is
        // the parked/dead sweep (this is the one under test).
        mocks.requestFindMany
            .mockResolvedValueOnce([]) // Phase 3: UNRELEASED
            .mockResolvedValueOnce([   // Phase 3b: parked (already cadence+snooze filtered by the query)
                { id: 'r_manual', volumeId: null, activeDownloadName: 'X-Men #5', status: 'MANUAL_DDL', retryCount: 0, downloadLink: 'https://getcomics.org/dls/x' },
                { id: 'r_terminal', volumeId: null, activeDownloadName: 'X-Men #6', status: 'STALLED', retryCount: 3, downloadLink: 'https://host/file' },
                { id: 'r_nolink', volumeId: null, activeDownloadName: 'X-Men #7', status: 'STALLED', retryCount: 0, downloadLink: null },
                { id: 'r_live', volumeId: null, activeDownloadName: 'X-Men #8', status: 'STALLED', retryCount: 1, downloadLink: 'https://host/live' }
            ])
            .mockResolvedValueOnce([]); // Phase 3c: the fresh-release pass (calendar fix A)
        await runMonitor([]);

        // The three dead ones go back to PENDING with a fresh retry budget and a new search…
        for (const id of ['r_manual', 'r_terminal', 'r_nolink']) {
            expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
                where: { id },
                data: expect.objectContaining({ status: 'PENDING', retryCount: 0 })
            }));
        }
        expect(mocks.searchAndDownload).toHaveBeenCalledTimes(3);
        // …but a STALLED with retries left AND an http link belongs to the 60s cron, not this sweep.
        expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r_live' } }));
    });

    // beta.040: a parked manga list import (no series) is searched again as manga, and the sweep reads the
    // source it needs to know that.
    it('re-searches a parked AniList or MyAnimeList list import as manga, and anything else series-less as a comic', async () => {
        mocks.requestFindMany
            .mockResolvedValueOnce([]) // Phase 3: UNRELEASED
            .mockResolvedValueOnce([   // Phase 3b: parked
                { id: 'r_ani', volumeId: '0', metadataSource: 'ANILIST', activeDownloadName: 'Chainsaw Man v01', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
                { id: 'r_mal', volumeId: '0', metadataSource: 'MAL', activeDownloadName: 'Berserk v01', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
                { id: 'r_cv', volumeId: '0', metadataSource: 'COMICVINE', activeDownloadName: 'Saga #61', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
            ])
            .mockResolvedValueOnce([]); // Phase 3c
        await runMonitor([]);

        type FindArgs = { where?: { status?: { in?: string[] } }; select?: Record<string, boolean> } | undefined;
        const parkedQuery = (mocks.requestFindMany.mock.calls as unknown as [FindArgs][]).map(c => c[0]).find(a => a?.where?.status?.in?.includes('MANUAL_DDL'));
        expect(parkedQuery?.select?.metadataSource).toBe(true);
        const mangaFlag = (id: string) => (mocks.searchAndDownload.mock.calls as unknown as unknown[][]).find(c => c[0] === id)?.[4];
        expect(mangaFlag('r_ani')).toBe(true);
        expect(mangaFlag('r_mal')).toBe(true);
        expect(mangaFlag('r_cv')).toBe(false);
    });

    // A search that found nothing anywhere is NOT_FOUND now; AWAITING_RELEASE is only the dateless park.
    // Both are waiting states, so the parked sweep has to re-search either.
    it('re-searches NOT_FOUND requests on the awaiting cadence too', async () => {
        mocks.requestFindMany
            .mockResolvedValueOnce([]) // Phase 3: UNRELEASED
            .mockResolvedValueOnce([   // Phase 3b: parked
                { id: 'r_nf', volumeId: null, activeDownloadName: 'Saga #61', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
            ])
            .mockResolvedValueOnce([]); // Phase 3c: the fresh-release pass
        await runMonitor([]);

        type FindArgs = { where?: { status?: { in?: string[] } } } | undefined;
        const parkedQuery = (mocks.requestFindMany.mock.calls as unknown as [FindArgs][])
            .map(c => c[0])
            .find(a => a?.where?.status?.in?.includes('MANUAL_DDL'));
        expect(parkedQuery?.where?.status?.in).toEqual(expect.arrayContaining(['NOT_FOUND', 'AWAITING_RELEASE']));
        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'r_nf' },
            data: expect.objectContaining({ status: 'PENDING', retryCount: 0 })
        }));
        expect(mocks.searchAndDownload).toHaveBeenCalledTimes(1);
    });

    // beta.009: a parked request whose issue reached the library some other way (a Smart Matcher match,
    // a file dropped in and scanned) was searched again on the awaiting cadence - and downloaded a second
    // time once a source had it. The monitor closes those first, before anything reads a request.
    it('closes the requests whose issue is already in the library before it re-searches anything', async () => {
        mocks.closeFulfilledParked.mockResolvedValueOnce(2);
        mocks.requestFindMany.mockImplementation(async () => []);
        await runMonitor([{
            volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'Spawn #360', issue_number: '360',
            issue_year: '2026', is_released: true, has_date: true, publisher: 'Image', is_manga: false, image_url: null
        }]);

        expect(mocks.closeFulfilledParked).toHaveBeenCalledTimes(1);
        const closedAt = mocks.closeFulfilledParked.mock.invocationCallOrder[0];
        expect(Math.min(...mocks.requestFindMany.mock.invocationCallOrder)).toBeGreaterThan(closedAt);
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                jobType: 'SERIES_MONITOR',
                message: expect.stringMatching(/\[CLOSED\] 2 request\(s\) whose issue is already in the library[\s\S]*2 closed/),
            })
        }));
    });

    it('still re-searches the parked requests when closing the fulfilled ones fails', async () => {
        mocks.closeFulfilledParked.mockRejectedValueOnce(new Error('database is locked'));
        mocks.requestFindMany
            .mockResolvedValueOnce([]) // Phase 3: UNRELEASED
            .mockResolvedValueOnce([   // Phase 3b: parked
                { id: 'r_nf', volumeId: null, activeDownloadName: 'Saga #61', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
            ])
            .mockResolvedValueOnce([]); // Phase 3c: the fresh-release pass
        await runMonitor([]);

        expect(mocks.searchAndDownload).toHaveBeenCalledTimes(1);
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ jobType: 'SERIES_MONITOR', status: 'COMPLETED' })
        }));
    });

    // Calendar fix A (beta.040): the monitor searches a new issue on its release date, and GetComics and the
    // indexers usually post it a day or two later - so that first search often finds nothing (NOT_FOUND), and
    // the parked sweep above waited awaiting_retry_days (7) to look again. A NOT_FOUND request whose issue came
    // out in the last 14 days is searched again on every run instead, at most every 12 hours.
    describe('a just-released issue no source had yet (calendar fix A)', () => {
        type FindArgs = { where?: { status?: unknown; updatedAt?: { lt?: Date; gte?: Date }; OR?: unknown } } | undefined;
        const day = 86_400_000;
        const isoDaysAgo = (n: number) => new Date(Date.now() - n * day).toISOString().slice(0, 10);
        const freshQuery = (a: FindArgs) => a?.where?.status === 'NOT_FOUND';
        /** The fresh pass's pool answers `rows`; every other request query answers nothing. */
        const pool = (rows: Array<{ id: string; volumeId: string | null; activeDownloadName: string }>) =>
            mocks.requestFindMany.mockImplementation(async (a: FindArgs) => (freshQuery(a) ? rows : []));
        /** Saga (v1) with #61 released on `releaseDate` - the row the request's issue is looked up in. */
        const sagaWith61 = (releaseDate: string | null) => mocks.seriesFindMany.mockResolvedValueOnce([
            { id: 's1', metadataId: 'v1', name: 'Saga', publisher: 'Image', isManga: false,
              issues: [{ number: '61', releaseDate, attachedVolumeId: null, attachedVolume: null }] },
        ]);
        const saga61 = { id: 'r_new', volumeId: 'v1', activeDownloadName: 'Saga #61' };
        const freshArgs = () => (mocks.requestFindMany.mock.calls as unknown as [FindArgs][]).map(c => c[0]).find(freshQuery);

        // Later tests get the request queries' answer they had before this block ("nothing").
        afterEach(() => { mocks.requestFindMany.mockImplementation(async () => []); });

        it('searches it again on this run, with its own year, at the background tier', async () => {
            const released = isoDaysAgo(3);
            pool([saga61]);
            sagaWith61(released);

            await runMonitor([]);

            expect(mocks.requestUpdate).toHaveBeenCalledWith({ where: { id: 'r_new' }, data: { status: 'PENDING', retryCount: 0, holdCount: 0, progress: 0 } });
            expect(mocks.searchAndDownload).toHaveBeenCalledWith('r_new', 'Saga #61', released.slice(0, 4), 'Image', false, false, JOB_PRIORITY.BACKGROUND);
            expect(mocks.jobLogCreate).toHaveBeenCalledWith(expect.objectContaining({
                data: expect.objectContaining({
                    jobType: 'SERIES_MONITOR',
                    message: expect.stringMatching(/\[FRESH\] Re-searched 1 just-released request\(s\)[\s\S]*1 just-released re-searched/),
                }),
            }));
        });

        it('asks only for NOT_FOUND requests last searched 12+ hours ago, not yet due for the slow sweep, and not snoozed', async () => {
            const previous = mocks.systemSettingFindUnique.getMockImplementation();
            mocks.systemSettingFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
                where.key === 'awaiting_retry_days' ? { value: '3' } : null);
            try {
                pool([]);
                const before = Date.now();

                await runMonitor([]);

                const where = freshArgs()?.where;
                expect(where?.status).toBe('NOT_FOUND');
                const lt = where?.updatedAt?.lt?.getTime() ?? 0;
                const gte = where?.updatedAt?.gte?.getTime() ?? 0;
                expect(Math.abs(lt - (before - 12 * 60 * 60 * 1000))).toBeLessThan(60_000);
                // The slow sweep takes everything older than awaiting_retry_days (3 here): never both passes.
                expect(Math.abs(gte - (before - 3 * day))).toBeLessThan(60_000);
                expect(where?.OR).toEqual([{ snoozedUntil: null }, { snoozedUntil: { lt: expect.any(Date) } }]);
                expect(mocks.searchAndDownload).not.toHaveBeenCalled();
            } finally {
                mocks.systemSettingFindUnique.mockImplementation(previous ?? (async () => undefined));
            }
        });

        it('leaves an issue released more than two weeks ago to the slow sweep', async () => {
            pool([saga61]);
            sagaWith61(isoDaysAgo(20));

            await runMonitor([]);

            expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r_new' } }));
            expect(mocks.searchAndDownload).not.toHaveBeenCalled();
        });

        it("doesn't search an issue whose date is still ahead", async () => {
            pool([saga61]);
            sagaWith61(isoDaysAgo(-3));

            await runMonitor([]);

            expect(mocks.searchAndDownload).not.toHaveBeenCalled();
        });

        it('leaves a request alone when its issue has no date, or no row in the library', async () => {
            pool([saga61, { id: 'r_other', volumeId: 'v9', activeDownloadName: 'Paper Girls #1' }]);
            sagaWith61(null);

            await runMonitor([]);

            expect(mocks.requestUpdate).not.toHaveBeenCalled();
            expect(mocks.searchAndDownload).not.toHaveBeenCalled();
        });
    });

    // A monitor run can queue hundreds of searches at once (every new issue, plus every parked request
    // past the awaiting cadence). Nobody is waiting on any one of them, so all five of its search paths
    // go to the back: a request someone makes in the meantime must not queue behind the whole run.
    it('queues every search it starts at the background tier, behind anything a person asked for', async () => {
        mocks.requestFindMany
            .mockResolvedValueOnce([   // the candidates' dedup: #358 was requested while unreleased
                { id: 'req_up', volumeId: 'v1', activeDownloadName: 'Spawn #358', issueNumber: '358', status: 'UNRELEASED' }
            ])
            .mockResolvedValueOnce([   // Phase 3: an UNRELEASED request whose issue is out by now
                { id: 'req_unrel', volumeId: 'v2', activeDownloadName: 'Saga #70' }
            ])
            .mockResolvedValueOnce([   // Phase 3b: a parked request past the awaiting cadence
                { id: 'req_park', volumeId: null, activeDownloadName: 'X-Men #5', status: 'MANUAL_DDL', retryCount: 0, downloadLink: 'https://getcomics.org/dls/x' }
            ])
            .mockResolvedValueOnce([]); // Phase 3c: the fresh-release pass (its own BACKGROUND check is below)
        mocks.seriesFindMany.mockResolvedValueOnce([
            { id: 's2', metadataId: 'v2', publisher: 'Image', isManga: false, issues: [{ number: '70', releaseDate: '2020-01-01' }] }
        ]);

        await runMonitor([
            { volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'Spawn #358', issue_number: '358',
              issue_year: '2026', is_released: true, has_date: true, publisher: 'Image', is_manga: false, image_url: null },
            { volume_id: 'v1', metadata_source: 'COMICVINE', search_name: 'Spawn #359', issue_number: '359',
              issue_year: '2026', is_released: true, has_date: true, publisher: 'Image', is_manga: false, image_url: null }
        ]);

        const searched = mocks.searchAndDownload.mock.calls.map(c => c[0]).sort();
        expect(searched).toEqual(['new_req', 'req_park', 'req_unrel', 'req_up']);
        for (const call of mocks.searchAndDownload.mock.calls) {
            expect(call[6]).toBe(JOB_PRIORITY.BACKGROUND);
        }
    });

    // #255: a Special's request carries the parent's volume, so the parent's rows hold both "#1"s. The
    // UNRELEASED upgrade reads the Special's own date, never the run's #1 that happens to come first.
    it("upgrades a Special's UNRELEASED request by the Special's own release date, not the run's #1 (#255)", async () => {
        const arkM = { name: 'Absolute Batman: Ark-M', kind: 'SPECIAL' };
        mocks.requestFindMany
            .mockResolvedValueOnce([   // Phase 3: two Specials' requests, filed under their parents' volumes
                { id: 'req_later', volumeId: 'v1', activeDownloadName: 'Absolute Batman: Ark-M #1' },
                { id: 'req_out', volumeId: 'v2', activeDownloadName: 'Absolute Batman: Ark-M #1' }
            ])
            .mockResolvedValueOnce([]) // Phase 3b
            .mockResolvedValueOnce([]); // Phase 3c: the fresh-release pass
        mocks.seriesFindMany.mockResolvedValueOnce([
            // v1: the run's #1 is long out, the Special's #1 is not.
            { id: 's1', metadataId: 'v1', name: 'Absolute Batman', publisher: 'DC Comics', isManga: false, issues: [
                { number: '1', releaseDate: '2024-10-09', attachedVolumeId: null, attachedVolume: null },
                { number: '1', releaseDate: '2099-01-01', attachedVolumeId: 'av_arkm', attachedVolume: arkM }
            ] },
            // v2: the Special's #1 is out, and is searched with its own year.
            { id: 's2', metadataId: 'v2', name: 'Absolute Batman', publisher: 'DC Comics', isManga: false, issues: [
                { number: '1', releaseDate: '2024-10-09', attachedVolumeId: null, attachedVolume: null },
                { number: '1', releaseDate: '2026-02-04', attachedVolumeId: 'av_arkm2', attachedVolume: arkM }
            ] }
        ]);

        await runMonitor([]);

        expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'req_later' } }));
        expect(mocks.searchAndDownload.mock.calls.map(c => [c[0], c[2]])).toEqual([['req_out', '2026']]);
    });

    // 15D: a request that says its lane waits for that lane's row of its number. An annual volume's #1
    // is not the run's #1, nor another annual volume's; a trade's request names no number (beta.014),
    // so its stored one is read.
    describe("the sweeps read a request's own lane (15D)", () => {
        type FindArgs = { where?: { status?: unknown }; select?: Record<string, unknown> } | undefined;
        const queries = () => (mocks.requestFindMany.mock.calls as unknown as [FindArgs][]).map(c => c[0]);
        /** Phase 3 asks for UNRELEASED, Phase 3c for NOT_FOUND - by name. */
        const queryFor = (status: string) => queries().find(a => a?.where?.status === status);
        /** Phase 3b asks for every parked state at once. */
        const parkedQuery = () => queries().find(a => ((a?.where?.status as { in?: string[] })?.in ?? []).includes('MANUAL_DDL'));
        const batman = (issues: Record<string, unknown>[]) => mocks.seriesFindMany.mockResolvedValueOnce([
            { id: 's1', metadataId: 'v1', name: 'Batman', publisher: 'DC Comics', isManga: false, year: 2011, issues },
        ]);
        const run1 = (releaseDate: string) => ({ number: '1', releaseDate, isAnnual: false, attachedVolumeId: null, attachedVolume: null });
        const annual1 = (volume: string, releaseDate: string) =>
            ({ number: '1', releaseDate, isAnnual: true, attachedVolumeId: volume, attachedVolume: { name: `Batman ${volume}`, kind: 'ANNUAL' } });
        const owls1 = { number: '1', releaseDate: '2012-05-09', isAnnual: false, attachedVolumeId: 'av_owls', attachedVolume: { name: 'Batman: The Court of Owls', kind: 'COLLECTED' } };

        it("upgrades an annual volume's UNRELEASED request by its own volume's date, never the run's #1", async () => {
            mocks.requestFindMany
                .mockResolvedValueOnce([   // Phase 3: two annual volumes' #1, filed under the series' volume
                    { id: 'req_96', volumeId: 'v1', activeDownloadName: 'Batman Annual #1', issueNumber: '1', isAnnual: true, attachedVolumeId: 'av_96' },
                    { id: 'req_95', volumeId: 'v1', activeDownloadName: 'Batman Annual #1', issueNumber: '1', isAnnual: true, attachedVolumeId: 'av_95' },
                ])
                .mockResolvedValueOnce([]) // Phase 3b
                .mockResolvedValueOnce([]); // Phase 3c
            batman([run1('2011-09-21'), annual1('av_96', '2099-01-01'), annual1('av_95', '1995-06-01')]);

            await runMonitor([]);

            expect(mocks.requestUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'req_96' } }));
            expect(mocks.searchAndDownload.mock.calls.map(c => [c[0], c[2]])).toEqual([['req_95', '1995']]);
            // Both waiting passes read each request's number and lane.
            for (const status of ['UNRELEASED', 'NOT_FOUND']) {
                expect(queryFor(status)?.select).toEqual(expect.objectContaining({ issueNumber: true, isAnnual: true, attachedVolumeId: true }));
            }
        });

        it("re-searches a parked request with its own lane's year: an annual volume's, a trade's by its stored number", async () => {
            mocks.requestFindMany
                .mockResolvedValueOnce([]) // Phase 3
                .mockResolvedValueOnce([   // Phase 3b: parked
                    { id: 'r_96', volumeId: 'v1', activeDownloadName: 'Batman Annual #1', issueNumber: '1', isAnnual: true, attachedVolumeId: 'av_96', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
                    { id: 'r_owls', volumeId: 'v1', activeDownloadName: 'Batman: The Court of Owls', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_owls', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
                    // The trade's second book: a name with no number would read as #1.
                    { id: 'r_owls2', volumeId: 'v1', activeDownloadName: 'Batman: The Court of Owls', issueNumber: '2', isAnnual: false, attachedVolumeId: 'av_owls', status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
                    { id: 'r_run', volumeId: 'v1', activeDownloadName: 'Batman 001-007 (digital)', issueNumber: '1', isAnnual: false, attachedVolumeId: null, status: 'NOT_FOUND', retryCount: 0, downloadLink: null },
                ])
                .mockResolvedValueOnce([]); // Phase 3c
            batman([annual1('av_95', '1995-06-01'), annual1('av_96', '1996-06-01'), owls1, { ...owls1, number: '2', releaseDate: '2013-03-13' }, run1('2011-09-21')]);

            await runMonitor([]);

            expect(mocks.searchAndDownload.mock.calls.map(c => [c[0], c[2]])).toEqual([['r_96', '1996'], ['r_owls', '2012'], ['r_owls2', '2013'], ['r_run', '2011']]);
            expect(parkedQuery()?.select).toEqual(expect.objectContaining({ issueNumber: true, isAnnual: true, attachedVolumeId: true }));
            expect(mocks.seriesFindMany).toHaveBeenCalledWith(expect.objectContaining({
                select: expect.objectContaining({ name: true, issues: { select: expect.objectContaining({ isAnnual: true, attachedVolumeId: true }) } }),
            }));
        });
    });

    // The 5-second gap between searches is kept here, as each search STARTS — not handed out as a
    // delay when it is queued, where no priority could overtake it.
    it('waits for its turn in the 5-second search spacing before asking the engine to search', async () => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_slot', status: 'PENDING', volumeId: '0', failedLinks: '[]' });
        mocks.engineFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false }) });

        await mocks.workerCb.current({
            id: 'job_slot',
            data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_slot', name: 'Saga #1', year: '2012', isManga: false, skipIndexers: false },
            updateProgress: vi.fn()
        });

        const searchIdx = mocks.engineFetch.mock.calls.findIndex((c: unknown[]) => String(c[0]).includes('/api/automation/search'));
        expect(searchIdx).toBeGreaterThanOrEqual(0);
        expect(mocks.waitForSearchSlot).toHaveBeenCalledTimes(1);
        expect(mocks.waitForSearchSlot.mock.invocationCallOrder[0]).toBeLessThan(mocks.engineFetch.mock.invocationCallOrder[searchIdx]);
    });

    // #189 Phase 3 made the page sweep chain itself in 5-file chunks so the one worker is never held
    // for a whole sweep. Since searches carry a priority (#249), a chunk queued WITHOUT one would jump
    // every search until the sweep ends; at the top tier it alternates with the searches people asked for.
    it('queues the next page-sweep chunk at the top tier, so the searches people asked for alternate with it', async () => {
        initWorker();
        type SweepChunk = { runId: string; processed: number };
        mocks.processPageSweepChunk.mockImplementationOnce(async (data: SweepChunk, enqueueNext: (next: SweepChunk) => Promise<unknown>) => {
            await enqueueNext({ ...data, processed: 5 });
        });

        await mocks.workerCb.current({ id: 'job_sweep', data: { type: 'PAGE_SWEEP', runId: 'run1', processed: 0 }, updateProgress: vi.fn() });

        expect(mocks.queueAdd).toHaveBeenCalledWith(
            'PAGE_SWEEP',
            expect.objectContaining({ runId: 'run1', processed: 5 }),
            expect.objectContaining({ jobId: 'PAGE_SWEEP_run1_5', priority: JOB_PRIORITY.REQUESTED })
        );
    });

    // ==== Pack guard: packs bypass the single-issue number check and the off-series reverse
    // guard, so they must not be considered for an issue too fresh for any pack to contain. ====

    const runSearchWithReleaseDate = async (releaseDate: string, engineAnswer: Record<string, unknown> = { success: false }) => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_p', status: 'PENDING', volumeId: '101', metadataSource: 'COMICVINE', activeDownloadName: 'Spawn #360', failedLinks: '[]' });
        mocks.seriesFindFirst.mockResolvedValue({ id: 's1', metadataId: '101', metadataSource: 'COMICVINE' });
        mocks.issueCount.mockResolvedValue(0); // zero files owned → packs would normally be allowed
        mocks.issueFindMany.mockResolvedValue([{ number: '360', releaseDate }]);
        mocks.engineFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => engineAnswer });

        await mocks.workerCb.current({
            id: 'job_search_pack',
            data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_p', name: 'Spawn #360', year: '2026', isManga: false, publisher: 'Image', skipIndexers: false },
            updateProgress: vi.fn()
        });

        const searchCall = mocks.engineFetch.mock.calls.find((c: any[]) => String(c[0]).includes('/api/automation/search'));
        return JSON.parse(searchCall![1].body);
    };

    it('parks a released issue that no source had as NOT_FOUND, not AWAITING_RELEASE', async () => {
        const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        await runSearchWithReleaseDate(lastYear);

        // An engine that sends no per-source summary (an older one) still leaves a reason.
        expect(mocks.requestUpdateMany).toHaveBeenCalledWith({
            where: openRequest('req_p'), data: { status: 'NOT_FOUND', statusNote: 'Searched every enabled source; none had it.' }
        });
        expect(mocks.requestUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'AWAITING_RELEASE' }) }));
    });

    // beta.008: WHY it wasn't found - the engine's per-source summary becomes the request's note.
    it("keeps the engine's per-source summary as the NOT_FOUND request's note", async () => {
        const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        await runSearchWithReleaseDate(lastYear, { success: false, search_note: 'GetComics: nothing found · Prowlarr: 12 results, none matched' });

        expect(mocks.requestUpdateMany).toHaveBeenCalledWith({
            where: openRequest('req_p'), data: { status: 'NOT_FOUND', statusNote: 'GetComics: nothing found · Prowlarr: 12 results, none matched' }
        });
    });

    it("keeps a stall's reason as its note, without the alert's bold markers", async () => {
        const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        await runSearchWithReleaseDate(lastYear, {
            success: false, stall_for_review: true, stall_reason: 'GetComics lists **Spawn #360** only on a multi-pack page.'
        });

        expect(mocks.requestUpdateMany).toHaveBeenCalledWith({
            where: openRequest('req_p'), data: { status: 'STALLED', statusNote: 'GetComics lists Spawn #360 only on a multi-pack page.' }
        });
    });

    it('disables packs when the requested issue is brand-new (released < 30 days ago)', async () => {
        const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const body = await runSearchWithReleaseDate(tenDaysAgo);
        expect(body.allow_packs).toBe(false);
    });

    it('keeps packs allowed for a zero-file series when the issue is old enough', async () => {
        const body = await runSearchWithReleaseDate('2019-05-01');
        expect(body.allow_packs).toBe(true);
    });

    // ==== #202: the engine anchors PACK candidates on series_year (beta.069), but the queue was
    // filling that field from the job's per-issue year — "Batman '66 (Collection) (2013-2018)"
    // passed ±1 against 2012-2014 issue years of Batman (2011); against 2011 it fails. The Series
    // row's start year is already fetched for the pack decision — send it.
    it('sends the Series start year as series_year while year keeps the per-issue anchor (#202)', async () => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_sy', status: 'PENDING', volumeId: '101', metadataSource: 'COMICVINE', activeDownloadName: 'Batman #5', failedLinks: '[]' });
        mocks.seriesFindFirst.mockResolvedValue({ id: 's1', metadataId: '101', metadataSource: 'COMICVINE', year: 2011 });
        mocks.issueCount.mockResolvedValue(0);
        mocks.issueFindMany.mockResolvedValue([{ number: '5', releaseDate: '2012-03-14' }]);
        mocks.engineFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false }) });

        // Volume-request child jobs are enqueued with the ISSUE's year (log-proven shape).
        await mocks.workerCb.current({
            id: 'job_series_year',
            data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_sy', name: 'Batman #5', year: '2012', isManga: false, skipIndexers: false },
            updateProgress: vi.fn()
        });

        const searchCall = mocks.engineFetch.mock.calls.find((c: any[]) => String(c[0]).includes('/api/automation/search'));
        const body = JSON.parse(searchCall![1].body);
        expect(body.year).toBe('2012');        // per-issue lane: the long-running-series anchor, untouched
        expect(body.series_year).toBe('2011'); // pack lane: the series start year the anchor was designed for
    });

    // #255: a missing Special is requested under its parent's volume, so the search worker finds the
    // requested issue's row among the parent's. "Absolute Batman: Ark-M #1" is the Special's #1 (2026),
    // not the run's #1 (2024): GetComics drops a post more than a year off the requested year.
    describe("the requested issue's year (#255)", () => {
        const searchYearFor = async (requestName: string) => {
            initWorker();
            mocks.requestFindUnique.mockResolvedValue({ id: 'req_sp', status: 'PENDING', volumeId: '160294', metadataSource: 'COMICVINE', activeDownloadName: requestName, failedLinks: '[]' });
            mocks.seriesFindFirst.mockResolvedValue({ id: 's1', name: 'Absolute Batman', metadataId: '160294', metadataSource: 'COMICVINE', year: 2024 });
            mocks.issueCount.mockResolvedValue(1);
            mocks.issueFindMany.mockResolvedValue([
                // The Special's #1 is listed first, so the run's own lookup can't pass by luck.
                { number: '1', releaseDate: '2026-02-04', attachedVolumeId: 'av_arkm', attachedVolume: { name: 'Absolute Batman: Ark-M', kind: 'SPECIAL' } },
                { number: '1', releaseDate: '2024-10-09', attachedVolumeId: null, attachedVolume: null },
            ]);
            mocks.engineFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false }) });
            await mocks.workerCb.current({
                id: 'job_special_year',
                data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_sp', name: requestName, year: '2024', isManga: false, skipIndexers: false },
                updateProgress: vi.fn()
            });
            const searchCall = mocks.engineFetch.mock.calls.find((c: any[]) => String(c[0]).includes('/api/automation/search'));
            return JSON.parse(searchCall![1].body).year;
        };

        it("asks the engine for the Special's own year", async () => {
            expect(await searchYearFor('Absolute Batman: Ark-M #1')).toBe('2026');
        });

        it("keeps the run's year for the run's own #1", async () => {
            expect(await searchYearFor('Absolute Batman #1')).toBe('2024');
        });
    });

    // 15D: the search year of a request that says its lane is its lane's row's - an annual volume's
    // own year, a trade's (whose name carries no number since beta.014: its stored one is read).
    describe("the requested issue's year: the lane a request is for (15D)", () => {
        const searchYearFor = async (req: Record<string, unknown>) => {
            initWorker();
            mocks.requestFindUnique.mockResolvedValue({ id: 'req_ln', status: 'PENDING', volumeId: '796', metadataSource: 'COMICVINE', failedLinks: '[]', ...req });
            mocks.seriesFindFirst.mockResolvedValue({ id: 's1', name: 'Batman', metadataId: '796', metadataSource: 'COMICVINE', year: 2011 });
            mocks.issueCount.mockResolvedValue(1);
            mocks.issueFindMany.mockResolvedValue([
                // The lanes' rows first, so the run's own lookup can't pass by luck.
                { number: '1', releaseDate: '1995-06-01', isAnnual: true, attachedVolumeId: 'av_95', attachedVolume: { name: "Batman '95", kind: 'ANNUAL' } },
                { number: '1', releaseDate: '1996-06-01', isAnnual: true, attachedVolumeId: 'av_96', attachedVolume: { name: "Batman '96", kind: 'ANNUAL' } },
                { number: '1', releaseDate: '2012-05-09', isAnnual: false, attachedVolumeId: 'av_owls', attachedVolume: { name: 'Batman: The Court of Owls', kind: 'COLLECTED' } },
                { number: '1', releaseDate: '2011-09-21', isAnnual: false, attachedVolumeId: null, attachedVolume: null },
            ]);
            mocks.engineFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false }) });
            await mocks.workerCb.current({
                id: 'job_lane_year',
                data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_ln', name: req.activeDownloadName, year: '2011', isManga: false, skipIndexers: false },
                updateProgress: vi.fn()
            });
            const searchCall = mocks.engineFetch.mock.calls.find((c: any[]) => String(c[0]).includes('/api/automation/search'));
            return JSON.parse(searchCall![1].body).year;
        };

        it("asks the engine for an annual volume's own year", async () => {
            expect(await searchYearFor({ activeDownloadName: 'Batman Annual #1', issueNumber: '1', isAnnual: true, attachedVolumeId: 'av_96' })).toBe('1996');
        });

        it("asks for a trade's own year, by its stored number - its name has none", async () => {
            expect(await searchYearFor({ activeDownloadName: 'Batman: The Court of Owls', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_owls' })).toBe('2012');
        });

        it("keeps the run's year for the run's request, whatever the annuals listed first", async () => {
            expect(await searchYearFor({ activeDownloadName: 'Batman #1', issueNumber: '1', isAnnual: false, attachedVolumeId: null })).toBe('2011');
        });
    });

    it('parks the request as STALLED when every DDL hoster candidate fails (no more orphaned DOWNLOADING)', async () => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_ddl', status: 'PENDING', volumeId: '0', failedLinks: '[]' });
        mocks.systemSettingFindMany.mockResolvedValue([]);
        mocks.requestFindFirst.mockResolvedValue(null); // no duplicate download
        mocks.requestFindMany.mockResolvedValue([]); // …and nothing holds this link either
        mocks.downloadDirectFile.mockResolvedValue(false); // every hoster fails
        mocks.engineFetch.mockResolvedValueOnce({
            ok: true, status: 200,
            json: async () => ({
                success: true,
                best_match: { title: 'Spawn 360', protocol: 'ddl', downloadUrl: 'https://mediafire.com/x', indexer: 'mediafire' },
                ddl_candidates: [{ url: 'https://mediafire.com/x', hoster: 'mediafire' }]
            })
        });

        await mocks.workerCb.current({
            id: 'job_search_ddl',
            data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_ddl', name: 'Spawn #360', year: '2026', isManga: false, publisher: 'Image', skipIndexers: false },
            updateProgress: vi.fn()
        });

        // The hoster loop is detached — wait for it to park the request. The mediafire URL matches
        // neither manual-hold pattern, so the request must land STALLED (not stay DOWNLOADING).
        await vi.waitFor(() => {
            expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
                where: openRequest('req_ddl'),
                data: expect.objectContaining({ status: 'STALLED', progress: 0 })
            }));
        });
    });

    // ==== #287 (Tobechukwu-Njoku): GetComics answered 429 for every hoster's link when many requests
    // started together. All the hosters failed, a getcomics.org/dls/ link was among them, so the
    // request was held for a manual click - into the same throttle. A rate limit is gone in minutes:
    // the request goes to the retry cron instead.
    describe('#287: every hoster failed', () => {
        const ddlSearch = (requestId: string, candidates: { url: string; hoster: string }[]) => {
            mocks.engineFetch.mockResolvedValueOnce({
                ok: true, status: 200,
                json: async () => ({
                    success: true,
                    best_match: { title: 'Saga 061', protocol: 'ddl', downloadUrl: candidates[0].url, indexer: candidates[0].hoster },
                    ddl_candidates: candidates,
                }),
            });
            return mocks.workerCb.current({
                id: `job_${requestId}`,
                data: { type: 'SEARCH_AND_DOWNLOAD', requestId, name: 'Saga #61', year: '2012', isManga: false, publisher: 'Image', skipIndexers: false },
                updateProgress: vi.fn(),
            });
        };
        const parks = () => mocks.requestUpdateMany.mock.calls.map((c: any[]) => c[0]?.data).filter((d: any) => d?.status === 'STALLED' || d?.status === 'MANUAL_DDL');
        const setup = (id: string) => {
            initWorker();
            mocks.requestFindUnique.mockResolvedValue({ id, status: 'PENDING', volumeId: '0', failedLinks: '[]' });
            mocks.systemSettingFindMany.mockResolvedValue([]);
            mocks.requestFindFirst.mockResolvedValue(null);
            mocks.requestFindMany.mockResolvedValue([]);
        };

        it('on a GetComics rate limit, parks it STALLED for the retry cron with GetComics\' own link, not for a manual download', async () => {
            setup('req_rl');
            mocks.downloadDirectFile
                .mockRejectedValueOnce(new Error('GetComics redirect could not be resolved: GetComics rate limited (429) the redirect link after backoff retries'))
                .mockRejectedValueOnce(new Error('GetComics rate limited (429) the download link; deferring for a later retry.'));

            await ddlSearch('req_rl', [
                { url: 'https://getcomics.org/dls/pd-1', hoster: 'pixeldrain' },
                { url: 'https://getcomics.org/dls/main-1', hoster: 'getcomics_main' },
            ]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(parks()[0]).toEqual(expect.objectContaining({
                status: 'STALLED', progress: 0, downloadLink: 'https://getcomics.org/dls/main-1',
                statusNote: expect.stringMatching(/rate limit/i),
            }));
        });

        it('keeps the first link when none of them is GetComics\' own', async () => {
            setup('req_rl2');
            mocks.downloadDirectFile.mockRejectedValue(new Error('GetComics redirect could not be resolved: GetComics rate limited (429) the redirect link after backoff retries'));

            await ddlSearch('req_rl2', [
                { url: 'https://getcomics.org/dls/pd-2', hoster: 'pixeldrain' },
                { url: 'https://getcomics.org/dls/mf-2', hoster: 'mediafire' },
            ]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            // beta.035: held for the hoster it waits on - the download check's retry goes through it.
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'STALLED', downloadLink: 'https://getcomics.org/dls/pd-2', heldFor: 'pixeldrain' }));
        });

        // ==== beta.035: paused services, Cloudflare blocks and one alert per request.
        const pauseRow = (reason: string) => ({ key: 'download_pause_getcomics', value: JSON.stringify({ blockedUntil: Date.now() + 20 * 60_000, reason, since: Date.now(), strikes: 1, updatedAt: Date.now() }) });
        const CF = "GetComics' Cloudflare check blocked the download (Cloudflare blocked: the solver's clearance didn't pass).";

        it('a GetComics rate limit is held for its hoster, counted, and sends no alert', async () => {
            setup('req_rl3');
            mocks.downloadDirectFile.mockRejectedValue(new Error('GetComics rate limited (429) the download link; deferring for a later retry.'));

            await ddlSearch('req_rl3', [{ url: 'https://getcomics.org/dls/main-5', hoster: 'getcomics_main' }]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'STALLED', heldFor: 'getcomics_main', holdCount: 1 }));
            expect(mocks.downloadDirectFile).toHaveBeenCalledWith(expect.any(String), expect.any(String), undefined, 'req_rl3', 'getcomics_main', { inLoop: true });
            expect(discordSendAlert).not.toHaveBeenCalled();
        });

        it('skips every link on a paused service and holds the request for the pause, trying nothing', async () => {
            setup('req_paused');
            mocks.systemSettingFindMany.mockResolvedValue([pauseRow('rate_limited')]);

            await ddlSearch('req_paused', [
                { url: 'https://getcomics.org/dls/pd-6', hoster: 'pixeldrain' },
                { url: 'https://getcomics.org/dls/main-6', hoster: 'getcomics_main' },
            ]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'STALLED', downloadLink: 'https://getcomics.org/dls/main-6', heldFor: 'getcomics_main', holdCount: 0 }));
        });

        it('still tries the CDN while GetComics is paused', async () => {
            setup('req_cdn');
            mocks.systemSettingFindMany.mockResolvedValue([pauseRow('rate_limited')]);
            mocks.downloadDirectFile.mockResolvedValue(true);

            await ddlSearch('req_cdn', [
                { url: 'https://getcomics.org/dls/main-7', hoster: 'getcomics_main' },
                { url: 'https://comicfiles.ru/saga-061.cbz', hoster: 'getcomics_direct' },
            ]);

            await vi.waitFor(() => expect(mocks.downloadDirectFile).toHaveBeenCalledTimes(1));
            expect(mocks.downloadDirectFile.mock.calls[0][0]).toBe('https://comicfiles.ru/saga-061.cbz');
        });

        // The loop is a fresh search: it starts the count over, so its pass is always the first. The third
        // pass comes from the download check's retries (download-clients-direct.test.ts).
        it('a Cloudflare block is held for GetComics\' Cloudflare pause, counted as the first pass, with no alert', async () => {
            setup('req_cf1');
            mocks.downloadDirectFile.mockRejectedValue(new Error(CF));

            await ddlSearch('req_cf1', [{ url: 'https://getcomics.org/dls/main-8', hoster: 'getcomics_main' }]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'STALLED', heldFor: 'getcomics_main', holdCount: 1, statusNote: expect.stringMatching(/Cloudflare/) }));
            expect(mocks.systemSettingUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: 'download_pause_getcomics' } }));
            expect(discordSendAlert).not.toHaveBeenCalled();
            expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'DOWNLOADING', holdCount: 0 }) }));
        });

        it('a hoster on its download limit, with no other link left, waits for the limit', async () => {
            setup('req_quota');
            mocks.downloadDirectFile.mockRejectedValue(new HeldDownloadError('Failed to resolve pixeldrain link: limit', 'quota', 'pixeldrain'));

            await ddlSearch('req_quota', [{ url: 'https://pixeldrain.com/u/q', hoster: 'pixeldrain' }]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'STALLED', heldFor: 'pixeldrain', downloadLink: 'https://pixeldrain.com/u/q', statusNote: expect.stringMatching(/download limit/) }));
        });

        it('a request every hoster failed for alerts once, not once per hoster', async () => {
            setup('req_all');
            mocks.downloadDirectFile.mockRejectedValue(new Error('connection reset'));

            await ddlSearch('req_all', [
                { url: 'https://www.mediafire.com/file/a', hoster: 'mediafire' },
                { url: 'https://rootz.so/b', hoster: 'rootz' },
            ]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'STALLED' }));
            await vi.waitFor(() => expect(discordSendAlert).toHaveBeenCalledTimes(1));
            expect(discordSendAlert).toHaveBeenCalledWith('download_failed', expect.objectContaining({ title: 'Saga 061' }));
        });

        it('still holds a GetComics link for a manual download when nothing was rate limited', async () => {
            setup('req_cf');
            mocks.downloadDirectFile
                .mockRejectedValueOnce(new Error('Failed to resolve pixeldrain link: file not found'))
                .mockResolvedValueOnce(false);

            await ddlSearch('req_cf', [
                { url: 'https://getcomics.org/dls/pd-3', hoster: 'pixeldrain' },
                { url: 'https://getcomics.org/dls/main-3', hoster: 'getcomics_main' },
            ]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'MANUAL_DDL', downloadLink: 'https://getcomics.org/dls/pd-3' }));
        });

        // beta.032: PixelDrain's download limit is a quota, not a GetComics throttle. Its message must
        // never land in the rate-limit lane, whose retries go without a hoster and blame GetComics.
        it.each([
            ['without an API key', PIXELDRAIN_LIMIT_FREE],
            ['with an API key', PIXELDRAIN_LIMIT_WITH_KEY],
        ])('a PixelDrain download limit (%s) is an ordinary hoster failure, not a GetComics rate limit', async (_label, text) => {
            setup('req_pd');
            mocks.downloadDirectFile
                .mockRejectedValueOnce(new Error(`Failed to resolve pixeldrain link: ${text}`))
                .mockResolvedValueOnce(false);

            await ddlSearch('req_pd', [
                { url: 'https://getcomics.org/dls/pd-4', hoster: 'pixeldrain' },
                { url: 'https://getcomics.org/dls/main-4', hoster: 'getcomics_main' },
            ]);

            await vi.waitFor(() => expect(parks()).toHaveLength(1));
            expect(parks()[0]).toEqual(expect.objectContaining({ status: 'MANUAL_DDL', downloadLink: 'https://getcomics.org/dls/pd-4' }));
            expect(parks()[0].statusNote ?? '').not.toMatch(/rate limit/i);
        });
    });

    // ==== beta.011: a running search never reopens a request a person closed meanwhile. Every search
    // is queued for a PENDING request; it waits its turn (the 5-second spacing), then the engine
    // searches for seconds to minutes - time enough to cancel the request in My Requests or mark it
    // completed in Request Management.

    const searchJob = (requestId: string) => mocks.workerCb.current({
        id: `job_${requestId}`,
        data: { type: 'SEARCH_AND_DOWNLOAD', requestId, name: 'Saga #61', year: '2012', isManga: false, publisher: 'Image', skipIndexers: false },
        updateProgress: vi.fn()
    });
    const engineSearches = () => mocks.engineFetch.mock.calls.filter((c: unknown[]) => String(c[0]).includes('/api/automation/search')).length;

    it('never searches for a request that was closed while its search waited in the queue', async () => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_c', status: 'CANCELLED', volumeId: '0', failedLinks: '[]' });

        await searchJob('req_c');

        expect(engineSearches()).toBe(0);
        expect(mocks.requestUpdateMany).not.toHaveBeenCalled();
        expect(mocks.requestUpdate).not.toHaveBeenCalled();
    });

    it('ends quietly when the request was deleted', async () => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue(null);

        await searchJob('req_gone');

        expect(engineSearches()).toBe(0);
        expect(mocks.requestUpdateMany).not.toHaveBeenCalled();
    });

    it('drops the answer of a search whose request was closed while it searched', async () => {
        initWorker();
        mocks.requestFindUnique
            .mockResolvedValueOnce({ id: 'req_s', status: 'PENDING', volumeId: '0', failedLinks: '[]' })  // as the search starts
            .mockResolvedValue({ id: 'req_s', status: 'CANCELLED', volumeId: '0', failedLinks: '[]' });  // as it answers
        mocks.systemSettingFindMany.mockResolvedValue([]);
        mocks.downloadClientFindMany.mockResolvedValue([{ id: 'dc1', name: 'SAB', protocol: 'usenet' }]);
        mocks.requestFindMany.mockResolvedValue([]);
        mocks.engineFetch.mockResolvedValueOnce({
            ok: true, status: 200,
            json: async () => ({
                success: true,
                best_match: { title: 'Saga 061', protocol: 'usenet', downloadUrl: 'http://nzbgeek/get/s61', guid: 'nzbgeek-s61', infoHash: null, indexer: 'NZBGeek' },
                ddl_candidates: []
            })
        });

        await searchJob('req_s');

        expect(engineSearches()).toBe(1);
        expect(mocks.addDownload).not.toHaveBeenCalled();
        expect(mocks.requestUpdateMany).not.toHaveBeenCalled();
        expect(mocks.requestUpdate).not.toHaveBeenCalled();
    });

    it('stops trying hosters once the request is closed', async () => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_h', status: 'PENDING', volumeId: '0', failedLinks: '[]' });
        mocks.systemSettingFindMany.mockResolvedValue([]);
        mocks.requestFindMany.mockResolvedValue([]);
        mocks.downloadDirectFile.mockResolvedValue(false);
        // The first hoster's claim lands; by the second the request has been cancelled.
        mocks.requestUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
        mocks.engineFetch.mockResolvedValueOnce({
            ok: true, status: 200,
            json: async () => ({
                success: true,
                best_match: { title: 'Saga 061', protocol: 'ddl', downloadUrl: 'https://mediafire.com/a', indexer: 'mediafire' },
                ddl_candidates: [{ url: 'https://mediafire.com/a', hoster: 'mediafire' }, { url: 'https://pixeldrain.com/b', hoster: 'pixeldrain' }]
            })
        });

        await searchJob('req_h');

        // The loop is detached: wait for its second claim, then give it a tick to finish.
        await vi.waitFor(() => expect(mocks.requestUpdateMany).toHaveBeenCalledTimes(2));
        await new Promise(r => setTimeout(r, 0));
        expect(mocks.downloadDirectFile).toHaveBeenCalledTimes(1);
        // No STALLED or GetComics-link park written over the closed request either.
        expect(mocks.requestUpdateMany).toHaveBeenCalledTimes(2);
    });

    it('leaves a closed request as it is when its search fails', async () => {
        initWorker();
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_f', status: 'PENDING', volumeId: '0', failedLinks: '[]' });
        mocks.engineFetch.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) });

        await searchJob('req_f');

        expect(mocks.requestUpdateMany).toHaveBeenCalledWith({ where: openRequest('req_f'), data: { status: 'STALLED' } });
        expect(mocks.requestUpdate).not.toHaveBeenCalled();
    });

    it('alerts a stall only when the stall was written', async () => {
        const lastYear = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        mocks.requestUpdateMany.mockResolvedValueOnce({ count: 0 }); // closed between the answer and the write
        await runSearchWithReleaseDate(lastYear, { success: false, stall_for_review: true, stall_reason: 'Two editions of Spawn #360.' });

        expect(notifierSendAlert).not.toHaveBeenCalledWith('download_failed', expect.anything());
    });
});

// beta.036: the manga type fill runs a chunk at a time - the next chunk queues behind whatever waits -
// and each library scan queues one for the series it added.
const mangaFillMocks = vi.hoisted(() => ({ runChunk: vi.fn(), queueFill: vi.fn(), scan: vi.fn() }));
vi.mock('@/lib/manga-type-fill', () => ({ runMangaTypeFillChunk: mangaFillMocks.runChunk, queueMangaTypeFill: mangaFillMocks.queueFill }));
vi.mock('@/lib/library-scanner', () => ({ LibraryScanner: { scan: mangaFillMocks.scan } }));

describe('Manga type fill jobs (beta.036)', () => {
    beforeEach(() => {
        (globalThis as any).omnibusWorker = null;
        mocks.queueAdd.mockClear();
        mangaFillMocks.queueFill.mockReset().mockResolvedValue(undefined);
        mangaFillMocks.scan.mockReset().mockResolvedValue(undefined);
    });

    it('queues the next chunk only while series still wait for AniList', async () => {
        initWorker();
        mangaFillMocks.runChunk.mockResolvedValueOnce(true);
        await mocks.workerCb.current({ id: 'fill_1', data: { type: 'MANGA_TYPE_FILL' }, updateProgress: vi.fn() });
        expect(mocks.queueAdd).toHaveBeenCalledWith('MANGA_TYPE_FILL', { type: 'MANGA_TYPE_FILL' }, expect.objectContaining({ priority: JOB_PRIORITY.BACKGROUND }));

        mocks.queueAdd.mockClear();
        mangaFillMocks.runChunk.mockResolvedValueOnce(false);
        await mocks.workerCb.current({ id: 'fill_2', data: { type: 'MANGA_TYPE_FILL' }, updateProgress: vi.fn() });
        expect(mocks.queueAdd).not.toHaveBeenCalled();
    });

    it('clears panel positions nobody reads in the daily clean-up, and finishes it even if that fails (beta.064)', async () => {
        initWorker();
        mocks.systemSettingFindMany.mockResolvedValue([]);
        const run = () => mocks.workerCb.current({ id: 'cc_1', data: { type: 'CACHE_CLEANUP' }, updateProgress: vi.fn() });
        const finished = expect.objectContaining({ data: expect.objectContaining({ jobType: 'CACHE_CLEANUP', status: 'COMPLETED' }) });
        panelSweep.run.mockResolvedValueOnce(3);
        await run();
        expect(panelSweep.run).toHaveBeenCalledTimes(1);
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(finished);

        mocks.jobLogCreate.mockClear();
        panelSweep.run.mockRejectedValueOnce(new Error('EACCES'));
        await run();
        expect(mocks.jobLogCreate).toHaveBeenCalledWith(finished);
    });

    it('queues a fill after a library scan', async () => {
        initWorker();
        mocks.systemSettingFindUnique.mockResolvedValue({ key: 'storage_deep_dive_last_run', value: Date.now().toString() });
        await mocks.workerCb.current({ id: 'scan_1', data: { type: 'LIBRARY_SCAN' }, updateProgress: vi.fn() });
        expect(mangaFillMocks.scan).toHaveBeenCalled();
        expect(mangaFillMocks.queueFill).toHaveBeenCalledTimes(1);
    });
});

// beta.056: the MangaUpdates link fill (MANGA_META_FILL, beta.045) and the manga verdict fill (MANGA_VERDICT_FILL,
// beta.046) run a chunk at a time - the next chunk queued behind whatever waits, none once the work is done; a
// library scan queues both, a Discover or For You sync the verdict fill five minutes later.
const mangaJobMocks = vi.hoisted(() => ({ linkChunk: vi.fn(), queueLink: vi.fn(), verdictChunk: vi.fn(), queueVerdict: vi.fn() }));
vi.mock('@/lib/manga-link', async (orig) => ({ ...(await orig<typeof import('@/lib/manga-link')>()), runMangaLinkChunk: mangaJobMocks.linkChunk, queueMangaLinkFill: mangaJobMocks.queueLink }));
vi.mock('@/lib/manga-verdict-fill', async (orig) => ({ ...(await orig<typeof import('@/lib/manga-verdict-fill')>()), runMangaVerdictFillChunk: mangaJobMocks.verdictChunk, queueMangaVerdictFill: mangaJobMocks.queueVerdict }));

describe('MangaUpdates link and manga verdict fill jobs (beta.056)', () => {
    beforeEach(() => {
        (globalThis as any).omnibusWorker = null;
        mocks.queueAdd.mockClear();
        mangaJobMocks.queueLink.mockReset().mockResolvedValue(undefined);
        mangaJobMocks.queueVerdict.mockReset().mockResolvedValue(undefined);
        mangaFillMocks.queueFill.mockReset().mockResolvedValue(undefined);
        mangaFillMocks.scan.mockReset().mockResolvedValue(undefined);
    });

    it.each([
        ['MANGA_META_FILL', mangaJobMocks.linkChunk],
        ['MANGA_VERDICT_FILL', mangaJobMocks.verdictChunk],
    ])('%s queues its next chunk only while there is more to do', async (type, chunk) => {
        initWorker();
        chunk.mockReset().mockResolvedValueOnce(true);
        await mocks.workerCb.current({ id: 'm1', data: { type }, updateProgress: vi.fn() });
        expect(chunk).toHaveBeenCalledTimes(1);
        expect(mocks.queueAdd).toHaveBeenCalledWith(type, { type }, expect.objectContaining({ priority: JOB_PRIORITY.BACKGROUND, removeOnComplete: true }));

        mocks.queueAdd.mockClear();
        chunk.mockResolvedValueOnce(false);
        await mocks.workerCb.current({ id: 'm2', data: { type }, updateProgress: vi.fn() });
        expect(mocks.queueAdd).not.toHaveBeenCalled();
    });

    it('a library scan queues the link fill and the verdict fill', async () => {
        initWorker();
        mocks.systemSettingFindUnique.mockResolvedValue({ key: 'storage_deep_dive_last_run', value: Date.now().toString() });
        await mocks.workerCb.current({ id: 'scan_2', data: { type: 'LIBRARY_SCAN' }, updateProgress: vi.fn() });
        expect(mangaJobMocks.queueLink).toHaveBeenCalledTimes(1);
        expect(mangaJobMocks.queueVerdict).toHaveBeenCalledTimes(1);
    });

    it.each(['DISCOVER_SYNC', 'FOR_YOU_SYNC'])('%s queues the verdict fill five minutes after the engine took it', async (type) => {
        initWorker();
        global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }) as any;
        await mocks.workerCb.current({ id: 's1', data: { type }, updateProgress: vi.fn() });
        expect(mangaJobMocks.queueVerdict).toHaveBeenCalledWith(5 * 60_000);
    });

    it('a sync the engine refused queues no verdict fill', async () => {
        initWorker();
        global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503, json: async () => ({}) }) as any;
        await mocks.workerCb.current({ id: 's2', data: { type: 'DISCOVER_SYNC' }, updateProgress: vi.fn() }).catch(() => undefined);
        expect(mangaJobMocks.queueVerdict).not.toHaveBeenCalled();
    });
});

// beta.057: a search that found nothing while GetComics was rate limiting us (the engine's retry_at) waits and
// is searched again when the pause ends, instead of being parked NOT_FOUND for the monitor's 7 days.
describe('A search that waited out GetComics (beta.057)', () => {
    const run = async (engineAnswer: Record<string, unknown>, searchDeferrals?: number) => {
        (globalThis as any).omnibusWorker = null;
        initWorker();
        vi.stubGlobal('fetch', mocks.engineFetch);
        mocks.queueAdd.mockClear();
        mocks.requestUpdateMany.mockClear().mockResolvedValue({ count: 1 });
        mocks.requestFindUnique.mockResolvedValue({ id: 'req_p', status: 'PENDING', volumeId: '101', metadataSource: 'COMICVINE', activeDownloadName: 'Spawn #360', failedLinks: '[]' });
        mocks.seriesFindFirst.mockResolvedValue({ id: 's1', metadataId: '101', metadataSource: 'COMICVINE' });
        mocks.issueCount.mockResolvedValue(0);
        mocks.issueFindMany.mockResolvedValue([{ number: '360', releaseDate: '2020-01-01' }]);
        mocks.engineFetch.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
        mocks.engineFetch.mockImplementation(async (url: string) => String(url).includes('/api/automation/search')
            ? { ok: true, status: 200, json: async () => engineAnswer }
            : { ok: true, status: 200, json: async () => ({}) });
        await mocks.workerCb.current({
            id: 'job_wait',
            data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_p', name: 'Spawn #360', year: '2026', isManga: false, publisher: 'Image', skipIndexers: false, ...(searchDeferrals === undefined ? {} : { searchDeferrals }) },
            opts: { priority: 7 },
            updateProgress: vi.fn(),
        });
    };
    afterEach(() => vi.unstubAllGlobals());

    it('keeps the request waiting and searches it again when the pause ends', async () => {
        const retryAt = Date.now() + 20 * 60_000;
        await run({ success: false, search_note: 'GetComics: rate limited, not searched · Prowlarr: nothing found', retry_at: retryAt });
        expect(mocks.requestUpdateMany).toHaveBeenCalledWith({
            where: openRequest('req_p'),
            data: { status: 'PENDING', statusNote: expect.stringMatching(/^GetComics is rate limiting searches and no other source had it, so it is searched again in about 2\d minutes\.$/) },
        });
        expect(mocks.requestUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'NOT_FOUND' }) }));
        const [name, data, opts] = mocks.queueAdd.mock.calls.find((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD')!;
        expect(name).toBe('SEARCH_AND_DOWNLOAD');
        expect(data).toMatchObject({ requestId: 'req_p', name: 'Spawn #360', searchDeferrals: 1 });
        expect(opts.jobId).toMatch(/^SEARCH_req_p_after_\d+$/);
        expect(opts.priority).toBe(7);
        expect(opts.delay).toBeGreaterThanOrEqual(retryAt - Date.now() - 1000);
        expect(opts.delay).toBeLessThanOrEqual(retryAt - Date.now() + 60_000);
    });

    it('waits at least a minute', async () => {
        await run({ success: false, retry_at: Date.now() + 5_000 });
        const opts = mocks.queueAdd.mock.calls.find((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD')![2];
        expect(opts.delay).toBeGreaterThanOrEqual(60_000);
    });

    it('counts the waits, and parks the request NOT_FOUND after the last one', async () => {
        await run({ success: false, retry_at: Date.now() + 60 * 60_000 }, 4);
        expect(mocks.queueAdd.mock.calls.find((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD')![1].searchDeferrals).toBe(5);

        await run({ success: false, search_note: 'GetComics: rate limited, not searched', retry_at: Date.now() + 60 * 60_000 }, MAX_SEARCH_DEFERRALS);
        expect(mocks.queueAdd.mock.calls.some((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD')).toBe(false);
        expect(mocks.requestUpdateMany).toHaveBeenCalledWith({ where: openRequest('req_p'), data: { status: 'NOT_FOUND', statusNote: 'GetComics: rate limited, not searched' } });
    });

    it('parks it NOT_FOUND as before when the pause is already over, or there was none', async () => {
        await run({ success: false, retry_at: Date.now() - 1000 });
        expect(mocks.queueAdd.mock.calls.some((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD')).toBe(false);
        expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'NOT_FOUND' }) }));

        await run({ success: false, search_note: 'GetComics: nothing found' });
        expect(mocks.queueAdd.mock.calls.some((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD')).toBe(false);
    });

    it('queues nothing for a request closed meanwhile', async () => {
        mocks.requestUpdateMany.mockResolvedValue({ count: 0 });
        (globalThis as any).omnibusWorker = null;
        initWorker();
        vi.stubGlobal('fetch', mocks.engineFetch);
        mocks.queueAdd.mockClear();
        mocks.engineFetch.mockImplementation(async (url: string) => String(url).includes('/api/automation/search')
            ? { ok: true, status: 200, json: async () => ({ success: false, retry_at: Date.now() + 600_000 }) }
            : { ok: true, status: 200, json: async () => ({}) });
        await mocks.workerCb.current({ id: 'job_closed', data: { type: 'SEARCH_AND_DOWNLOAD', requestId: 'req_p', name: 'Spawn #360', year: '2026', isManga: false, publisher: 'Image', skipIndexers: false }, updateProgress: vi.fn() });
        expect(mocks.queueAdd.mock.calls.some((c: any[]) => c[0] === 'SEARCH_AND_DOWNLOAD')).toBe(false);
    });
});
