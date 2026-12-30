import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initCronJobs } from '@/lib/cron';
import { loggerLog } from '../helpers/setup-global';

// 1. Hoist our mocks
const mocks = vi.hoisted(() => ({
    requestFindMany: vi.fn(),
    requestUpdate: vi.fn(),
    requestUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
    requestCount: vi.fn().mockResolvedValue(0),
    settleDuplicateOnLink: vi.fn(async (_link: string, _id: string): Promise<{ action: string }> => ({ action: 'download' })),
    systemSettingFindUnique: vi.fn(),
    systemSettingFindMany: vi.fn(),
    jobLockFindUnique: vi.fn(),
    jobLockCreate: vi.fn(),
    jobLockUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
    jobLogCreate: vi.fn(),
    getAllActiveDownloads: vi.fn(),
    downloadDirectFile: vi.fn().mockResolvedValue(true),
    importRequest: vi.fn().mockResolvedValue(true),
    seriesFindMany: vi.fn(),
    log: vi.fn(),
    cronCb: { current: null as any }
}));

// 2. Mock dependencies safely
vi.mock('@/lib/db', () => ({
    prisma: {
        request: { findMany: mocks.requestFindMany, update: mocks.requestUpdate, updateMany: mocks.requestUpdateMany, count: mocks.requestCount },
        systemSetting: { findUnique: mocks.systemSettingFindUnique, findMany: mocks.systemSettingFindMany },
        jobLock: { findUnique: mocks.jobLockFindUnique, create: mocks.jobLockCreate, updateMany: mocks.jobLockUpdateMany },
        jobLog: { create: mocks.jobLogCreate },
        series: { findMany: mocks.seriesFindMany }
    }
}));


// The 60s tick now runs the stuck-job heal first (issue #183); stub it so these download-checker
// suites stay deterministic (job-heal has its own unit suite).
vi.mock('@/lib/request-dedupe', () => ({ settleDuplicateOnLink: mocks.settleDuplicateOnLink }));
vi.mock('@/lib/job-heal', () => ({ healStuckJobs: vi.fn().mockResolvedValue(0) }));

vi.mock('@/lib/download-clients', () => ({
    DownloadService: {
        getAllActiveDownloads: mocks.getAllActiveDownloads,
        downloadDirectFile: mocks.downloadDirectFile
    }
}));

vi.mock('@/lib/importer', () => ({
    Importer: { importRequest: mocks.importRequest }
}));

vi.mock('@/lib/queue', () => ({
    syncSchedules: vi.fn().mockResolvedValue(true)
}));


describe('Cron Logic: Automated Download Checker', () => {
    beforeEach(() => {
        (globalThis as any)._cronInitialized = false;
        
        // Intercept setInterval to manually trigger the async callback loop during tests
        vi.stubGlobal('setInterval', (cb: any) => {
            mocks.cronCb.current = cb;
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('should retry stalled downloads if the retry delay has passed', async () => {
        const pastDate = new Date(Date.now() - 10 * 60 * 1000);
        
        // Use implementation to safely handle multiple dynamic calls
        mocks.requestFindMany.mockImplementation(async (args) => {
            if (args.where.status === 'STALLED') return [{
                id: 'req_stalled_1',
                status: 'STALLED',
                retryCount: 0,
                updatedAt: pastDate,
                downloadLink: 'http://getcomics/file.cbz',
                activeDownloadName: 'Batman 01'
            }];
            return [];
        });
        
        mocks.systemSettingFindUnique.mockImplementation(async (args) => {
            if (args.where.key === 'download_retry_delay') return { value: '5' };
            return null;
        });
        
        mocks.systemSettingFindMany.mockResolvedValue([{ key: 'download_path', value: '/downloads' }]); 
        mocks.getAllActiveDownloads.mockResolvedValue([]); 

        initCronJobs();
        await mocks.cronCb.current(); // Manually trigger the loop

        // Assert it updated the DB to reflect the retry attempt
        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'req_stalled_1' },
            data: expect.objectContaining({ retryCount: 1, status: 'DOWNLOADING' })
        }));
        
        // Assert it triggered the Download Client to try again
        expect(mocks.downloadDirectFile).toHaveBeenCalledWith(
            'http://getcomics/file.cbz',
            'Batman 01',
            '/downloads',
            'req_stalled_1'
        );
    });

    it('should fuzzy match messy torrent names to clean database requests and import when complete', async () => {
        mocks.requestFindMany.mockImplementation(async (args) => {
            if (args.where.status === 'STALLED') return [];
            if (args.where.status === 'DOWNLOADING') return [{
                id: 'req_fuzzy',
                status: 'DOWNLOADING',
                activeDownloadName: 'Batman #1',
                volumeId: 'vol_1'
            }];
            return [];
        });
        
        // Simulate a torrent client reporting a messy active download at 100% completion
        mocks.getAllActiveDownloads.mockResolvedValue([{
            id: 'torrent_hash_123',
            name: 'Batman Issue #01 (Webrip)',
            progress: '100'
        }]);

        mocks.seriesFindMany.mockResolvedValue([{
            metadataId: 'vol_1',
            year: 2016
        }]);

        initCronJobs();
        await mocks.cronCb.current();

        expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'req_fuzzy' },
            data: expect.objectContaining({ 
                activeDownloadName: 'Batman Issue #01 (Webrip)', 
                downloadLink: 'torrent_hash_123' 
            })
        }));
        expect(mocks.importRequest).toHaveBeenCalledWith('req_fuzzy');

        // NEW: Assert our new debug log traced the successful match ratio calculation
        expect(loggerLog).toHaveBeenCalledWith(
            expect.stringContaining('[Cron Debug] Match SUCCESS! Ratio:'),
            'debug'
        );
    });

    // ==== #202: the fallback matcher's year gate captured group 1 of /(19|20)\d{2}/ — the literal
    // "20" — so every DATED torrent failed the year comparison ("Req: 2011 vs Tor: 20") and could
    // only ever pair via the exact-name/link tiers. These pin the fixed capture both ways.
    it('pairs a dated torrent with its request when the release year matches the series year (#202)', async () => {
        mocks.requestFindMany.mockImplementation(async (args) => {
            if (args.where.status === 'DOWNLOADING') return [{
                id: 'req_dated_ok',
                status: 'DOWNLOADING',
                activeDownloadName: 'Batman #1',
                volumeId: 'vol_1'
            }];
            return [];
        });
        mocks.getAllActiveDownloads.mockResolvedValue([{
            id: 'torrent_hash_dated',
            name: 'Batman 001 (2016) (Digital)',
            progress: '100'
        }]);
        mocks.seriesFindMany.mockResolvedValue([{ metadataId: 'vol_1', year: 2016 }]);

        initCronJobs();
        await mocks.cronCb.current();

        expect(mocks.importRequest).toHaveBeenCalledWith('req_dated_ok');
    });

    it('still refuses to pair a dated torrent whose year disagrees (#202 keeps the gate strict)', async () => {
        mocks.requestFindMany.mockImplementation(async (args) => {
            if (args.where.status === 'DOWNLOADING') return [{
                id: 'req_dated_wrong',
                status: 'DOWNLOADING',
                activeDownloadName: 'Batman #1',
                volumeId: 'vol_1'
            }];
            return [];
        });
        mocks.getAllActiveDownloads.mockResolvedValue([{
            id: 'torrent_hash_wrongyear',
            name: 'Batman 001 (2014) (Digital)',
            progress: '100'
        }]);
        mocks.seriesFindMany.mockResolvedValue([{ metadataId: 'vol_1', year: 2016 }]);

        initCronJobs();
        await mocks.cronCb.current();

        expect(mocks.importRequest).not.toHaveBeenCalledWith('req_dated_wrong');
        expect(loggerLog).toHaveBeenCalledWith(
            expect.stringContaining('Year mismatch (Req: 2016 vs Tor: 2014)'),
            'debug'
        );
    });

    it('releases parked batch siblings stranded by a permanently-failed (terminal) lead', async () => {
        const deadLink = 'http://getcomics/batch-pack.cbz';

        mocks.requestFindMany.mockImplementation(async (args) => {
            // The terminal-dead-lead query (STALLED, retryCount >= 3) — return one dead lead. Not one held for a
            // paused service: that one is tried again (beta.070).
            if (args.where.status === 'STALLED' && args.where.heldFor === null && args.where.retryCount?.gte === 3) {
                return [{ downloadLink: deadLink }];
            }
            // The retryable-stalled query (retryCount < 3) and any DOWNLOADING query — nothing here.
            return [];
        });
        mocks.requestUpdateMany.mockResolvedValue({ count: 2 });
        mocks.systemSettingFindMany.mockResolvedValue([{ key: 'download_path', value: '/downloads' }]);
        mocks.getAllActiveDownloads.mockResolvedValue([]);

        initCronJobs();
        await mocks.cronCb.current();

        // Parked DOWNLOADING siblings sharing the dead lead's link are demoted to terminal STALLED.
        expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({
                status: 'DOWNLOADING',
                downloadLink: { in: [deadLink] }
            }),
            data: expect.objectContaining({ status: 'STALLED', retryCount: 3 })
        }));

        // With no retryable stalls present, nothing should be re-downloaded.
        expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
    });

    // beta.024: a direct download left Downloading with nothing running it (the app restarted
    // mid-download) is parked Stalled by the tick, so the retry downloads it again.
    it('parks a direct download whose request stopped hearing from it', async () => {
        mocks.requestFindMany.mockImplementation(async (args) => {
            if (args.where.status === 'DOWNLOADING' && args.where.directDownloadAt) {
                return [{ id: 'req_restart', activeDownloadName: 'Saga 061.cbz', retryCount: 0 }];
            }
            return [];
        });
        mocks.requestUpdateMany.mockResolvedValue({ count: 1 });
        mocks.systemSettingFindMany.mockResolvedValue([{ key: 'download_path', value: '/downloads' }]);
        mocks.getAllActiveDownloads.mockResolvedValue([]);

        initCronJobs();
        await mocks.cronCb.current();

        expect(mocks.requestUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ id: 'req_restart', status: 'DOWNLOADING' }),
            data: expect.objectContaining({ status: 'STALLED', progress: 0 })
        }));
    });

    it('carries on with the tick when the stuck-download check fails', async () => {
        const pastDate = new Date(Date.now() - 10 * 60 * 1000);
        mocks.requestFindMany.mockImplementation(async (args) => {
            if (args.where.directDownloadAt) throw new Error('database is locked');
            if (args.where.status === 'STALLED' && args.where.OR) return [{
                id: 'req_stalled_2', status: 'STALLED', retryCount: 0, updatedAt: pastDate,
                downloadLink: 'http://getcomics/file2.cbz', activeDownloadName: 'Batman 02'
            }];
            return [];
        });
        mocks.systemSettingFindUnique.mockImplementation(async (args) => args.where.key === 'download_retry_delay' ? { value: '5' } : null);
        mocks.systemSettingFindMany.mockResolvedValue([{ key: 'download_path', value: '/downloads' }]);
        mocks.getAllActiveDownloads.mockResolvedValue([]);

        initCronJobs();
        await mocks.cronCb.current();

        expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining('Stuck-download check failed: database is locked'), 'warn');
        expect(mocks.downloadDirectFile).toHaveBeenCalledWith('http://getcomics/file2.cbz', 'Batman 02', '/downloads', 'req_stalled_2');
    });

    // ==== beta.035: a request held for a paused service waits for the pause, not the retry delay; then it
    // is tried again with the hoster it waits on, spending no retry, at most two per service a minute.
    describe('held downloads', () => {
        const PAUSE = (min: number) => JSON.stringify({ blockedUntil: Date.now() + min * 60_000, reason: 'rate_limited', since: Date.now(), strikes: 1, updatedAt: Date.now() });
        const held = (id: string, minutesAgo: number, extra: Record<string, unknown> = {}) => ({
            id, status: 'STALLED', retryCount: 0, updatedAt: new Date(Date.now() - minutesAgo * 60_000),
            downloadLink: 'https://getcomics.org/dls/' + id, activeDownloadName: 'Saga ' + id, heldFor: 'getcomics_main', ...extra,
        });
        const tick = async (rows: any[], settings: { key: string; value: string }[] = []) => {
            // The rows the retry query asks for: under three tries, or held (beta.070).
            const asked = (r: any, w: any) => !w.OR || w.OR.some((o: any) => o.retryCount ? r.retryCount < o.retryCount.lt : o.heldFor?.not === null && r.heldFor !== null);
            mocks.requestFindMany.mockImplementation(async (args: any) => args.where.status === 'STALLED' && args.where.OR ? rows.filter(r => asked(r, args.where)) : []);
            mocks.systemSettingFindUnique.mockImplementation(async (args: any) => args.where.key === 'download_retry_delay' ? { value: '5' } : null);
            mocks.systemSettingFindMany.mockResolvedValue([{ key: 'download_path', value: '/downloads' }, ...settings]);
            mocks.getAllActiveDownloads.mockResolvedValue([]);
            initCronJobs();
            await mocks.cronCb.current();
        };
        beforeEach(() => {
            mocks.requestUpdate.mockReset();
            mocks.downloadDirectFile.mockReset().mockResolvedValue(true);
        });

        it('leaves a held request alone while its service is paused', async () => {
            await tick([held('a', 30)], [{ key: 'download_pause_getcomics', value: PAUSE(20) }]);
            expect(mocks.requestUpdate).not.toHaveBeenCalled();
            expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
        });

        it('a mirror behind GetComics\' redirect waits for GetComics too', async () => {
            await tick([held('a', 30, { heldFor: 'pixeldrain' })], [{ key: 'download_pause_getcomics', value: PAUSE(20) }]);
            expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
        });

        it('tries it again once the pause is over - with its hoster, no retry spent, no retry delay', async () => {
            await tick([held('a', 0, { heldFor: 'pixeldrain' })]);
            expect(mocks.requestUpdate).toHaveBeenCalledWith({ where: { id: 'a' }, data: { status: 'DOWNLOADING', progress: 0 } });
            expect(mocks.downloadDirectFile).toHaveBeenCalledWith('https://getcomics.org/dls/a', 'Saga a', '/downloads', 'a', 'pixeldrain');
        });

        it('tries at most two per service a minute, oldest first', async () => {
            await tick([held('new', 1), held('old', 50), held('mid', 20), held('pd', 5, { heldFor: 'pixeldrain', downloadLink: 'https://pixeldrain.com/u/pd' })]);
            const tried = mocks.downloadDirectFile.mock.calls.map((c: any[]) => c[3]);
            expect(tried).toEqual(['old', 'mid', 'pd']);
        });

        it('tries one held on its last try again too, and not one that is out of tries (beta.070)', async () => {
            await tick([held('last', 10, { retryCount: 3 }), held('dead', 10, { retryCount: 3, heldFor: null })]);
            expect(mocks.downloadDirectFile.mock.calls.map((c: any[]) => c[3])).toEqual(['last']);
        });

        // beta.070: several requests held on one link (a pack, one issue two people asked for).
        describe('one link, one download', () => {
            const link = 'https://getcomics.org/dls/pack';
            beforeEach(() => {
                mocks.requestCount.mockReset().mockResolvedValue(0);
                mocks.settleDuplicateOnLink.mockReset().mockResolvedValue({ action: 'download' });
            });

            it('downloads it for the one held longest; the others wait, and a later tick asks again', async () => {
                let finish!: (ok: boolean) => void;
                mocks.downloadDirectFile.mockReturnValue(new Promise<boolean>(r => { finish = r; }));
                const rows = [held('new', 1, { downloadLink: link }), held('old', 50, { downloadLink: link })];
                await tick(rows);
                expect(mocks.downloadDirectFile.mock.calls.map((c: any[]) => c[3])).toEqual(['old']);
                expect(mocks.requestUpdate.mock.calls.map((c: any[]) => c[0].where.id)).toEqual(['old']);
                await tick([rows[0]]);
                expect(mocks.downloadDirectFile).toHaveBeenCalledTimes(1);

                finish(false);
                await new Promise(r => setTimeout(r, 0));
                await tick([rows[0]]);
                expect(mocks.downloadDirectFile.mock.calls.map((c: any[]) => c[3])).toEqual(['old', 'new']);
            });

            it("waits for a download of it that something else started, spending none of the minute's two", async () => {
                mocks.requestCount.mockImplementation(async (args: any) => args.where.downloadLink === link ? 1 : 0);
                await tick([held('waits', 90, { downloadLink: link }), held('b', 50), held('c', 20)]);
                expect(mocks.requestCount).toHaveBeenCalledWith({ where: { downloadLink: link, id: { not: 'waits' }, status: 'DOWNLOADING', directDownloadAt: { not: null } } });
                expect(mocks.downloadDirectFile.mock.calls.map((c: any[]) => c[3])).toEqual(['b', 'c']);
                expect(mocks.requestUpdate.mock.calls.map((c: any[]) => c[0].where.id)).not.toContain('waits');
            });

            it('waits with a pack that is already in the watched folder', async () => {
                mocks.settleDuplicateOnLink.mockResolvedValue({ action: 'join' });
                await tick([held('a', 10, { downloadLink: link })]);
                expect(mocks.settleDuplicateOnLink).toHaveBeenCalledWith(link, 'a');
                expect(mocks.requestUpdate).toHaveBeenCalledWith({ where: { id: 'a' }, data: { status: 'IMPORTING', progress: 100 } });
                expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
            });

            it('downloads nothing for one whose link another request finished with', async () => {
                mocks.settleDuplicateOnLink.mockResolvedValue({ action: 'settle' });
                await tick([held('a', 10, { downloadLink: link })]);
                expect(mocks.requestUpdate).not.toHaveBeenCalled();
                expect(mocks.downloadDirectFile).not.toHaveBeenCalled();
            });

            it('downloads it for requests that only wait at Downloading on the link', async () => {
                mocks.settleDuplicateOnLink.mockResolvedValue({ action: 'park' });
                await tick([held('a', 10, { downloadLink: link })]);
                expect(mocks.downloadDirectFile.mock.calls.map((c: any[]) => c[3])).toEqual(['a']);
            });
        });

        it('leaves the ordinary retry of a request that is not held as it was', async () => {
            await tick([held('plain', 10, { heldFor: null, downloadLink: 'http://getcomics/file.cbz' })], [{ key: 'download_pause_getcomics', value: PAUSE(20) }]);
            expect(mocks.requestUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'plain' }, data: expect.objectContaining({ retryCount: 1, status: 'DOWNLOADING' }) }));
            expect(mocks.downloadDirectFile).toHaveBeenCalledWith('http://getcomics/file.cbz', 'Saga plain', '/downloads', 'plain');
        });
    });
});
