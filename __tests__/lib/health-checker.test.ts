import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { runSystemHealthCheck } from '@/lib/health-checker';
import fs from 'fs-extra';
import { pinPlatform } from '../helpers/platform';
import { WATCHED_DIR, UNMATCHED_DIR } from '@/lib/utils/paths';

// 1. Hoist Mocks
const mocks = vi.hoisted(() => ({
    upsertSetting: vi.fn(),
    findManySettings: vi.fn(),
    findManyLibraries: vi.fn(),
    findManyRequests: vi.fn().mockResolvedValue([]),
    countDownloadClients: vi.fn().mockResolvedValue(1),
    log: vi.fn(),
    sendAlert: vi.fn().mockResolvedValue(true),
    fetch: vi.fn(),
    unmatchedReachable: vi.fn().mockResolvedValue(false),
    createdOnFirstSweep: vi.fn().mockResolvedValue(false),
    getAllActiveDownloads: vi.fn().mockResolvedValue([])
}));

vi.mock('@/lib/download-clients', () => ({
    DownloadService: { getAllActiveDownloads: mocks.getAllActiveDownloads }
}));

vi.mock('@/lib/utils/ingest-folders', () => ({
    unmatchedReachableFromWatched: mocks.unmatchedReachable,
    createdOnFirstSweep: mocks.createdOnFirstSweep
}));

// 2. Mock Dependencies
vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { 
            upsert: mocks.upsertSetting, 
            findMany: mocks.findManySettings 
        },
        library: { findMany: mocks.findManyLibraries },
        downloadClient: { count: mocks.countDownloadClients },
        request: { findMany: mocks.findManyRequests }
    }
}));


// Mock fs-extra (which the file uses instead of node:fs)
vi.mock('fs-extra', () => ({
    default: {
        existsSync: vi.fn().mockReturnValue(true),
        constants: { W_OK: 2, R_OK: 4 },
        promises: {
            access: vi.fn().mockResolvedValue(undefined),
            statfs: vi.fn()
        }
    }
}));

describe('System Health & Diagnostics', () => {
    beforeEach(() => {
        
        vi.stubGlobal('fetch', mocks.fetch);
        mocks.fetch.mockResolvedValue({
            ok: true,
            json: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false })
        });

        // Add ALL required settings to avoid secondary warnings
        mocks.findManySettings.mockResolvedValue([
            { key: 'cv_api_key', value: 'valid_key' },
            { key: 'download_path', value: '/downloads' },
            { key: 'last_backup_sync', value: Date.now().toString() },
            { key: 'cloudflare_block_time', value: '0' },
            { key: 'cv_rate_limit_time', value: '0' },
            { key: 'metron_rate_limit_time', value: '0' }
        ]);

        // Mock BOTH a standard library and a manga library to satisfy lines 85-88
        mocks.findManyLibraries.mockResolvedValue([
            { id: 'lib_1', name: 'Main', path: '/comics', isManga: false },
            { id: 'lib_2', name: 'Manga', path: '/manga', isManga: true }
        ]);
        
        // Ensure some download clients exist to satisfy line 161
        mocks.countDownloadClients.mockResolvedValue(1);
    });

    it('should return DEGRADED status when disk space is critically low (< 2GB)', async () => {
        // Mock 1.5GB free
        const bsize = 1024;
        const bavail = (1.5 * 1024 * 1024 * 1024) / bsize;

        vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize, bavail } as any);

        const result = await runSystemHealthCheck();

        // status becomes 'DEGRADED' if any internal check status is 'error'
        expect(result.status).toBe('DEGRADED'); 
        
        const diskCheck = result.checks.find(c => c.id === 'disk_space');
        expect(diskCheck?.status).toBe('error');
        expect(diskCheck?.message).toContain('Critically full');

        // Verify database persistence for the UI flag
        expect(mocks.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({
            where: { key: 'is_disk_full' },
            update: { value: 'true' }
        }));
    });

    it('warns while the Cloudflare solver is flagged unresponsive, and clears once the flag is stale', async () => {
        // 2026-07-26 field incident: a wedged FlareSolverr (nodriver loop crash, climbing task
        // queue) silently converted every gated download to manual. The engine's circuit breaker
        // stamps solver_unresponsive_time; the health panel must surface it with the remedy.
        vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize: 1024, bavail: 10 * 1024 * 1024 * 1024 / 1024 } as any);
        const baseSettings = [
            { key: 'cv_api_key', value: 'valid_key' },
            { key: 'download_path', value: '/downloads' },
            { key: 'last_backup_sync', value: Date.now().toString() },
            { key: 'cloudflare_block_time', value: '0' },
            { key: 'flaresolverr_url', value: 'http://192.168.2.234:8191' },
        ];

        mocks.findManySettings.mockResolvedValue([
            ...baseSettings,
            { key: 'solver_unresponsive_time', value: (Date.now() - 5 * 60 * 1000).toString() }, // 5 min ago
        ]);
        let result = await runSystemHealthCheck();
        const warn = result.checks.find(c => c.id === 'solver_unresponsive');
        expect(warn?.status).toBe('warning');
        expect(warn?.message.toLowerCase()).toContain('restart');

        mocks.findManySettings.mockResolvedValue([
            ...baseSettings,
            { key: 'solver_unresponsive_time', value: (Date.now() - 2 * 60 * 60 * 1000).toString() }, // 2h ago — stale
        ]);
        result = await runSystemHealthCheck();
        const ok = result.checks.find(c => c.id === 'solver_unresponsive');
        expect(ok?.status).toBe('ok');
    });

    // noteHosterLimit stamps when and which hoster refused for its download limit; the row names the
    // hoster and its fix for a day (a daily quota), then goes back to Normal. Until beta.032 nothing
    // wrote the stamp, so the row could never warn.
    it('warns for a day after a file hoster refused a download for its download limit, naming it', async () => {
        vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize: 1024, bavail: 10 * 1024 * 1024 * 1024 / 1024 } as any);
        const baseSettings = [
            { key: 'cv_api_key', value: 'valid_key' },
            { key: 'download_path', value: '/downloads' },
            { key: 'last_backup_sync', value: Date.now().toString() },
            { key: 'hoster_rate_limit_hoster', value: 'pixeldrain' },
        ];
        const at = (msAgo: number) => [...baseSettings, { key: 'hoster_rate_limit_time', value: (Date.now() - msAgo).toString() }];
        const hosterRow = async () => (await runSystemHealthCheck()).checks.find(c => c.id === 'hoster_limit');

        mocks.findManySettings.mockResolvedValue(at(5 * 60 * 1000));
        const fresh = await hosterRow();
        expect(fresh?.status).toBe('warning');
        expect(fresh?.message).toContain('PixelDrain refused a download for its download limit');
        expect(fresh?.message).toContain('API key');
        expect(fresh?.actionLink).toBe('/admin/settings');

        mocks.findManySettings.mockResolvedValue(at(2 * 60 * 60 * 1000)); // 2 h: still inside the day
        expect((await hosterRow())?.status).toBe('warning');

        mocks.findManySettings.mockResolvedValue(at(25 * 60 * 60 * 1000));
        expect((await hosterRow())?.status).toBe('ok');

        mocks.findManySettings.mockResolvedValue(baseSettings.filter(s => s.key !== 'hoster_rate_limit_hoster'));
        expect((await hosterRow())?.status).toBe('ok');
    });

    // beta.035: a running pause shows on its row - what is paused, why, and about when it is tried again.
    it('names a running download pause on the GetComics and hoster-limit rows, and is Normal once it ends', async () => {
        vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize: 1024, bavail: 10 * 1024 * 1024 * 1024 / 1024 } as any);
        const pause = (reason: string, minutes: number) => JSON.stringify({ blockedUntil: Date.now() + minutes * 60_000, reason, since: Date.now(), strikes: 1, updatedAt: Date.now() });
        const base = [
            { key: 'cv_api_key', value: 'valid_key' },
            { key: 'download_path', value: '/downloads' },
            { key: 'last_backup_sync', value: Date.now().toString() },
        ];
        const rows = async () => {
            const checks = (await runSystemHealthCheck()).checks;
            return { gc: checks.find(c => c.id === 'gc_limit'), hoster: checks.find(c => c.id === 'hoster_limit') };
        };

        mocks.findManySettings.mockResolvedValue([...base,
            { key: 'download_pause_getcomics', value: pause('cloudflare', 25) },
            { key: 'download_pause_pixeldrain', value: pause('quota', 180) }]);
        const paused = await rows();
        expect(paused.gc?.status).toBe('warning');
        expect(paused.gc?.message).toMatch(/GetComics downloads are paused: its Cloudflare check.*in about 25 minutes/);
        expect(paused.hoster?.status).toBe('warning');
        expect(paused.hoster?.message).toMatch(/PixelDrain is paused for its download limit.*in about 3 hours/);
        expect(paused.hoster?.message).toContain('API key');

        mocks.findManySettings.mockResolvedValue([...base,
            { key: 'download_pause_getcomics', value: pause('rate_limited', -1) },
            { key: 'download_pause_mega', value: pause('quota', -5) }]);
        const over = await rows();
        expect(over.gc?.status).toBe('ok');
        expect(over.hoster?.status).toBe('ok');
    });

    // #261: one host folder mounted as both /data/watched and /data/unmatched. Every sweep parked the
    // files it couldn't import back into the folder it read them from - 1.4.9 renamed them
    // "(copy 1)" each run, and the cross-mount move before that deleted them. The engine now refuses
    // to sweep; the health check is where the admin learns why.
    describe('Unmatched folder of its own (#261)', () => {
        beforeEach(() => {
            vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize: 1024, bavail: 15 * 1024 * 1024 * 1024 / 1024 } as any);
            vi.mocked(fs.promises.access).mockResolvedValue(undefined);
            mocks.unmatchedReachable.mockReset();
        });

        it('is an error when unmatched is the watched folder or inside it, and says how to fix it', async () => {
            mocks.unmatchedReachable.mockResolvedValue(true);

            const result = await runSystemHealthCheck();

            expect(mocks.unmatchedReachable).toHaveBeenCalledWith(WATCHED_DIR, UNMATCHED_DIR);
            const check = result.checks.find(c => c.id === 'unmatched_dir');
            expect(check?.status).toBe('error');
            expect(check?.message).toContain(`(${UNMATCHED_DIR}) is the watched folder (${WATCHED_DIR}) or inside it`);
            expect(check?.message).toContain('OMNIBUS_AWAITING_MATCH_DIR');
            expect(result.checks.filter(c => c.id === 'unmatched_dir')).toHaveLength(1);
            expect(result.status).toBe('DEGRADED');
        });

        it('stays ok when unmatched has a folder of its own', async () => {
            mocks.unmatchedReachable.mockResolvedValue(false);

            const result = await runSystemHealthCheck();

            const check = result.checks.find(c => c.id === 'unmatched_dir');
            expect(check?.status).toBe('ok');
            expect(result.checks.filter(c => c.id === 'unmatched_dir')).toHaveLength(1);
        });
    });

    // #269: on a new install the watched and unmatched folders don't exist until the engine's first
    // watched-folder sweep creates them. That's normal on a mounted volume, but System Health called
    // it a missing volume mount.
    describe('Watched and unmatched folders on a new install (#269)', () => {
        beforeEach(() => {
            vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize: 1024, bavail: 15 * 1024 * 1024 * 1024 / 1024 } as never);
            vi.mocked(fs.promises.access).mockResolvedValue(undefined);
            vi.mocked(fs.existsSync).mockImplementation(p => p !== WATCHED_DIR && p !== UNMATCHED_DIR);
            mocks.createdOnFirstSweep.mockReset();
        });

        afterEach(() => {
            vi.mocked(fs.existsSync).mockImplementation(() => true);
        });

        it('reads as ok while they wait on a mounted volume for the first sweep', async () => {
            mocks.createdOnFirstSweep.mockResolvedValue(true);

            const result = await runSystemHealthCheck();

            expect(mocks.createdOnFirstSweep).toHaveBeenCalledWith(WATCHED_DIR);
            expect(mocks.createdOnFirstSweep).toHaveBeenCalledWith(UNMATCHED_DIR);
            for (const id of ['watched_dir', 'unmatched_dir']) {
                const check = result.checks.find(c => c.id === id);
                expect(check?.status).toBe('ok');
                expect(check?.message).toContain("doesn't exist yet. The engine creates it on its first watched-folder sweep.");
            }
            expect(result.status).toBe('HEALTHY');
        });

        it('still warns when they would land inside the container, with no volume mounted', async () => {
            mocks.createdOnFirstSweep.mockResolvedValue(false);

            const result = await runSystemHealthCheck();

            expect(result.checks.find(c => c.id === 'watched_dir')).toMatchObject({ status: 'warning', message: expect.stringContaining('Verify the volume mount or OMNIBUS_WATCHED_DIR') });
            expect(result.checks.find(c => c.id === 'unmatched_dir')).toMatchObject({ status: 'warning', message: expect.stringContaining('Verify the volume mount or OMNIBUS_AWAITING_MATCH_DIR') });
        });

        it('only asks about a folder that is missing', async () => {
            vi.mocked(fs.existsSync).mockImplementation(() => true);

            const result = await runSystemHealthCheck();

            expect(mocks.createdOnFirstSweep).not.toHaveBeenCalled();
            expect(result.checks.find(c => c.id === 'watched_dir')?.status).toBe('ok');
        });
    });

    it('should return a warning when a library folder is read-only', async () => {
        // 10GB free (Healthy space)
        vi.mocked(fs.promises.statfs).mockResolvedValue({ 
            bsize: 1024, 
            bavail: 10 * 1024 * 1024 * 1024 / 1024 
        } as any);

        // Fail write access for the library path
        vi.mocked(fs.promises.access).mockImplementation((path) => {
            if (path === '/comics') return Promise.reject(new Error('EACCES'));
            return Promise.resolve();
        });

        const result = await runSystemHealthCheck();

        // Find check by ID or partial name
        const permCheck = result.checks.find(c => c.id.startsWith('lib_write_'));
        expect(permCheck?.status).toBe('warning');
        expect(permCheck?.message).toContain('read-only');
    });

    // Discord field report (2026-10-13): a library saved as `C:\Comics` inside the Linux container.
    // It used to read "Path C:\Comics is inaccessible." - true, but no hint that the PATH is the
    // problem. The check runs before the existence probe: a relative path can even "exist" (it
    // resolves under the app's working directory), which is worse.
    it('says when a library Root Path is not a path the server can use, and how to fix it', async () => {
        const restore = pinPlatform('linux');
        try {
            mocks.findManyLibraries.mockResolvedValue([
                { id: 'lib_1', name: 'Main', path: 'C:\\Comics', isManga: false },
                { id: 'lib_2', name: 'Manga', path: '/manga', isManga: true }
            ]);

            const result = await runSystemHealthCheck();

            const check = result.checks.find(c => c.id === 'lib_acc_lib_1');
            expect(check?.status).toBe('error');
            expect(check?.message).toContain('"C:\\Comics" is a Windows path');
            expect(check?.actionLink).toBe('/admin/settings');
            expect(result.checks.find(c => c.id === 'lib_acc_lib_2')).toBeUndefined();
            expect(result.checks.find(c => c.id === 'lib_acc')).toBeUndefined();
        } finally {
            restore();
        }
    });

    it('reports an unreachable engine as ERROR with the compose-upgrade hint (issue #187)', async () => {
        // Healthy disk so nothing else degrades the run.
        vi.mocked(fs.promises.statfs).mockResolvedValue({
            bsize: 1024,
            bavail: 10 * 1024 * 1024 * 1024 / 1024
        } as any);

        // The engine /health fetch dies the way undici reports a missing container ("fetch
        // failed") — the exact symptom of a v1.1.x compose file with no omnibus-engine service.
        mocks.fetch.mockImplementation((url: string) => {
            if (String(url).includes(':8000/health')) return Promise.reject(new TypeError('fetch failed'));
            return Promise.resolve({
                ok: true,
                json: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false })
            });
        });

        const result = await runSystemHealthCheck();

        const engineCheck = result.checks.find(c => c.id === 'engine_version');
        expect(engineCheck?.status).toBe('error');
        // The message must be actionable: name the URL it tried and the v1.1.x compose cause.
        expect(engineCheck?.message).toContain('http://127.0.0.1:8000');
        expect(engineCheck?.message).toContain('omnibus-engine service');
        expect(engineCheck?.message).toContain('v1.1.x');
        // An unreachable engine degrades overall health — it is not a cosmetic warning.
        expect(result.status).toBe('DEGRADED');
    });

    describe('Engine handshake probe (prod incident 2026-07-20: secret mismatch read as healthy)', () => {
        const healthyDisk = () => {
            vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize: 1024, bavail: 15 * 1024 * 1024 * 1024 / 1024 } as any);
            vi.mocked(fs.promises.access).mockResolvedValue(undefined);
        };

        // Route engine fetches: /health answers as a healthy dev build; the authed probe's
        // response is the variable under test. Everything else keeps the default update-check shape.
        const routeEngineFetches = (authProbe: { ok: boolean, status?: number }) => {
            mocks.fetch.mockImplementation((url: string) => {
                const u = String(url);
                if (u.includes('/api/health/auth')) return Promise.resolve({ ...authProbe, json: async () => ({ ok: authProbe.ok }) });
                if (u.includes(':8000/health')) return Promise.resolve({ ok: true, json: async () => ({ version: '1.0.0', release: false }) });
                return Promise.resolve({ ok: true, json: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false }) });
            });
        };

        it('maps a 401 from the authed probe to a NEXTAUTH_SECRET-mismatch ERROR (engine up, jobs doomed)', async () => {
            healthyDisk();
            routeEngineFetches({ ok: false, status: 401 });

            const result = await runSystemHealthCheck();

            const auth = result.checks.find(c => c.id === 'engine_auth');
            expect(auth?.status).toBe('error');
            expect(auth?.message).toContain('NEXTAUTH_SECRET');
            expect(auth?.message).toContain('sha256sum');
            // The engine itself still reads as reachable — the mismatch is its own named failure.
            expect(result.checks.find(c => c.id === 'engine_version')?.status).toBe('ok');
            expect(result.status).toBe('DEGRADED');
        });

        it('verifies the handshake with a green entry when the authed probe returns 200', async () => {
            healthyDisk();
            routeEngineFetches({ ok: true, status: 200 });

            const result = await runSystemHealthCheck();

            const auth = result.checks.find(c => c.id === 'engine_auth');
            expect(auth?.status).toBe('ok');
            expect(result.status).toBe('HEALTHY');
        });

        it('renders NO handshake verdict for an older engine without the endpoint (404) — never a false alarm', async () => {
            healthyDisk();
            routeEngineFetches({ ok: false, status: 404 });

            const result = await runSystemHealthCheck();

            expect(result.checks.find(c => c.id === 'engine_auth')).toBeUndefined();
            expect(result.status).toBe('HEALTHY');
        });
    });

    it('should return HEALTHY status when all systems are green', async () => {
        // 15GB free
        vi.mocked(fs.promises.statfs).mockResolvedValue({ 
            bsize: 1024, 
            bavail: 15 * 1024 * 1024 * 1024 / 1024 
        } as any);
        
        vi.mocked(fs.promises.access).mockResolvedValue(undefined);

        const result = await runSystemHealthCheck();

        // If this still says WARNING, check result.checks to see which ID has the warning
        if (result.status !== 'HEALTHY') {
            console.log('Failing Checks:', result.checks.filter(c => c.status !== 'ok'));
        }

        expect(result.status).toBe('HEALTHY');
        
        expect(mocks.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({
            where: { key: 'is_disk_full' },
            update: { value: 'false' }
        }));
    });

    describe('Stalled vs. Awaiting-availability (issue #175)', () => {
        beforeEach(() => {
            // Healthy disk + access so the only variable is the request state.
            vi.mocked(fs.promises.statfs).mockResolvedValue({ bsize: 1024, bavail: 15 * 1024 * 1024 * 1024 / 1024 } as any);
            vi.mocked(fs.promises.access).mockResolvedValue(undefined);
        });

        // Route the shared request.findMany mock by the status (or `{ in: [...] }` statuses) it's querying.
        const routeRequestsByStatus = (byStatus: Record<string, any[]>) => {
            mocks.findManyRequests.mockImplementation((args: any) => {
                const status = args?.where?.status;
                const statuses: string[] = typeof status === 'string' ? [status] : (status?.in ?? []);
                return Promise.resolve(statuses.flatMap(s => byStatus[s] || []));
            });
        };

        it('flags genuinely STALLED imports as an error (DEGRADED)', async () => {
            routeRequestsByStatus({ STALLED: [{ id: 'r1', activeDownloadName: 'Broken Import #1' }] });
            const result = await runSystemHealthCheck();
            const stalled = result.checks.find(c => c.id === 'stalled_dls');
            expect(stalled?.status).toBe('error');
            expect(result.status).toBe('DEGRADED');
        });

        it('leaves out a request held for a paused service: it is tried again on its own (beta.070)', async () => {
            routeRequestsByStatus({});
            await runSystemHealthCheck();
            expect(mocks.findManyRequests).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: 'STALLED', heldFor: null, retryCount: { gte: 3 } }) }));
        });

        it('does NOT flag AWAITING_RELEASE items — reports them as informational ok', async () => {
            routeRequestsByStatus({ AWAITING_RELEASE: [{ id: 'r2', activeDownloadName: 'The Dogsitter #1' }] });
            const result = await runSystemHealthCheck();

            const awaiting = result.checks.find(c => c.id === 'awaiting_release');
            expect(awaiting?.status).toBe('ok');
            expect(awaiting?.details).toContain('The Dogsitter #1');

            // Stalled check stays green, and one "not out yet" item must not degrade the instance.
            expect(result.checks.find(c => c.id === 'stalled_dls')?.status).toBe('ok');
            expect(result.status).toBe('HEALTHY');
        });

        it('reports NOT_FOUND items (searched everywhere, nothing yet) as informational ok too', async () => {
            routeRequestsByStatus({
                NOT_FOUND: [{ id: 'r3', activeDownloadName: 'Saga #61' }],
                AWAITING_RELEASE: [{ id: 'r4', activeDownloadName: 'The Dogsitter #2' }],
            });
            const result = await runSystemHealthCheck();

            const awaiting = result.checks.find(c => c.id === 'awaiting_release');
            expect(awaiting?.status).toBe('ok');
            expect(awaiting?.details).toEqual(expect.arrayContaining(['Saga #61', 'The Dogsitter #2']));
            expect(result.status).toBe('HEALTHY');
        });

        it('honors the flag_stalled_requests=false toggle (stalled no longer errors)', async () => {
            mocks.findManySettings.mockResolvedValueOnce([
                { key: 'cv_api_key', value: 'valid_key' },
                { key: 'download_path', value: '/downloads' },
                { key: 'last_backup_sync', value: Date.now().toString() },
                { key: 'cloudflare_block_time', value: '0' },
                { key: 'cv_rate_limit_time', value: '0' },
                { key: 'metron_rate_limit_time', value: '0' },
                { key: 'flag_stalled_requests', value: 'false' }
            ]);
            routeRequestsByStatus({ STALLED: [{ id: 'r1', activeDownloadName: 'Broken Import #1' }] });

            const result = await runSystemHealthCheck();
            const stalled = result.checks.find(c => c.id === 'stalled_dls');
            expect(stalled?.status).toBe('ok');
            expect(stalled?.message).toContain('disabled');
            expect(result.status).toBe('HEALTHY');
        });

        // beta.024: a download client's download the client no longer lists stays Downloading and is
        // never imported. The client list swallows each client's errors, so this only warns.
        describe('downloads no client lists', () => {
            const quietQuery = () => mocks.findManyRequests.mock.calls.map(([a]: any[]) => a).find((a: any) => a?.where?.status === 'DOWNLOADING');

            it('warns about a request Downloading for a day that no download client lists', async () => {
                routeRequestsByStatus({ DOWNLOADING: [
                    { id: 'r5', activeDownloadName: 'Saga 061', downloadLink: 'gone-hash' },
                    { id: 'r6', activeDownloadName: 'Paper Girls 01', downloadLink: 'abc123' },
                ] });
                mocks.getAllActiveDownloads.mockResolvedValueOnce([{ id: 'ABC123', name: 'Paper.Girls.01' }]);

                const result = await runSystemHealthCheck();

                const quiet = result.checks.find(c => c.id === 'quiet_downloads');
                expect(quiet?.status).toBe('warning');
                expect(quiet?.message).toContain('1 request(s) have been Downloading for over 24 h and no download client lists their download');
                expect(quiet?.details).toEqual(['Saga 061']);
                expect(quiet?.items).toEqual([{ id: 'r5', name: 'Saga 061' }]);
                expect(result.status).toBe('WARNING');
            });

            it('is satisfied when a client lists each one', async () => {
                routeRequestsByStatus({ DOWNLOADING: [{ id: 'r6', activeDownloadName: 'Paper Girls 01', downloadLink: 'abc123' }] });
                mocks.getAllActiveDownloads.mockResolvedValueOnce([{ id: 'abc123', name: 'Paper Girls 01' }]);

                const result = await runSystemHealthCheck();

                expect(result.checks.find(c => c.id === 'quiet_downloads')?.status).toBe('ok');
                expect(result.status).toBe('HEALTHY');
            });

            it('asks no client when nothing has been Downloading a day, and leaves our own direct downloads out', async () => {
                routeRequestsByStatus({});
                const before = Date.now();
                const result = await runSystemHealthCheck();

                expect(result.checks.find(c => c.id === 'quiet_downloads')?.status).toBe('ok');
                expect(mocks.getAllActiveDownloads).not.toHaveBeenCalled();
                const where = quietQuery()?.where;
                expect(where).toMatchObject({ status: 'DOWNLOADING', directDownloadAt: null, downloadLink: { not: null, notIn: ['', 'PENDING_MATCH'] } });
                const quietSince = where.updatedAt.lt.getTime();
                expect(quietSince).toBeLessThanOrEqual(before - 24 * 60 * 60 * 1000 + 5000);
                expect(quietSince).toBeGreaterThan(before - 24 * 60 * 60 * 1000 - 60000);
                expect(where.OR).toBeDefined();
            });
        });
    });

    // Metron beta 3 (#216 follow-up): Metron is retiring username/password sign-in for its API in
    // favour of API tokens, so an install still on a password is told how to switch before it breaks.
    describe('Metron sign-in', () => {
        const base = () => [
            { key: 'cv_api_key', value: 'valid_key' },
            { key: 'download_path', value: '/downloads' },
            { key: 'last_backup_sync', value: Date.now().toString() },
            { key: 'cloudflare_block_time', value: '0' },
            { key: 'cv_rate_limit_time', value: '0' },
            { key: 'metron_rate_limit_time', value: '0' },
        ];

        it('nudges an install signed in with a username and password toward an API token', async () => {
            mocks.findManySettings.mockResolvedValueOnce([...base(), { key: 'metron_user', value: 'adam' }, { key: 'metron_pass', value: 'pw' }]);

            const result = await runSystemHealthCheck();
            const auth = result.checks.find(c => c.id === 'metron_auth');

            expect(auth?.status).toBe('warning');
            expect(auth?.message).toMatch(/API token/);
            expect(auth?.message).toMatch(/Profile → API Tokens/);
            expect(auth?.actionLink).toBe('/admin/settings');
        });

        it('is satisfied by an API token, with or without the old username and password', async () => {
            mocks.findManySettings.mockResolvedValueOnce([...base(), { key: 'metron_api_token', value: 'tok' }, { key: 'metron_user', value: 'adam' }, { key: 'metron_pass', value: 'pw' }]);

            const result = await runSystemHealthCheck();
            const auth = result.checks.find(c => c.id === 'metron_auth');

            expect(auth?.status).toBe('ok');
            expect(auth?.message).toMatch(/API token/);
        });

        it('hands the modal the Metron state behind the limits line (it counts down from it live)', async () => {
            mocks.findManySettings.mockResolvedValueOnce([...base(), { key: 'metron_api_usage', value: JSON.stringify({ '/issue': [Date.now() - 1_000] }) }]);

            const result = await runSystemHealthCheck();
            const limits = result.checks.find(c => c.id === 'metron_limit') as any;

            expect(limits?.metron).toMatchObject({ status: { burst: {}, sustained: {} }, localCalls24h: 1, rateLimitFlagMs: 0 });
        });

        it('says nothing when Metron isn\'t set up (it is optional)', async () => {
            mocks.findManySettings.mockResolvedValueOnce(base());

            const result = await runSystemHealthCheck();

            expect(result.checks.find(c => c.id === 'metron_auth')).toBeUndefined();
        });
    });
});