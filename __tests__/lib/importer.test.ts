import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { Importer } from '@/lib/importer';
import { prisma } from '@/lib/db';
import fs from 'fs-extra';
// Import the queue so we can assert against the mock
import { omnibusQueue } from '@/lib/queue';
import { loggerLog } from '../helpers/setup-global';
import { notifierSendAlert } from '../helpers/setup-global';
import { pinPlatform } from '../helpers/platform';

// 1. Hoist the mocks
const mocks = vi.hoisted(() => ({
    // Where a request stands when an import reads it again (beta.070); a reset goes back to this.
    findUniqueRequest: vi.fn(async (): Promise<any> => ({ status: 'DOWNLOADING' })),
    findManySettings: vi.fn(),
    findManyLibraries: vi.fn(),
    findFirstSeries: vi.fn(),
    findFirstClient: vi.fn(),
    getAllActiveDownloads: vi.fn(),
    updateRequest: vi.fn(),
    updateManyRequest: vi.fn().mockResolvedValue({ count: 2 }),
    recordHandoff: vi.fn().mockResolvedValue(1),
    // #240 review: the per-file row written before its own move, and its two corrections.
    recordPendingHandoff: vi.fn().mockResolvedValue(true),
    dropPendingHandoff: vi.fn().mockResolvedValue(undefined),
    rekeyPendingHandoff: vi.fn().mockResolvedValue(undefined),
    // The magic-number fix, identity by default: one test renames through it.
    fixMagicNumber: vi.fn((p: string) => p),
    createIssue: vi.fn(),
    upsertSeries: vi.fn(),
    updateSeries: vi.fn(),
    log: vi.fn(),
    sendAlert: vi.fn(),
    detectManga: vi.fn().mockResolvedValue(false),
    parseComicInfo: vi.fn().mockResolvedValue({}),
    convertCbrToCbz: vi.fn().mockResolvedValue(null),
    syncSeriesMetadata: vi.fn().mockResolvedValue(true),
    // global fetch (engine nested-pack offload)
    fetch: vi.fn(),
    zipGetEntries: vi.fn().mockReturnValue([]),
    // The ZIP index reader (end record + central directory only) - readable by default.
    readZipEntryNames: vi.fn().mockResolvedValue(['01.jpg']),
    requeue: vi.fn().mockResolvedValue('requeued'),
    // The saved-folder check (its own real-fs tests live in stored-folder.test.ts) - fine by default.
    storedFolderProblem: vi.fn().mockReturnValue(null),
    // beta.022: whether Omnibus can write to the library folder - writable by default.
    storedFolderWriteProblem: vi.fn().mockReturnValue(null),
    // beta.023: where a file goes without replacing one (its own real-fs tests live in
    // unique-path.test.ts) - the name is free by default.
    resolveUniquePathSync: vi.fn(),
    createSeries: vi.fn(),
    // beta.069: every series' folder, for whether one holds others.
    findManySeries: vi.fn().mockResolvedValue([]),
    cachedCvGet: vi.fn(),
    metronSeriesDetails: vi.fn(),
}));

// 2. Deeply Mock Dependencies to save RAM and prevent OOM crashes
vi.mock('@/lib/db', () => ({
    prisma: {
        request: { findUnique: mocks.findUniqueRequest, update: mocks.updateRequest, updateMany: mocks.updateManyRequest, findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) },
        systemSetting: { findMany: mocks.findManySettings, findUnique: vi.fn().mockResolvedValue(null) },
        library: { findMany: mocks.findManyLibraries },
        series: { findFirst: mocks.findFirstSeries, findMany: mocks.findManySeries, upsert: mocks.upsertSeries, update: mocks.updateSeries, create: mocks.createSeries },
        issue: { create: mocks.createIssue, findFirst: vi.fn(), update: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
        downloadClient: { findFirst: mocks.findFirstClient },
        attachedVolume: { findMany: vi.fn().mockResolvedValue([]) },
    }
}));

vi.mock('fs-extra', () => ({
    default: {
        existsSync: vi.fn(), // We will mock this per-test
        statSync: vi.fn().mockReturnValue({ isDirectory: () => false, size: 1000000 }),
        promises: { readdir: vi.fn().mockResolvedValue([]), stat: vi.fn().mockResolvedValue({ isFile: () => true }) },
        ensureDir: vi.fn().mockResolvedValue(true),
        move: vi.fn().mockResolvedValue(true),
        copy: vi.fn().mockResolvedValue(true),
        writeFile: vi.fn().mockResolvedValue(true),
        writeFileSync: vi.fn(),
        remove: vi.fn().mockResolvedValue(true),
        // The file-signature reads: no bytes to read unless a test gives them (#276).
        openSync: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
        readSync: vi.fn().mockReturnValue(0),
        closeSync: vi.fn(),
    }
}));

// Mock the queue so the dynamic import intercepts this instead of the real Redis connection
vi.mock('@/lib/queue', () => ({
    omnibusQueue: {
        add: vi.fn().mockResolvedValue(true)
    }
}));

// #240 PR B: the importer records the handoff and nothing else — the row-writing itself is unit
// tested in import-handoff.test.ts, and the relative-path key is mocked to its basename here so the
// assertions read as intent rather than as /tmp path arithmetic.
vi.mock('@/lib/import-handoff', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/import-handoff')>()),
    newImportBatchId: () => 'batch_test',
    watchedRelativePath: (_dir: string, filePath: string) => filePath.split(/[\\/]/).pop(),
    recordImportHandoff: mocks.recordHandoff,
    recordPendingHandoff: mocks.recordPendingHandoff,
    dropPendingHandoff: mocks.dropPendingHandoff,
    rekeyPendingHandoff: mocks.rekeyPendingHandoff,
}));

// Identity by default, so the batch tests keep the name the importer planned; one test renames a file
// through it to prove the row follows.
// The signature reading itself (signatureComicExt) is the real one.
vi.mock('@/lib/utils/archive-signature', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/utils/archive-signature')>()),
    fixMagicNumberSync: mocks.fixMagicNumber,
}));

vi.mock('@/lib/utils/path-resolver', () => ({ resolveRemotePath: vi.fn((path) => path) }));
vi.mock('@/lib/download-clients', () => ({ DownloadService: { getAllActiveDownloads: mocks.getAllActiveDownloads } }));

// Prevent heavy libraries from loading
vi.mock('@/lib/manga-detector', () => ({ detectManga: mocks.detectManga }));
vi.mock('@/lib/metadata/metadata-cache', () => ({ cachedCvGet: mocks.cachedCvGet }));
vi.mock('@/lib/metadata/providers/metron', () => ({ MetronProvider: class { getSeriesDetails = mocks.metronSeriesDetails; } }));
vi.mock('@/lib/metadata-extractor', () => ({ parseComicInfo: mocks.parseComicInfo }));
vi.mock('@/lib/converter', () => ({ convertCbrToCbz: mocks.convertCbrToCbz }));
vi.mock('@/lib/metadata-fetcher', () => ({ syncSeriesMetadata: mocks.syncSeriesMetadata }));
vi.mock('adm-zip', () => ({ default: class AdmZipMock { getEntries() { return mocks.zipGetEntries(); } } }));
vi.mock('axios');
vi.mock('@/lib/utils/archive-pages', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/utils/archive-pages')>()),
    readZipEntryNames: mocks.readZipEntryNames,
}));
vi.mock('@/lib/requeue', async (original) => ({ ...await original<typeof import('@/lib/requeue')>(), requeueWithNextRelease: mocks.requeue }));
vi.mock('@/lib/utils/stored-folder', () => ({ storedFolderProblem: mocks.storedFolderProblem, storedFolderWriteProblem: mocks.storedFolderWriteProblem }));
vi.mock('@/lib/utils/unique-path', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/lib/utils/unique-path')>()),
    resolveUniquePathSync: mocks.resolveUniquePathSync,
}));

describe('File System: Importer Engine', () => {
    beforeEach(() => {
        
        mocks.findManySettings.mockResolvedValue([
            { key: 'download_path', value: '/downloads' },
            { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
            { key: 'file_naming_pattern', value: '{Series} #{Issue}' }
        ]);
        mocks.findManyLibraries.mockResolvedValue([
            { id: 'lib_1', path: '/library/comics', isManga: false, isDefault: true }
        ]);
        
        // CRITICAL FIX: Reset fs.existsSync to TRUE by default so files are "found"
        vi.mocked(fs.existsSync).mockReset();
        vi.mocked(fs.existsSync).mockReturnValue(true);

        // Default: engine offload unavailable → the importer falls back to local AdmZip paths.
        vi.stubGlobal('fetch', mocks.fetch);
        mocks.fetch.mockRejectedValue(new Error('engine unavailable'));
        mocks.zipGetEntries.mockReturnValue([]);
        mocks.getAllActiveDownloads.mockResolvedValue([]);
        mocks.findFirstClient.mockResolvedValue(null);
        mocks.storedFolderProblem.mockReset();
        mocks.storedFolderProblem.mockReturnValue(null);
        mocks.storedFolderWriteProblem.mockReset();
        mocks.storedFolderWriteProblem.mockReturnValue(null);
        mocks.resolveUniquePathSync.mockReset();
        mocks.resolveUniquePathSync.mockImplementation((dir: string, name: string) => path.join(dir, name));
    });

    // beta.018 follow-up: a Root Path saved before Settings checked it (a Windows path under Docker,
    // a leading space, a folder nothing is mounted at) surfaced only as a bare EACCES deep in the
    // copy. The importer now names the library and the fix, and touches nothing.
    it('refuses a library whose saved Root Path the server can\'t use, naming the library and the fix', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
        });
        mocks.findFirstSeries.mockResolvedValueOnce({
            id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
        });
        mocks.findManyLibraries.mockResolvedValue([
            { id: 'lib_1', name: 'Standard Comics', path: 'C:\\Comics', isManga: false, isDefault: true }
        ]);
        mocks.storedFolderProblem.mockImplementation((p: string) =>
            p === 'C:\\Comics' ? '"C:\\Comics" is a Windows path, and Omnibus runs inside a Linux container that can\'t see it.' : null
        );
        vi.mocked(fs.copy).mockClear();
        vi.mocked(fs.ensureDir).mockClear();

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(false);
        expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining('library "Standard Comics"'), 'error');
        expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining('"C:\\Comics" is a Windows path'), 'error');
        expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining('Settings → Library & Files'), 'error');
        expect(fs.copy).not.toHaveBeenCalled();
        expect(vi.mocked(fs.ensureDir).mock.calls.some(([p]) => String(p).includes('C:\\Comics'))).toBe(false);
        expect(mocks.createIssue).not.toHaveBeenCalled();
        // beta.008: the request says why (it used to sit at 100% with the reason only in the log), and
        // its status is left alone so the next import attempt can still pick it up.
        expect(mocks.updateRequest).toHaveBeenCalledWith({
            where: { id: 'req_1' },
            data: { statusNote: expect.stringMatching(/library "Standard Comics".*Windows path.*Settings → Library & Files/) }
        });
    });

    it('notes a request that has no library to import into, without touching its status', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
        });
        mocks.findFirstSeries.mockResolvedValueOnce({
            id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: null, isManga: false
        });
        mocks.findManyLibraries.mockResolvedValue([]);

        expect(await Importer.importRequest('req_1')).toBe(false);
        expect(mocks.updateRequest).toHaveBeenCalledWith({
            where: { id: 'req_1' },
            data: { statusNote: expect.stringContaining('no library to import into') }
        });
    });

    it('notes a request whose folder pattern gives no folder, without touching its status', async () => {
        // {Imprint} alone, for a series with no imprint, leaves nothing to make a folder from.
        mocks.findManySettings.mockResolvedValue([
            { key: 'download_path', value: '/downloads' },
            { key: 'folder_naming_pattern', value: '{Imprint}' },
            { key: 'file_naming_pattern', value: '{Series} #{Issue}' }
        ]);
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
        });
        mocks.findFirstSeries.mockResolvedValueOnce({
            id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
        });
        vi.mocked(fs.copy).mockClear();

        expect(await Importer.importRequest('req_1')).toBe(false);
        expect(mocks.updateRequest).toHaveBeenCalledWith({
            where: { id: 'req_1' },
            data: { statusNote: expect.stringMatching(/folder pattern "\{Imprint\}" gives no folder for Batman/) }
        });
        expect(fs.copy).not.toHaveBeenCalled();
    });

    it('should stall the request if the downloaded file is missing from the hard drive', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman_01.cbz', retryCount: 25
        });
        
        // Simulate: The file itself doesn't exist, BUT the base download directory DOES exist
        vi.mocked(fs.existsSync).mockImplementation((path: any) => {
            if (typeof path === 'string' && path.includes('Batman_01')) return false; // File is missing
            return true; // Parent directory (/downloads) is online
        });

        const result = await Importer.importRequest('req_1');
        
        expect(result).toBe(false);
        // Assert it marked the request as stalled after 20+ missing attempts, saying why (beta.008)
        expect(mocks.updateRequest).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'STALLED', statusNote: expect.stringContaining('path mappings') })
        }));
    });

    it('should successfully rename and copy a comic to the library', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
        });
        
        // Mock the series metadata
        mocks.findFirstSeries.mockResolvedValueOnce({
            id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
        });

        const result = await Importer.importRequest('req_1');
        
        expect(result).toBe(true);

        // FIX: Omnibus COPIES torrent files to preserve seeding!
        expect(fs.copy).toHaveBeenCalledWith(
            expect.any(String),
            expect.stringContaining('Batman #001.cbz'),
            expect.any(Object)
        );

        // Assert it created the issue in the database
        expect(mocks.createIssue).toHaveBeenCalled();
        
        // Assert it sent the "Comic Available" notification
        expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.any(Object));

        // Assert the dynamic BullMQ deduplication logic was triggered correctly
        expect(omnibusQueue.add).toHaveBeenCalledWith(
            'METADATA_SYNC',
            expect.objectContaining({ seriesIds: expect.any(Array) }),
            expect.objectContaining({
                jobId: expect.stringContaining('METADATA_SYNC_MATCH_series_1_'),
                delay: 600000
            })
        );
    });

    // Issue.fileAddedAt (#206 follow-up): a download is an arrival. The placeholder a monitored
    // download fills keeps its old createdAt, so the arrival time has to be stamped here.
    describe('fileAddedAt', () => {
        const batmanRequest = () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
            });
        };
        const issueRow = (over: Record<string, unknown>) => ({
            id: 'iss_1', seriesId: 'series_1', number: '1', isAnnual: false, name: null, description: null,
            writers: null, artists: null, characters: null, metadataId: '900001', metadataSource: 'COMICVINE', matchState: 'MATCHED',
            ...over,
        });
        afterEach(async () => {
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([]);
        });

        it('stamps a new row it creates', async () => {
            batmanRequest();
            const before = Date.now();
            await Importer.importRequest('req_1');
            const data = mocks.createIssue.mock.calls.at(-1)![0].data;
            expect(data.fileAddedAt).toBeInstanceOf(Date);
            expect(data.fileAddedAt.getTime()).toBeGreaterThanOrEqual(before);
        });

        it('stamps the WANTED placeholder it fills', async () => {
            batmanRequest();
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([issueRow({ filePath: null, status: 'WANTED', fileAddedAt: null })]);
            await Importer.importRequest('req_1');
            const data = (prisma.issue.update as any).mock.calls.at(-1)[0].data;
            expect(data.filePath).toContain('Batman #001.cbz');
            expect(data.fileAddedAt).toBeInstanceOf(Date);
        });

        // #295: a row whose file is still on disk keeps it (see "never orphans" below), so the
        // download only fills a row whose old file is gone - and that is no new arrival either.
        it('leaves the stamp alone when the download fills a row whose old file is gone', async () => {
            batmanRequest();
            vi.mocked(fs.existsSync).mockImplementation((p: any) => !String(p).endsWith('Batman #01.cbr'));
            const { prisma } = await import('@/lib/db');
            const OLD = new Date('2026-06-01T08:00:00.000Z');
            (prisma.issue.findMany as any).mockResolvedValue([issueRow({ filePath: '/library/comics/DC Comics/Batman (2016)/Batman #01.cbr', status: 'DOWNLOADED', fileAddedAt: OLD })]);
            await Importer.importRequest('req_1');
            const data = (prisma.issue.update as any).mock.calls.at(-1)[0].data;
            expect(data.filePath).toContain('Batman #001.cbz');
            expect('fileAddedAt' in data).toBe(false);
        });
    });

    // #255: a Special is requested against its parent's volume under its own name, so its download
    // lands in the parent - where its "#1" must fill the Special's own row, never the run's #1.
    describe('a Special', () => {
        const parent = () => mocks.findFirstSeries.mockResolvedValueOnce({
            id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false,
        });
        const issueRow = (over: Record<string, unknown>) => ({
            id: 'iss_1', seriesId: 'series_1', number: '1', isAnnual: false, name: null, description: null, releaseDate: null,
            writers: null, artists: null, characters: null, metadataId: '900001', metadataSource: 'COMICVINE', matchState: 'MATCHED',
            attachedVolumeId: null, ...over,
        });
        const lanes = async (rows: unknown[]) => {
            const { prisma } = await import('@/lib/db');
            (prisma.attachedVolume.findMany as any).mockResolvedValueOnce([{ id: 'av_sp', name: 'Batman: Ark-M', kind: 'SPECIAL' }]);
            (prisma.issue.findMany as any).mockResolvedValue(rows);
            return prisma;
        };
        afterEach(async () => {
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([]);
        });

        it("names the download after the Special and fills the Special's own row", async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_sp', status: 'DOWNLOADING', activeDownloadName: 'Batman Ark-M Special 01 (2026).cbz', volumeId: 'cv_123', createdAt: new Date(),
            });
            parent();
            const prisma = await lanes([
                issueRow({ filePath: '/library/comics/DC Comics/Batman (2016)/Batman #001.cbz', status: 'DOWNLOADED' }),
                issueRow({ id: 'sp_1', metadataId: '1151955', attachedVolumeId: 'av_sp', filePath: null, status: 'WANTED', releaseDate: '2026-01-14' }),
            ]);

            await Importer.importRequest('req_sp');

            const updates = (prisma.issue.update as any).mock.calls.map((c: any[]) => c[0]);
            const filled = updates.find((u: any) => u.data?.filePath);
            expect(filled.where).toEqual({ id: 'sp_1' });
            expect(filled.data.filePath).toContain('Batman Ark-M #001 (2026).cbz');
            expect(updates.some((u: any) => u.where?.id === 'iss_1' && u.data?.filePath)).toBe(false);
        });

        it("never fills a Special's row with the run's issue of the same number", async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_run', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date(),
            });
            parent();
            const prisma = await lanes([
                issueRow({ id: 'sp_1', metadataId: '1151955', attachedVolumeId: 'av_sp', filePath: null, status: 'WANTED' }),
            ]);

            await Importer.importRequest('req_run');

            expect((prisma.issue.update as any).mock.calls.some((c: any[]) => c[0].where?.id === 'sp_1' && c[0].data?.filePath)).toBe(false);
            expect(mocks.createIssue.mock.calls.at(-1)![0].data.filePath).toContain('Batman #001.cbz');
        });

        // By import time activeDownloadName is the release's title, which needn't start with the
        // Special's name. The file's ComicInfo id is checked first: it names the Special's row.
        const unnamedRelease = async (comicInfo: Record<string, unknown>) => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_sp', status: 'DOWNLOADING', activeDownloadName: 'Ark-M 001 (2026).cbz', volumeId: 'cv_123', createdAt: new Date(),
            });
            mocks.parseComicInfo.mockResolvedValueOnce({ number: '1', ...comicInfo });
            parent();
            const prisma = await lanes([
                issueRow({ filePath: '/library/comics/DC Comics/Batman (2016)/Batman #001.cbz', status: 'DOWNLOADED' }),
                issueRow({ id: 'sp_1', metadataId: '1151955', attachedVolumeId: 'av_sp', filePath: null, status: 'WANTED', releaseDate: '2026-01-14' }),
            ]);
            await Importer.importRequest('req_sp');
            return (prisma.issue.update as any).mock.calls.map((c: any[]) => c[0]).filter((u: any) => u.data?.filePath);
        };

        it("fills the Special's row its ComicInfo id names, though the release title doesn't name it", async () => {
            const filled = await unnamedRelease({ metadataIssueId: '1151955', metadataSource: 'COMICVINE' });
            expect(filled.map((u: any) => u.where)).toEqual([{ id: 'sp_1' }]);
            expect(filled[0].data.filePath).toContain('Batman Ark-M #001 (2026).cbz');
        });

        it("takes the id only with its provider: the same number from another provider is not the Special's", async () => {
            const filled = await unnamedRelease({ metadataIssueId: '1151955', metadataSource: 'METRON' });
            expect(filled.some((u: any) => u.where?.id === 'sp_1')).toBe(false);
        });

        // Only a Special's row decides by id. A Special's file a tagger matched to the parent's #1 still
        // carries a name that says what it is, and goes to its lane by that.
        it("still goes to its lane by name when its ComicInfo carries the run's id", async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_sp', status: 'DOWNLOADING', activeDownloadName: 'Batman Ark-M Special 01 (2026).cbz', volumeId: 'cv_123', createdAt: new Date(),
            });
            mocks.parseComicInfo.mockResolvedValueOnce({ number: '1', metadataIssueId: '900001', metadataSource: 'COMICVINE' });
            parent();
            const prisma = await lanes([
                issueRow({ filePath: '/library/comics/DC Comics/Batman (2016)/Batman #001.cbz', status: 'DOWNLOADED' }),
                issueRow({ id: 'sp_1', metadataId: '1151955', attachedVolumeId: 'av_sp', filePath: null, status: 'WANTED', releaseDate: '2026-01-14' }),
            ]);

            await Importer.importRequest('req_sp');

            const filled = (prisma.issue.update as any).mock.calls.map((c: any[]) => c[0]).filter((u: any) => u.data?.filePath);
            expect(filled.map((u: any) => u.where)).toEqual([{ id: 'sp_1' }]);
        });
    });

    // #271: a download whose only Annual sign is its ComicInfo <Format> while its ComicInfo id is the
    // run's same-number issue is that run issue - it fills the run's row under the run's name instead
    // of becoming an annual twin that takes the run's id. Any other Annual sign, or no run issue's
    // id, leaves it an annual as before.
    describe('a Format-only annual (#271)', () => {
        const runRow = (over: Record<string, unknown>) => ({
            id: 'run_2', seriesId: 'series_1', number: '2', isAnnual: false, name: null, description: null, releaseDate: null,
            writers: null, artists: null, characters: null, metadataId: '911244', metadataSource: 'COMICVINE', matchState: 'MATCHED',
            attachedVolumeId: null, filePath: null, status: 'WANTED', ...over,
        });
        const download = async (activeDownloadName: string, comicInfo: Record<string, unknown>) => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_wf', status: 'DOWNLOADING', activeDownloadName, volumeId: 'cv_123', createdAt: new Date(),
            });
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'Batman', number: '2', format: 'Annual', metadataSource: 'COMICVINE', ...comicInfo });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false,
            });
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([runRow({})]);
            await Importer.importRequest('req_wf');
            const filled = (prisma.issue.update as any).mock.calls.map((c: any[]) => c[0]).filter((u: any) => u.data?.filePath);
            const created = mocks.createIssue.mock.calls.map((c: any[]) => c[0].data);
            return { filled, created };
        };
        afterEach(async () => {
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([]);
        });

        it("fills the run's row under the run's name when its ComicInfo id is that run issue's", async () => {
            const { filled, created } = await download('Batman 02.cbz', { metadataIssueId: '911244' });
            expect(filled.map((u: any) => u.where)).toEqual([{ id: 'run_2' }]);
            expect(filled[0].data.filePath).toMatch(/Batman #002\.cbz$/);
            expect(created).toEqual([]);
        });

        it('stays an annual without a run issue\'s id', async () => {
            const { filled, created } = await download('Batman 02.cbz', { metadataIssueId: '555555' });
            expect(filled).toEqual([]);
            expect(created.at(-1)).toMatchObject({ isAnnual: true, number: '2' });
            expect(created.at(-1).filePath).toContain('Batman Annual #002');
        });

        it('stays an annual when its name says Annual too', async () => {
            const { filled, created } = await download('Batman Annual 02.cbz', { metadataIssueId: '911244' });
            expect(filled.some((u: any) => u.where?.id === 'run_2')).toBe(false);
            expect(created.at(-1)).toMatchObject({ isAnnual: true });
        });
    });

    // A download never orphans a file the library already has. The run's #1 may already hold a file;
    // when the download's own ComicInfo names a DIFFERENT issue (an annual with no Annual sign, a
    // mislabelled release), filling that row would leave its file on disk with no row - so the
    // download gets a row of its own and the request goes to Needs Review instead. A run download
    // also never fills a collected edition's book.
    describe('never orphans a file the library already has', () => {
        const runRow = (over: Record<string, unknown>) => ({
            id: 'run_1', seriesId: 'series_1', number: '1', isAnnual: false, name: null, description: null, releaseDate: null,
            writers: null, artists: null, characters: null, metadataId: '900001', metadataSource: 'COMICVINE', matchState: 'MATCHED',
            attachedVolumeId: null, filePath: '/library/comics/DC Comics/Batman (2016)/Batman #001.cbz', status: 'DOWNLOADED', ...over,
        });
        const download = async (rows: unknown[], comicInfo: Record<string, unknown> | null, request: Record<string, unknown> = {}) => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date(), ...request,
            });
            mocks.parseComicInfo.mockResolvedValueOnce(comicInfo);
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false,
            });
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue(rows);
            (prisma.issue.update as any).mockClear();
            mocks.createIssue.mockClear();
            mocks.updateRequest.mockClear();
            notifierSendAlert.mockClear();
            await Importer.importRequest('req_1');
            return {
                filled: (prisma.issue.update as any).mock.calls.map((c: any[]) => c[0]).filter((u: any) => u.data?.filePath),
                created: mocks.createIssue.mock.calls.map((c: any[]) => c[0].data),
                statuses: mocks.updateRequest.mock.calls.map((c: any[]) => c[0].data).filter((d: any) => d.status),
            };
        };
        afterEach(async () => {
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([]);
        });

        it("keeps the run's file when the download's ComicInfo names another issue: its own row, and Needs Review", async () => {
            const { filled, created, statuses } = await download([runRow({})],
                { series: 'Batman', number: '1', metadataIssueId: '700777', metadataSource: 'COMICVINE' });
            expect(filled).toEqual([]);
            expect(created).toHaveLength(1);
            expect(created[0]).toMatchObject({ number: '1', metadataId: '700777', metadataSource: 'COMICVINE' });
            expect(statuses.map((d: any) => d.status)).toEqual(['NEEDS_REVIEW']);
            expect(statuses[0].statusNote).toMatch(/#1/);
            // beta.023: held - #1 is in the library, so the re-check would close it within a minute.
            expect(statuses[0].reviewHeld).toBe(true);
            expect(notifierSendAlert.mock.calls.some((c: any[]) => c[0] === 'comic_available')).toBe(false);
        });

        it("fills the row as before when the row's old file is gone", async () => {
            vi.mocked(fs.existsSync).mockImplementation((p: any) => !String(p).endsWith('Batman (2016)/Batman #001.cbz'));
            const { filled, created, statuses } = await download([runRow({})],
                { series: 'Batman', number: '1', metadataIssueId: '700777', metadataSource: 'COMICVINE' });
            expect(filled.map((u: any) => u.where)).toEqual([{ id: 'run_1' }]);
            expect(created).toEqual([]);
            expect(statuses.map((d: any) => d.status)).toEqual(['COMPLETED']);
        });

        // #295: a download of the issue a row already has on disk is a second copy (a stale download
        // folder, a duplicate request, a file that came in another way meanwhile) - nothing in Omnibus
        // asks for an issue it has. The library's file wins, as in match-series (#293): the download
        // isn't copied or moved anywhere and no row changes.
        // Needs Review slice: when the library's file is the issue the request asked for, the request is
        // done - closed at once, with a note that lasts (a review was closed by the reconciler a minute
        // later, its note wiped and its alert saying a pack had imported) and an alert that says the issue
        // was already there. A request for another issue still waits for a person.
        const availableAlerts = () => notifierSendAlert.mock.calls.filter((c: any[]) => c[0] === 'comic_available');

        it("keeps the row's file when the download is the same issue: nothing copied, the request closed with a lasting note (#295)", async () => {
            vi.mocked(fs.copy).mockClear();
            vi.mocked(fs.move).mockClear();
            const { filled, created, statuses } = await download([runRow({})],
                { series: 'Batman', number: '1', metadataIssueId: '900001', metadataSource: 'COMICVINE' });
            expect(filled).toEqual([]);
            expect(created).toEqual([]);
            expect(fs.copy).not.toHaveBeenCalled();
            expect(fs.move).not.toHaveBeenCalled();
            expect(statuses.map((d: any) => d.status)).toEqual(['COMPLETED']);
            expect(statuses[0]).toMatchObject({ progress: 100, notified: false });
            expect(statuses[0].statusNote).toContain('#1');
            expect(statuses[0].statusNote).toContain('Batman #001.cbz');
            expect(statuses[0].statusNote).toContain('Batman 01.cbz');
            expect(statuses[0].statusNote).toMatch(/already in the library/);
            expect(loggerLog.mock.calls.some((c: any[]) => /already has a file/.test(String(c[0])))).toBe(true);
        });

        it('tells the requester once that the issue was already in the library - not that something imported', async () => {
            await download([runRow({})], { series: 'Batman', number: '1' }, { user: { username: 'reader', email: 'r@example.test' } });
            expect(availableAlerts()).toHaveLength(1);
            const [, alert] = availableAlerts()[0];
            expect(alert).toMatchObject({ user: 'reader', email: 'r@example.test' });
            expect(alert.description).toMatch(/#1 of Batman is already in your library/);
            expect(alert.description).not.toMatch(/pack|imported|since the review/i);
        });

        it('closes a request that asked for that very issue by its stored number', async () => {
            const { statuses } = await download([runRow({})], { series: 'Batman', number: '1' }, { issueNumber: '1' });
            expect(statuses.map((d: any) => d.status)).toEqual(['COMPLETED']);
            expect(availableAlerts()).toHaveLength(1);
        });

        it('leaves a request for another issue at Needs Review, saying which issue it is for', async () => {
            const { filled, created, statuses } = await download([runRow({})], { series: 'Batman', number: '1' }, { issueNumber: '2' });
            expect(filled).toEqual([]);
            expect(created).toEqual([]);
            expect(statuses.map((d: any) => d.status)).toEqual(['NEEDS_REVIEW']);
            expect(statuses[0].statusNote).toContain('Batman #001.cbz');
            expect(statuses[0].statusNote).toMatch(/The request is for #2\./);
            expect(availableAlerts()).toHaveLength(0);
        });

        it("leaves a request for Annual #1 at Needs Review when the run's #1 is the one in the library (15D)", async () => {
            const { statuses } = await download([runRow({})], { series: 'Batman', number: '1' }, { issueNumber: '1', isAnnual: true, attachedVolumeId: null });
            expect(statuses.map((d: any) => d.status)).toEqual(['NEEDS_REVIEW']);
            expect(statuses[0].statusNote).toMatch(/The request is for Annual #1\./);
            expect(availableAlerts()).toHaveLength(0);
        });

        it('says the download was not imported, so an admin upload falls back to the watched folder', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date(),
            });
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'Batman', number: '1' });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false,
            });
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([runRow({})]);
            expect(await Importer.importRequest('req_1')).toBe(false);
        });

        it('keeps it too when the download carries no issue id, or another provider\'s (nothing says it is another issue)', async () => {
            for (const ci of [
                { series: 'Batman', number: '1' },
                // A file tagged with the series' volume only names its provider, not an issue.
                { series: 'Batman', number: '1', metadataSource: 'COMICVINE' },
                { series: 'Batman', number: '1', metadataIssueId: '700777', metadataSource: 'METRON' },
            ]) {
                const { filled, created, statuses } = await download([runRow({})], ci);
                expect(filled).toEqual([]);
                expect(created).toEqual([]);
                expect(statuses.map((d: any) => d.status)).toEqual(['COMPLETED']);
            }
        });

        it('fills a placeholder as before, whatever id the download carries (no file to lose)', async () => {
            const { filled, created } = await download([runRow({ filePath: null, status: 'WANTED' })],
                { series: 'Batman', number: '1', metadataIssueId: '700777', metadataSource: 'COMICVINE' });
            expect(filled.map((u: any) => u.where)).toEqual([{ id: 'run_1' }]);
            expect(created).toEqual([]);
        });

        it('keeps a file the row has even when the row only has a placeholder id (#295)', async () => {
            const { filled, created, statuses } = await download([runRow({ metadataId: 'unmatched_abc' })],
                { series: 'Batman', number: '1', metadataIssueId: '700777', metadataSource: 'COMICVINE' });
            expect(filled).toEqual([]);
            expect(created).toEqual([]);
            expect(statuses.map((d: any) => d.status)).toEqual(['COMPLETED']);
        });

        it("an annual download is kept out of an annual row that has its file, the same way", async () => {
            const { filled, created, statuses } = await download(
                [runRow({ id: 'ann_1', isAnnual: true, filePath: '/library/comics/DC Comics/Batman (2016)/Batman Annual #001 (2016).cbz' })],
                { series: 'Batman', number: '1', format: 'Annual' });
            expect(filled).toEqual([]);
            expect(created).toEqual([]);
            // A request that names no issue is done by what its download is, as an import would close it.
            expect(statuses.map((d: any) => d.status)).toEqual(['COMPLETED']);
            expect(statuses[0].statusNote).toMatch(/^Annual #1 was already in the library/);
        });

        it("a run download beside an annual row with a file still fills the run's own empty row", async () => {
            const { filled, statuses } = await download([
                runRow({ id: 'ann_1', isAnnual: true, filePath: '/library/comics/DC Comics/Batman (2016)/Batman Annual #001 (2016).cbz' }),
                runRow({ filePath: null, status: 'WANTED' }),
            ], { series: 'Batman', number: '1' });
            expect(filled.map((u: any) => u.where)).toEqual([{ id: 'run_1' }]);
            expect(statuses.map((d: any) => d.status)).toEqual(['COMPLETED']);
        });

        it("an annual download still fills its annual lane's row", async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman Annual 01.cbz', volumeId: 'cv_123', createdAt: new Date(),
            });
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'Batman', number: '1', format: 'Annual' });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false,
            });
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([
                runRow({ id: 'ann_lane_1', isAnnual: true, attachedVolumeId: 'av_2016', metadataId: '600001', filePath: null, status: 'WANTED' }),
            ]);
            (prisma.issue.update as any).mockClear();
            await Importer.importRequest('req_1');
            const filled = (prisma.issue.update as any).mock.calls.map((c: any[]) => c[0]).filter((u: any) => u.data?.filePath);
            expect(filled.map((u: any) => u.where)).toEqual([{ id: 'ann_lane_1' }]);
        });

        it("a run download never fills a collected edition's book", async () => {
            const { filled, created } = await download(
                [runRow({ id: 'tpb_1', attachedVolumeId: 'av_tpb', metadataId: 'local_av_tpb_1', metadataSource: 'LOCAL', filePath: null, status: 'WANTED' })],
                { series: 'Batman', number: '1' });
            expect(filled.some((u: any) => u.where?.id === 'tpb_1')).toBe(false);
            expect(created).toHaveLength(1);
        });
    });

    // #286: a download first moves its series' folder to the folder pattern's name. When the move
    // worked but recording it failed, the fallback went back to the OLD path - which no longer
    // existed - and the import re-created it beside the moved folder: a second folder. Where the
    // folder really is decides now.
    describe('the series folder move (#286)', () => {
        const OLD = '/library/comics/Unknown/Batman (2099)';
        const IDEAL = path.join('/library/comics', 'DC Comics', 'Batman (2016)');
        const request = () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date(),
            });
            mocks.findManySettings.mockResolvedValue([
                { key: 'download_path', value: '/downloads' },
                { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
                { key: 'file_naming_pattern', value: '{Series} #{Issue}' },
            ]);
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false, folderPath: OLD,
            });
        };
        const oldIssue = {
            id: 'iss_5', seriesId: 'series_1', number: '5', isAnnual: false, attachedVolumeId: null, metadataId: '900005',
            metadataSource: 'COMICVINE', matchState: 'MATCHED', filePath: `${OLD}/Batman #005.cbz`, status: 'DOWNLOADED',
        };
        afterEach(async () => {
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([]);
            mocks.updateSeries.mockReset();
        });

        it('imports into the moved folder when recording the move fails, and points the files there', async () => {
            request();
            let moved = false;
            vi.mocked(fs.move).mockImplementationOnce((async () => { moved = true; }) as any);
            vi.mocked(fs.existsSync).mockImplementation((p: any) => (String(p) === OLD ? !moved : true));
            mocks.updateSeries.mockRejectedValueOnce(new Error('database is locked'));
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([oldIssue]);
            (prisma.issue.update as any).mockClear();
            vi.mocked(fs.copy).mockClear();
            vi.mocked(fs.ensureDir).mockClear();

            await Importer.importRequest('req_1');

            expect(String(vi.mocked(fs.copy).mock.calls.at(-1)?.[1])).toContain(IDEAL);
            expect(vi.mocked(fs.ensureDir).mock.calls.some((c: any[]) => String(c[0]) === OLD)).toBe(false);
            expect((prisma.issue.update as any).mock.calls.map((c: any[]) => c[0])).toContainEqual(
                { where: { id: 'iss_5' }, data: { filePath: `${IDEAL}/Batman #005.cbz` } });
            expect(mocks.updateSeries.mock.calls.some((c: any[]) => c[0].data?.folderPath === IDEAL)).toBe(true);
        });

        it('imports into the folder as it is when the move itself fails', async () => {
            request();
            vi.mocked(fs.move).mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
            vi.mocked(fs.existsSync).mockImplementation(() => true);
            vi.mocked(fs.copy).mockClear();

            await Importer.importRequest('req_1');

            expect(String(vi.mocked(fs.copy).mock.calls.at(-1)?.[1])).toContain(path.join(OLD));
        });

        // beta.069: a comic loose in a publisher's folder has that folder as its own; the move took the
        // publisher's other series along. The download is filed in the pattern's folder instead.
        it("never moves a folder with other series in it: the download goes to the pattern's folder", async () => {
            request();
            mocks.findManySeries.mockResolvedValueOnce([
                { id: 'series_1', name: 'Batman', folderPath: OLD },
                { id: 'series_2', name: 'Superman', folderPath: `${OLD}/Superman (2018)` },
            ]);
            vi.mocked(fs.existsSync).mockImplementation(() => true);
            vi.mocked(fs.move).mockClear();
            vi.mocked(fs.copy).mockClear();

            await Importer.importRequest('req_1');

            expect(vi.mocked(fs.move).mock.calls.some((c: any[]) => String(c[0]) === OLD)).toBe(false);
            expect(String(vi.mocked(fs.copy).mock.calls.at(-1)?.[1])).toContain(IDEAL);
        });
    });

    // The naming cleanup (#244): a download is named by the same rules as every other path - padded
    // by the issue_number_padding setting (it used to pad a single digit only), and "$&" in a series
    // name stays "$&" (string replacement turned it back into the token it replaced).
    describe('naming (#244)', () => {
        const download = (series: Record<string, unknown> = {}) => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false, ...series
            });
        };
        const copiedTo = () => String(vi.mocked(fs.copy).mock.calls.at(-1)?.[1]).replace(/\\/g, '/');

        it.each([
            { padding: 'none', name: 'Batman #1.cbz' },
            { padding: '2', name: 'Batman #01.cbz' },
            { padding: '3', name: 'Batman #001.cbz' },
        ])('pads by the setting ($padding)', async ({ padding, name }) => {
            mocks.findManySettings.mockResolvedValue([
                { key: 'download_path', value: '/downloads' },
                { key: 'issue_number_padding', value: padding },
            ]);
            download();
            expect(await Importer.importRequest('req_1')).toBe(true);
            expect(copiedTo()).toMatch(new RegExp(`/DC Comics/Batman \\(2016\\)/(\\d+_)?${name.replace(/[.#]/g, '\\$&')}$`));
        });

        it('keeps "$&" in a series name literal, in the folder and the file', async () => {
            download({ name: 'Cash $& Carry' });
            expect(await Importer.importRequest('req_1')).toBe(true);
            expect(copiedTo()).toMatch(/\/DC Comics\/Cash \$& Carry \(2016\)\/(\d+_)?Cash \$& Carry #001\.cbz$/);
        });
    });

    // #291 (Bellatrix.T03.2025.cbz): a file whose name carries no number the parser reads was
    // filed as #1, so the next issue that came down the same way collided with it. The download
    // files under one number - its ComicInfo <Number>, else its name's, else the request's - and
    // a download that turns out to be another issue than the one asked for is filed as what it
    // is, while that request waits for a person instead of reading as done.
    describe('#291: the number a download is filed under', () => {
        const LINK = 'https://getcomics.org/dls/bellatrix';
        const download = async (req: Record<string, unknown>, comicInfo: Record<string, unknown> = {}, opts?: { sourcePathOverride?: string }, seriesRow: Record<string, unknown> = {}) => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', volumeId: 'cv_123', createdAt: new Date(), ...req,
            });
            mocks.parseComicInfo.mockResolvedValueOnce(comicInfo);
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Bellatrix', publisher: 'Delcourt', year: 2025, libraryId: 'lib_1', isManga: false, ...seriesRow,
            });
            mocks.createIssue.mockClear();
            mocks.updateRequest.mockClear();
            mocks.updateManyRequest.mockClear();
            notifierSendAlert.mockClear();
            loggerLog.mockClear();
            const result = await Importer.importRequest('req_1', opts);
            // Every request status this import set, by request id (one update or many).
            const closed: Record<string, { status: string; statusNote?: string }> = {};
            for (const [arg] of mocks.updateRequest.mock.calls as any[]) {
                if (arg.data?.status) closed[arg.where.id] = arg.data;
            }
            for (const [arg] of mocks.updateManyRequest.mock.calls as any[]) {
                if (arg.data?.status) for (const id of arg.where?.id?.in ?? ['<by link>']) closed[id] = arg.data;
            }
            return {
                result,
                fileName: path.basename(String(vi.mocked(fs.copy).mock.calls.at(-1)?.[1]).replace(/\\/g, '/')).replace(/^\d+_/, ''),
                numbers: mocks.createIssue.mock.calls.map((c: any[]) => c[0].data.number),
                closed,
                alerts: notifierSendAlert.mock.calls.map((c: any[]) => c[0]),
                logged: (level: string, re: RegExp) => loggerLog.mock.calls.some((c: any[]) => c[1] === level && re.test(String(c[0]))),
            };
        };
        const onLink = async (requests: Record<string, unknown>[]) => {
            const { prisma } = await import('@/lib/db');
            (prisma.request.findMany as any).mockImplementation(async (q: any) =>
                q?.where?.downloadLink === LINK ? requests.map(r => ({ status: 'DOWNLOADING', downloadLink: LINK, ...r })) : []);
        };
        afterEach(async () => {
            const { prisma } = await import('@/lib/db');
            (prisma.request.findMany as any).mockReset().mockResolvedValue([]);
            (prisma.issue.findMany as any).mockResolvedValue([]);
        });

        it("takes {IssueYear} from the row of the number it files under", async () => {
            mocks.findManySettings.mockResolvedValue([
                { key: 'download_path', value: '/downloads' },
                { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
                { key: 'file_naming_pattern', value: '{Series} #{Issue} ({IssueYear})' },
            ]);
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([['1', '2025-01-15'], ['3', '2026-03-01']].map(([number, releaseDate]) => ({
                id: `iss_${number}`, seriesId: 'series_1', number, releaseDate, isAnnual: false, filePath: null, status: 'WANTED',
                name: null, description: null, writers: null, artists: null, characters: null, attachedVolumeId: null,
            })));
            const out = await download({ activeDownloadName: 'Bellatrix.T03.2025.cbz', issueNumber: '3' });
            expect(out.fileName).toBe('Bellatrix #003 (2026).cbz');
        });

        it("runs the #271 annual guard on the number it files under", async () => {
            // <Format>Annual with run issue #3's id but no <Number>: that's run #3, not an annual.
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([{
                id: 'iss_3', seriesId: 'series_1', number: '3', releaseDate: null, isAnnual: false, filePath: null, status: 'WANTED',
                name: null, description: null, writers: null, artists: null, characters: null, attachedVolumeId: null,
                metadataId: '9003', metadataSource: 'COMICVINE', matchState: 'MATCHED',
            }]);
            const out = await download({ activeDownloadName: 'Bellatrix.T03.2025.cbz', issueNumber: '3' },
                { format: 'Annual', metadataIssueId: '9003', metadataSource: 'COMICVINE' });
            expect(out.fileName).toBe('Bellatrix #003.cbz');
        });

        it("files a file with no number in its name under the request's number", async () => {
            const out = await download({ activeDownloadName: 'Bellatrix.T03.2025.cbz', issueNumber: '3' });
            expect(out.result).toBe(true);
            expect(out.numbers).toEqual(['3']);
            expect(out.fileName).toBe('Bellatrix #003.cbz');
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
            expect(out.alerts).toContain('comic_available');
            expect(out.logged('info', /no issue number.*#3/)).toBe(true);
        });

        it("names the file by its ComicInfo <Number>, as its row is numbered", async () => {
            const out = await download({ activeDownloadName: 'Bellatrix.T03.2025.cbz' }, { number: '3' });
            expect(out.numbers).toEqual(['3']);
            expect(out.fileName).toBe('Bellatrix #003.cbz');
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
        });

        // beta.055: the download's name is read with its series' name, as a library scan reads it.
        describe("a series whose name has digits (beta.055)", () => {
            const hornet = { name: "Batman '66 Meets the Green Hornet", publisher: 'DC Comics', year: 2014 };

            it.each([
                "Batman '66 Meets the Green Hornet (2014).cbz",
                "Batman '66 Meets the Green Hornet.cbz",
            ])("files %s - no number of its own - under the request's number, not the title's 66", async (file) => {
                const out = await download({ activeDownloadName: file, issueNumber: '3' }, {}, undefined, hornet);
                expect(out.numbers).toEqual(['3']);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
                expect(out.logged('info', /no issue number.*#3/)).toBe(true);
            });

            it('still files a numbered download by its own number', async () => {
                const out = await download({ activeDownloadName: "Batman '66 Meets the Green Hornet 005 (2014).cbz", issueNumber: '3' }, {}, undefined, hornet);
                expect(out.numbers).toEqual(['5']);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'NEEDS_REVIEW' }) });
            });

            it("doesn't take a download named for its series as another series for the title's digits", async () => {
                // The wrong-series guard: the download's label lacks the series' words, so the file's own
                // number is checked against the volume - "66" isn't one of its issues, its #1 is.
                const { prisma } = await import('@/lib/db');
                (prisma.issue.findMany as any).mockResolvedValue([{
                    id: 'iss_1', seriesId: 'series_1', number: '1', releaseDate: null, isAnnual: false, filePath: null, status: 'WANTED',
                    name: null, description: null, writers: null, artists: null, characters: null, attachedVolumeId: null,
                }]);
                const out = await download({ activeDownloadName: 'GH pack', issueNumber: '1' }, {},
                    { sourcePathOverride: "/downloads/Batman '66 Meets the Green Hornet (2014).cbz" }, hornet);
                expect(out.result).toBe(true);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
            });

            it("reads a manga series' download with its name too", async () => {
                const out = await download({ activeDownloadName: 'Kaiju No. 8 (2020).cbz', issueNumber: '2' }, {}, undefined, { name: 'Kaiju No. 8', publisher: 'VIZ Media', year: 2020, isManga: true });
                expect(out.numbers).toEqual(['2']);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
            });
        });

        it('still reads a file with no number anywhere as #1', async () => {
            const out = await download({ activeDownloadName: 'Bellatrix.T03.2025.cbz' });
            expect(out.numbers).toEqual(['1']);
            expect(out.fileName).toBe('Bellatrix #001.cbz');
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
        });

        it.each([
            { how: 'its name', file: 'Bellatrix 005.cbz', comicInfo: {} },
            { how: 'its ComicInfo', file: 'Bellatrix.T03.2025.cbz', comicInfo: { number: '5' } },
        ])('files a download that is another issue by $how as that issue, and the request waits for a person', async ({ file, comicInfo }) => {
            const out = await download({ activeDownloadName: file, issueNumber: '3' }, comicInfo);
            expect(out.result).toBe(true);
            expect(out.numbers).toEqual(['5']);
            expect(out.fileName).toBe('Bellatrix #005.cbz');
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'NEEDS_REVIEW' }) });
            expect(out.closed.req_1.statusNote).toMatch(/#5/);
            expect(out.closed.req_1.statusNote).toMatch(/#3/);
            expect(out.alerts).toContain('import_needs_review');
            expect(out.alerts).not.toContain('comic_available');
            expect(out.logged('warn', /#5.*#3/)).toBe(true);
        });

        // beta.070: "Link to request" and an upload import for a request that isn't Downloading.
        describe("the request an import is for, not Downloading", () => {
            const picked = { sourcePathOverride: '/downloads/Bellatrix 003.cbz' };
            const at = (status: string) => mocks.findUniqueRequest.mockImplementation(async () => ({ status }));
            afterEach(() => { mocks.findUniqueRequest.mockReset(); });

            it.each(['NOT_FOUND', 'STALLED', 'MANUAL_DDL', 'NEEDS_REVIEW', 'UNRELEASED'])('closes it from %s, with the ones downloading on its link', async (status) => {
                at(status);
                await onLink([{ id: 'req_2', issueNumber: '3', activeDownloadName: 'Bellatrix #3' }]);
                const out = await download({ status, activeDownloadName: 'Bellatrix #3', issueNumber: '3', downloadLink: LINK }, {}, picked);
                expect(out.result).toBe(true);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }), req_2: expect.objectContaining({ status: 'COMPLETED' }) });
            });

            it('leaves it closed when it was closed while the file was imported', async () => {
                at('CANCELLED');
                const out = await download({ status: 'NOT_FOUND', activeDownloadName: 'Bellatrix #3', issueNumber: '3', downloadLink: LINK }, {}, picked);
                expect(out.result).toBe(true);
                expect(out.closed).toEqual({});
            });

            it('settles one that is Downloading on the link once, not twice', async () => {
                await onLink([{ id: 'req_1', issueNumber: '3', activeDownloadName: 'Bellatrix #3' }]);
                const out = await download({ activeDownloadName: 'Bellatrix 005.cbz', issueNumber: '3', downloadLink: LINK });
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'NEEDS_REVIEW' }) });
                expect(out.alerts.filter(a => a === 'import_needs_review')).toHaveLength(1);
            });

            it('still leaves it for a person when the file is another issue', async () => {
                at('NOT_FOUND');
                const out = await download({ status: 'NOT_FOUND', activeDownloadName: 'Bellatrix #3', issueNumber: '3', downloadLink: LINK }, {}, { sourcePathOverride: '/downloads/Bellatrix 005.cbz' });
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'NEEDS_REVIEW' }) });
            });
        });

        // beta.070: the wrong series' file. The import starts the retry count over, so the retry job took a
        // request parked here for one with three tries left, and downloaded the same file every few minutes.
        describe("a download of another series", () => {
            const wrong = async (req: Record<string, unknown> = {}, opts?: { sourcePathOverride?: string }) => {
                const { prisma } = await import('@/lib/db');
                (prisma.issue.findMany as any).mockResolvedValue([{ id: 'iss_3', seriesId: 'series_1', number: '3', isAnnual: false, filePath: null, attachedVolumeId: null }]);
                return download({ activeDownloadName: 'Saga 061 (2022).cbz', issueNumber: '3', downloadLink: LINK, failedLinks: '["older"]', ...req }, {}, opts);
            };

            // It stops before it reads the ComicInfo it was given: that answer isn't the next test's.
            afterEach(() => { mocks.parseComicInfo.mockReset().mockResolvedValue({}); });

            it('is out of tries at once, with one alert, and a later search skips the release', async () => {
                const out = await wrong();
                expect(out.result).toBe(false);
                expect(out.closed.req_1).toMatchObject({ status: 'STALLED', retryCount: 3, statusNote: expect.stringMatching(/doesn't match Bellatrix/) });
                expect(JSON.parse((out.closed.req_1 as any).failedLinks)).toEqual(['older', LINK, 'Saga 061 (2022).cbz', 'Saga 061 (2022)']);
                expect(out.alerts).toEqual(['download_failed']);
            });

            it("doesn't block the request's own link for a file a person picked", async () => {
                const out = await wrong({ activeDownloadName: 'Request 3' }, { sourcePathOverride: '/downloads/Saga 061 (2022).cbz' });
                expect(out.closed.req_1).toMatchObject({ status: 'STALLED', retryCount: 3 });
                expect(out.closed.req_1).not.toHaveProperty('failedLinks');
            });
        });

        it('closes each request on a shared link by its own number', async () => {
            await onLink([
                { id: 'req_1', issueNumber: '5', activeDownloadName: 'Bellatrix 005.cbz' },
                { id: 'req_2', issueNumber: '3', activeDownloadName: 'Bellatrix #3' },
                { id: 'req_3', issueNumber: null, activeDownloadName: 'Bellatrix' },
            ]);
            const out = await download({ activeDownloadName: 'Bellatrix 005.cbz', issueNumber: '5', downloadLink: LINK });
            expect(out.numbers).toEqual(['5']);
            expect(out.closed).toEqual({
                req_1: expect.objectContaining({ status: 'COMPLETED' }),
                req_2: expect.objectContaining({ status: 'NEEDS_REVIEW' }),
                req_3: expect.objectContaining({ status: 'COMPLETED' }),
            });
            expect(out.closed.req_2.statusNote).toMatch(/#5/);
            expect(out.alerts).toEqual(expect.arrayContaining(['import_needs_review', 'comic_available']));
        });

        it("holds the link's request for a person when the file is another issue", async () => {
            await onLink([{ id: 'req_1', issueNumber: '3', activeDownloadName: 'Bellatrix 005.cbz' }]);
            const out = await download({ activeDownloadName: 'Bellatrix 005.cbz', issueNumber: '3', downloadLink: LINK });
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'NEEDS_REVIEW' }) });
            expect(out.alerts).not.toContain('comic_available');
        });

        // 15D: a request that says which lane it is for - the run, an annual, a trade's or a
        // Special's book - is done only by a download filed in that lane. Before, "Annual #3" closed
        // on the run's #3 and the run's #3 on an annual, while the issue asked for stayed missing.
        describe('the lane a request is for (15D)', () => {
            const row = (number: string, over: Record<string, unknown> = {}) => ({
                id: `iss_${number}_${over.attachedVolumeId ?? 'run'}`, seriesId: 'series_1', number, releaseDate: null, isAnnual: false,
                filePath: null, status: 'WANTED', name: null, description: null, writers: null, artists: null, characters: null,
                attachedVolumeId: null, ...over,
            });
            const volumesNamed = async (names: Record<string, string>) => {
                const { prisma } = await import('@/lib/db');
                (prisma.attachedVolume.findMany as any).mockImplementation(async (q: any) =>
                    q?.where?.kind ? [] : Object.entries(names).filter(([id]) => !q?.where?.id?.in || q.where.id.in.includes(id)).map(([id, name]) => ({ id, name })));
            };
            const annualFile = { number: '3', format: 'Annual' };
            afterEach(async () => {
                const { prisma } = await import('@/lib/db');
                (prisma.attachedVolume.findMany as any).mockReset().mockResolvedValue([]);
            });

            it("holds an annual's request for a person when the download is the run's issue of its number", async () => {
                const out = await download({ activeDownloadName: 'Bellatrix 003.cbz', issueNumber: '3', isAnnual: true, attachedVolumeId: null });
                expect(out.numbers).toEqual(['3']);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'NEEDS_REVIEW' }) });
                expect(out.closed.req_1.statusNote).toMatch(
                    /^The download was #3, not the Annual #3 this request asked for, so it was filed as #3 \((\d+_)?Bellatrix #003\.cbz\) and Annual #3 is still missing\.$/);
                expect(out.alerts).toEqual(['import_needs_review']);
                expect(out.logged('warn', /Bellatrix #003\.cbz: the download was #3, but request req_1 asked for Annual #3 - holding it for review/)).toBe(true);
            });

            it("holds the run's request when the download is an annual", async () => {
                const out = await download({ activeDownloadName: 'Bellatrix 003.cbz', issueNumber: '3', isAnnual: false, attachedVolumeId: null }, annualFile);
                expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW', statusNote: expect.stringMatching(/^The download was Annual #3, not the #3 this request asked for/) });
                expect(out.alerts).not.toContain('comic_available');
            });

            it("closes an annual's request on an annual of its number", async () => {
                const out = await download({ activeDownloadName: 'Bellatrix Annual 003.cbz', issueNumber: '3', isAnnual: true, attachedVolumeId: null }, annualFile);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
                expect(out.alerts).toContain('comic_available');
            });

            it("closes a request for an annual volume's issue only when the download fills that volume's row", async () => {
                const { prisma } = await import('@/lib/db');
                await volumesNamed({ av_96: "Bellatrix '96", av_08: 'Bellatrix 2008' });
                (prisma.issue.findMany as any).mockResolvedValue([row('3', { isAnnual: true, attachedVolumeId: 'av_96' })]);
                const hit = await download({ activeDownloadName: "Bellatrix '96 Annual 003.cbz", issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' }, annualFile);
                expect(hit.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });

                (prisma.issue.findMany as any).mockResolvedValue([row('3', { isAnnual: true, attachedVolumeId: 'av_08' })]);
                const miss = await download({ activeDownloadName: "Bellatrix '96 Annual 003.cbz", issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' }, annualFile);
                expect(miss.closed.req_1).toMatchObject({
                    status: 'NEEDS_REVIEW',
                    statusNote: expect.stringMatching(/^The download was Bellatrix 2008 Annual #3, not the Bellatrix '96 Annual #3 this request asked for, so it was filed as Bellatrix 2008 Annual #3 \(.+\) and Bellatrix '96 Annual #3 is still missing\.$/),
                });
            });

            it("names a volume with no name by its lane alone", async () => {
                const { prisma } = await import('@/lib/db');
                await volumesNamed({ av_96: "Bellatrix '96" });
                (prisma.issue.findMany as any).mockResolvedValue([row('3', { isAnnual: true, attachedVolumeId: 'av_08' })]);
                const out = await download({ activeDownloadName: 'Bellatrix Annual 003.cbz', issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' }, annualFile);
                expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW', statusNote: expect.stringMatching(/^The download was Annual #3, not the Bellatrix '96 Annual #3 this request/) });
            });

            it('closes a request with no lane on its number alone, as before', async () => {
                const out = await download({ activeDownloadName: 'Bellatrix 003.cbz', issueNumber: '3' }, annualFile);
                expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
            });

            it('closes each request on a shared link by its own lane', async () => {
                await onLink([
                    { id: 'req_1', issueNumber: '3', activeDownloadName: 'Bellatrix 003.cbz', isAnnual: false, attachedVolumeId: null },
                    { id: 'req_2', issueNumber: '3', activeDownloadName: 'Bellatrix Annual #3', isAnnual: true, attachedVolumeId: null },
                    { id: 'req_3', issueNumber: '3', activeDownloadName: 'Bellatrix #3' },
                ]);
                const out = await download({ activeDownloadName: 'Bellatrix 003.cbz', issueNumber: '3', downloadLink: LINK, isAnnual: false, attachedVolumeId: null });
                expect(out.closed).toEqual({
                    req_1: expect.objectContaining({ status: 'COMPLETED' }),
                    req_2: expect.objectContaining({ status: 'NEEDS_REVIEW' }),
                    req_3: expect.objectContaining({ status: 'COMPLETED' }),
                });
            });

            // 15D, filing: the request's lane picks the row a download fills when the file says
            // nothing against it - an annual volume's row over the first annual of its number, a
            // Special's or a trade's book over the run's issue. A file that says otherwise (its
            // ComicInfo names another issue, an Annual sign on a trade) is filed as what it is.
            describe('filing in the lane its request asked for', () => {
                type Volume = { id: string; kind: string; name: string; metadataSource?: string; seriesId?: string };
                const laneVolumes = async (volumes: Volume[]) => {
                    const { prisma } = await import('@/lib/db');
                    (prisma.attachedVolume.findMany as any).mockImplementation(async (q: any) =>
                        q?.where?.kind
                            ? volumes.filter(v => v.kind === q.where.kind)
                            : volumes.filter(v => (!q?.where?.id?.in || q.where.id.in.includes(v.id))
                                && (!q?.where?.seriesId || (v.seriesId ?? 'series_1') === q.where.seriesId)).map(v => ({ metadataSource: 'COMICVINE', ...v })));
                };
                const libraryRows = async (rows: Record<string, unknown>[]) => {
                    const { prisma } = await import('@/lib/db');
                    (prisma.issue.findMany as any).mockResolvedValue(rows);
                    (prisma.issue.update as any).mockClear();
                    vi.mocked(fs.copy).mockClear();
                };
                const filled = async () => {
                    const { prisma } = await import('@/lib/db');
                    return (prisma.issue.update as any).mock.calls.map((c: any[]) => c[0].where.id);
                };
                const a08 = { id: 'av_08', kind: 'ANNUAL', name: 'Bellatrix 2008' };
                const a96 = { id: 'av_96', kind: 'ANNUAL', name: "Bellatrix '96" };
                const origines = { id: 'av_sp', kind: 'SPECIAL', name: 'Bellatrix Origines' };
                const tpb = { id: 'av_tpb', kind: 'COLLECTED', name: 'Bellatrix TPB' };

                it('files an annual in the annual volume its request asked for, not the first annual of its number', async () => {
                    await laneVolumes([a08, a96]);
                    await libraryRows([row('3', { isAnnual: true, attachedVolumeId: 'av_08' }), row('3', { isAnnual: true, attachedVolumeId: 'av_96' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix Annual 003.cbz', issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' }, annualFile);
                    expect(await filled()).toEqual(['iss_3_av_96']);
                    expect(out.numbers).toEqual([]);
                    expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
                    expect(out.alerts).toContain('comic_available');
                });

                it("files a download named after its request's annual volume as that annual, not the run's issue of its number", async () => {
                    await laneVolumes([a96]);
                    await libraryRows([row('3'), row('3', { isAnnual: true, attachedVolumeId: 'av_96', releaseDate: '1996-06-01' })]);
                    const out = await download({ activeDownloadName: "Bellatrix '96 003.cbz", issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' });
                    expect(await filled()).toEqual(['iss_3_av_96']);
                    expect(out.fileName).toBe('Bellatrix Annual #003 (1996).cbz');
                    expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
                });

                it("keeps a download that says nothing of its request's annual in the run, and the request waits", async () => {
                    await laneVolumes([a96]);
                    await libraryRows([row('3'), row('3', { isAnnual: true, attachedVolumeId: 'av_96' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix 003.cbz', issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' });
                    expect(await filled()).toEqual(['iss_3_run']);
                    expect(out.fileName).toBe('Bellatrix #003.cbz');
                    expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW' });
                });

                it("files a Special's download by its request's lane, though the release's title doesn't name the Special", async () => {
                    await laneVolumes([origines]);
                    await libraryRows([row('1'), row('1', { attachedVolumeId: 'av_sp', releaseDate: '2026-02-04' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix 001 (2026) (digital).cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_sp' });
                    expect(await filled()).toEqual(['iss_1_av_sp']);
                    expect(out.fileName).toBe('Bellatrix Origines #001 (2026).cbz');
                    expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
                });

                it("files a trade's download in its own book under the collected pattern - never in the run's #1", async () => {
                    await laneVolumes([tpb]);
                    await libraryRows([row('1'), row('1', { attachedVolumeId: 'av_tpb', releaseDate: '2026-05-01' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix v01 (2026) (digital).cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' });
                    expect(await filled()).toEqual(['iss_1_av_tpb']);
                    expect(out.fileName).toBe('Bellatrix Vol. 001 (2026).cbz');
                    expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
                });

                it("holds a trade's download for a person when its book has no row in the series, filing nothing", async () => {
                    await laneVolumes([tpb]);
                    await libraryRows([row('1')]);
                    const out = await download({ activeDownloadName: 'Bellatrix v01 (2026) (digital).cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' });
                    expect(out.result).toBe(false);
                    expect(fs.copy).not.toHaveBeenCalled();
                    expect(await filled()).toEqual([]);
                    expect(out.numbers).toEqual([]);
                    expect(out.closed.req_1).toMatchObject({
                        status: 'NEEDS_REVIEW',
                        statusNote: expect.stringMatching(/^Bellatrix TPB #1 has no entry in Bellatrix to file this download under, so it wasn't filed: attach it in the Smart Matcher\. It is still at .+\.$/),
                    });
                    expect(out.logged('warn', /Bellatrix TPB #1 has no entry in Bellatrix/)).toBe(true);
                });

                it("files a download its own ComicInfo names as another issue as that issue, whatever its request's lane", async () => {
                    await laneVolumes([tpb]);
                    await libraryRows([row('1', { metadataId: '9001', metadataSource: 'COMICVINE' }), row('1', { attachedVolumeId: 'av_tpb' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix v01 (2026) (digital).cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' },
                        { metadataIssueId: '9001', metadataSource: 'COMICVINE' });
                    expect(await filled()).toEqual(['iss_1_run']);
                    expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW' });

                    // The same id from another provider names nothing here.
                    await libraryRows([row('1', { metadataId: '9001', metadataSource: 'COMICVINE' }), row('1', { attachedVolumeId: 'av_tpb' })]);
                    const other = await download({ activeDownloadName: 'Bellatrix v01 (2026) (digital).cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' },
                        { metadataIssueId: '9001', metadataSource: 'METRON' });
                    expect(await filled()).toEqual(['iss_1_av_tpb']);
                    expect(other.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
                });

                it("fills the first annual of its number when its request's annual volume has none, and the request waits", async () => {
                    await laneVolumes([a08, a96]);
                    await libraryRows([row('3', { isAnnual: true, attachedVolumeId: 'av_08' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix Annual 003.cbz', issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' }, annualFile);
                    expect(await filled()).toEqual(['iss_3_av_08']);
                    expect(out.numbers).toEqual([]);
                    expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW' });
                });

                it("files a download named after another Special as that Special, and the request waits", async () => {
                    await laneVolumes([origines, { id: 'av_sp2', kind: 'SPECIAL', name: 'Bellatrix Renaissance' }]);
                    await libraryRows([row('1'), row('1', { attachedVolumeId: 'av_sp' }), row('1', { attachedVolumeId: 'av_sp2' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix Renaissance 001.cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_sp' });
                    expect(await filled()).toEqual(['iss_1_av_sp2']);
                    expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW' });
                });

                it('files a download of another number by what it is, whatever its request\'s lane', async () => {
                    await laneVolumes([tpb]);
                    await libraryRows([row('1'), row('1', { attachedVolumeId: 'av_tpb' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix 005.cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' });
                    expect(out.result).toBe(true);
                    expect(await filled()).toEqual([]);
                    expect(out.numbers).toEqual(['5']);
                    expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW' });
                });

                it("names a local edition's book after the edition, the way Standardize does", async () => {
                    await laneVolumes([{ ...tpb, metadataSource: 'LOCAL' }]);
                    await libraryRows([row('1'), row('1', { attachedVolumeId: 'av_tpb', releaseDate: '2026-05-01' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix v01 (2026) (digital).cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' });
                    expect(await filled()).toEqual(['iss_1_av_tpb']);
                    expect(out.fileName).toBe('Bellatrix TPB Vol. 001 (2026).cbz');
                });

                it("never takes an annual for a trade's or a Special's book", async () => {
                    await laneVolumes([tpb]);
                    await libraryRows([row('1'), row('1', { attachedVolumeId: 'av_tpb' })]);
                    const out = await download({ activeDownloadName: 'Bellatrix Annual 001.cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' }, { number: '1', format: 'Annual' });
                    expect(await filled()).toEqual([]);
                    expect(out.numbers).toEqual(['1']);
                    expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW' });
                });

                it("files by what the download says when its request's volume is no longer the series'", async () => {
                    // Detached and attached to another series since the request was made.
                    await laneVolumes([{ ...tpb, seriesId: 'series_2' }]);
                    await libraryRows([row('1')]);
                    const out = await download({ activeDownloadName: 'Bellatrix v01 (2026) (digital).cbz', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_tpb' });
                    expect(out.result).toBe(true);
                    expect(await filled()).toEqual(['iss_1_run']);
                    expect(out.closed.req_1).toMatchObject({ status: 'NEEDS_REVIEW' });
                });

                it("reads an annual volume's name off the file or off its request's name, either one", async () => {
                    // An admin's upload has a name of its own; a download's is its request's.
                    await laneVolumes([a96]);
                    await libraryRows([row('3'), row('3', { isAnnual: true, attachedVolumeId: 'av_96' })]);
                    await download({ activeDownloadName: 'Bellatrix 003 (2026) (digital)', issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' }, {},
                        { sourcePathOverride: "/downloads/Bellatrix '96 003.cbz" });
                    expect(await filled()).toEqual(['iss_3_av_96']);

                    await libraryRows([row('3'), row('3', { isAnnual: true, attachedVolumeId: 'av_96' })]);
                    await download({ activeDownloadName: "Bellatrix '96 003 (1996) (digital)", issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' }, {},
                        { sourcePathOverride: '/downloads/Bellatrix 003.cbz' });
                    expect(await filled()).toEqual(['iss_3_av_96']);
                });
            });
        });
    });

    // beta.037: a manga series' download is read in manga mode - its volume, never its title's digits -
    // and one whose name gives a single chapter (and whose ComicInfo no number) waits for a person
    // instead of being filed as a volume.
    describe('beta.037: manga downloads', () => {
        const download = async (req: Record<string, unknown>, comicInfo: Record<string, unknown> = {}, opts?: { sourcePathOverride?: string }, isManga = true) => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', volumeId: 'cv_kaiju', createdAt: new Date(), ...req,
            });
            mocks.parseComicInfo.mockResolvedValueOnce(comicInfo);
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Kaiju No. 8', publisher: 'Viz', year: 2021, libraryId: 'lib_1', isManga,
            });
            mocks.createIssue.mockClear();
            mocks.updateRequest.mockClear();
            notifierSendAlert.mockClear();
            vi.mocked(fs.copy).mockClear();
            const result = await Importer.importRequest('req_1', opts);
            const closed: Record<string, { status: string; statusNote?: string }> = {};
            for (const [arg] of mocks.updateRequest.mock.calls as any[]) {
                if (arg.data?.status) closed[arg.where.id] = arg.data;
            }
            return {
                result,
                numbers: mocks.createIssue.mock.calls.map((c: any[]) => c[0].data.number),
                copied: vi.mocked(fs.copy).mock.calls.length,
                closed,
                alerts: notifierSendAlert.mock.calls.map((c: any[]) => c[0]),
            };
        };

        it("files a manga volume under its volume, not the title's digits", async () => {
            const out = await download({ activeDownloadName: 'Kaiju No. 8 v01.cbz', issueNumber: '1' });
            expect(out.result).toBe(true);
            expect(out.numbers).toEqual(['1']);
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
        });

        // beta.055 changed this: .037 left a comic's name read as before (the title's "8"); a comic series'
        // download is now read with its series' name too, so the 8 is the title's and v01 the number.
        it("reads a comic series' download with its name, not the title's digit", async () => {
            const out = await download({ activeDownloadName: 'Kaiju No. 8 v01.cbz', issueNumber: '1' }, {}, undefined, false);
            expect(out.numbers).toEqual(['1']);
        });

        it.each([
            { name: 'Kaiju No. 8 c025.cbz', chapter: '25' },
            { name: 'Kaiju No. 8 Vol. 3 Ch. 25.cbz', chapter: '25' },
        ])('holds "$name" (one chapter) for a person, not filed as Vol. 3', async ({ name, chapter }) => {
            const out = await download({ activeDownloadName: name, issueNumber: '3' });
            expect(out.result).toBe(false);
            expect(out.numbers).toEqual([]);
            expect(out.copied).toBe(0);
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'NEEDS_REVIEW' }) });
            expect(out.closed.req_1.statusNote).toContain(`single chapter (Chapter ${chapter})`);
            expect(out.closed.req_1.statusNote).toContain('Vol. 3');
            expect(out.closed.req_1.statusNote).toContain('Search again (skip this release)');
            expect(out.alerts).toEqual(['import_needs_review']);
        });

        it('files a chapter-named download whose ComicInfo names its number', async () => {
            const out = await download({ activeDownloadName: 'Kaiju No. 8 c025.cbz', issueNumber: '3' }, { number: '3' });
            expect(out.result).toBe(true);
            expect(out.numbers).toEqual(['3']);
            expect(out.closed).toEqual({ req_1: expect.objectContaining({ status: 'COMPLETED' }) });
        });

        it("files an admin's own chapter upload as they chose", async () => {
            const out = await download({ activeDownloadName: 'Kaiju No. 8 (2021)', issueNumber: '25' }, {}, { sourcePathOverride: '/downloads/Kaiju No. 8 c025.cbz' });
            expect(out.result).toBe(true);
            expect(out.numbers).toEqual(['25']);
        });

        it("doesn't hold a chapter-named comic download", async () => {
            const out = await download({ activeDownloadName: 'Kaiju No. 8 Ch. 3.cbz', issueNumber: '3' }, {}, undefined, false);
            expect(out.result).toBe(true);
            expect(out.numbers).toEqual(['3']);
        });
    });

    // beta.038: the wrong-download guard (a download without the series' name words is refused unless its
    // number is one the volume has) reads a comic's name as a comic: "ST v2 021" is #21, which Swamp
    // Thing has - read as manga it would be volume 2, not in the volume, and the right file refused.
    describe("beta.038: the wrong-download guard reads a comic's name as a comic", () => {
        afterEach(() => {
            vi.mocked(prisma.issue.findMany).mockReset();
            vi.mocked(prisma.issue.findMany).mockResolvedValue([]);
        });

        it('imports a comic download whose name lacks the series words but whose number the volume has', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', volumeId: 'cv_swamp', createdAt: new Date(),
                activeDownloadName: 'ST v2 021.cbz', issueNumber: '21',
            });
            mocks.parseComicInfo.mockResolvedValueOnce({});
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_st', name: 'Swamp Thing', publisher: 'DC Comics', year: 1982, libraryId: 'lib_1', isManga: false,
            });
            vi.mocked(prisma.issue.findMany).mockResolvedValue([{ id: 'issue_21', seriesId: 'series_st', number: '21' }] as any);
            mocks.createIssue.mockClear();
            mocks.updateRequest.mockClear();
            notifierSendAlert.mockClear();

            const result = await Importer.importRequest('req_1');

            const statuses = (mocks.updateRequest.mock.calls as any[]).map(([arg]) => arg.data?.status).filter(Boolean);
            expect(statuses).not.toContain('STALLED');
            expect(notifierSendAlert.mock.calls.map((c: any[]) => c[0])).not.toContain('download_failed');
            expect(result).toBe(true);
        });
    });

    // beta.040: the manga verdict survives a request whose series isn't in the library yet. The importer's
    // pre-fetch creates the series with the flag the request route would have given it (the provider's
    // name, publisher and year), and a manga list import's series-less request is manga.
    describe('beta.040: a request whose series is not in the library yet', () => {
        const LIBS = [
            { id: 'lib_1', path: '/library/comics', isManga: false, isDefault: true },
            { id: 'lib_m', path: '/library/manga', isManga: true, isDefault: true },
        ];
        // Where the download was filed (copied or moved), with forward slashes.
        const movedTo = () => ([...vi.mocked(fs.move).mock.calls, ...vi.mocked(fs.copy).mock.calls] as any[]).map(c => String(c[1]).replace(/\\/g, '/'));

        beforeEach(() => {
            mocks.findManyLibraries.mockResolvedValue(LIBS);
            mocks.findFirstSeries.mockReset();
            mocks.findFirstSeries.mockResolvedValue(null);
            mocks.createSeries.mockReset();
            mocks.createSeries.mockImplementation(async ({ data }: any) => ({ id: 'series_new', folderPath: '', libraryId: null, ...data }));
            mocks.detectManga.mockReset();
            mocks.detectManga.mockResolvedValue(false);
            vi.mocked(fs.move).mockClear();
            vi.mocked(fs.copy).mockClear();
        });
        afterEach(() => {
            mocks.findFirstSeries.mockReset();
            mocks.detectManga.mockReset();
            mocks.detectManga.mockResolvedValue(false);
        });

        it.each([
            { publisher: 'VIZ Media', manga: true, library: '/library/manga/' },
            { publisher: 'DC Comics', manga: false, library: '/library/comics/' },
        ])("a ComicVine request: the new series is $publisher's verdict, decided from the provider's facts", async ({ publisher, manga, library }) => {
            mocks.findManySettings.mockResolvedValue([
                { key: 'download_path', value: '/downloads' },
                { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
                { key: 'file_naming_pattern', value: '{Series} #{Issue}' },
                { key: 'cv_api_key', value: 'cv-test-key' },
            ]);
            mocks.cachedCvGet.mockResolvedValueOnce({ data: { results: { id: 4050, name: 'Kaiju', start_year: '2021', publisher: { name: publisher } } } });
            mocks.detectManga.mockResolvedValueOnce(manga);
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', volumeId: '4050', metadataSource: 'COMICVINE', createdAt: new Date(), activeDownloadName: 'Kaiju 001.cbz', issueNumber: '1',
            });

            await Importer.importRequest('req_1');

            expect(mocks.detectManga).toHaveBeenCalledTimes(1);
            expect(mocks.detectManga).toHaveBeenCalledWith({ name: 'Kaiju', publisher: { name: publisher }, year: 2021, verdictKey: { metadataSource: 'COMICVINE', volumeId: '4050' } }, expect.any(String));
            expect(mocks.createSeries).toHaveBeenCalledWith({ data: expect.objectContaining({ metadataId: '4050', metadataSource: 'COMICVINE', isManga: manga, isMangaSource: 'DETECTED' }) });
            expect(movedTo().some(d => d.startsWith(library))).toBe(true);
        });

        it("a Metron request: the new series is the provider's verdict too", async () => {
            mocks.metronSeriesDetails.mockResolvedValueOnce({ sourceId: '77', name: 'Kaiju', year: 2021, publisher: 'VIZ Media' });
            mocks.detectManga.mockResolvedValueOnce(true);
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', volumeId: '77', metadataSource: 'METRON', createdAt: new Date(), activeDownloadName: 'Kaiju 001.cbz', issueNumber: '1',
            });

            await Importer.importRequest('req_1');

            expect(mocks.detectManga).toHaveBeenCalledWith({ name: 'Kaiju', publisher: { name: 'VIZ Media' }, year: 2021, verdictKey: { metadataSource: 'METRON', volumeId: '77' } }, expect.any(String));
            expect(mocks.createSeries).toHaveBeenCalledWith({ data: expect.objectContaining({ metadataSource: 'METRON', isManga: true, isMangaSource: 'DETECTED' }) });
        });

        it.each(['ANILIST', 'MAL'])('a %s list import is manga without detecting, and lands in the manga library', async (source) => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', volumeId: '0', metadataSource: source, createdAt: new Date(), activeDownloadName: 'Chainsaw Man v01.cbz',
            });

            await Importer.importRequest('req_1');

            expect(mocks.detectManga).not.toHaveBeenCalled();
            expect(movedTo().some(d => d.startsWith('/library/manga/'))).toBe(true);
        });

        it('a series-less request from anywhere else is still detected, as before', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', volumeId: '0', metadataSource: 'COMICVINE', createdAt: new Date(), activeDownloadName: 'Mystery Book 001.cbz',
            });

            await Importer.importRequest('req_1');

            expect(mocks.detectManga).toHaveBeenCalledTimes(1);
            expect(movedTo().some(d => d.startsWith('/library/comics/'))).toBe(true);
        });
    });

    // A series row whose folderPath isn't strictly inside a library - a library root itself, or a
    // folder elsewhere (a volume request could store one) - is never "standardized" by moving that
    // folder into the library. The download lands in the pattern's folder instead.
    describe('a series folder outside the library', () => {
        it.each(['/library/comics', '/config', '/library/comics/DC Comics/../..'])('never moves %s', async (stored) => {
            vi.mocked(fs.move).mockClear();
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false, folderPath: stored
            });

            const result = await Importer.importRequest('req_1');

            expect(result).toBe(true);
            expect(vi.mocked(fs.move).mock.calls.filter(c => c[0] === stored)).toEqual([]);
            expect(fs.copy).toHaveBeenLastCalledWith(
                expect.any(String),
                // (existsSync is true for every path here, so the collision prefix applies)
                expect.stringMatching(/[\\/]library[\\/]comics[\\/]DC Comics[\\/]Batman \(2016\)[\\/](\d+_)?Batman #001\.cbz$/),
                expect.any(Object)
            );
        });
    });
    // #243 (anacronismo): a monitored download of X-Men #38 - a series that started in 2024, an
    // issue released in 2026 - was named "X-Men #38 (2024)" although the file pattern asks for
    // {IssueYear}. The importer took the year from ComicInfo's <Volume> (the series' start year)
    // and never looked at the issue's own row. {IssueYear} is now the issue's release date in the
    // library, else the file's own <Year>, else the series year - the same year Standardize uses.
    describe('{IssueYear} (#243)', () => {
        const xmenDownload = () => {
            mocks.findManySettings.mockResolvedValue([
                { key: 'download_path', value: '/downloads' },
                { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
                { key: 'file_naming_pattern', value: '{Series} #{Issue} ({IssueYear})' },
            ]);
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'X-Men #38 (2026).cbz', volumeId: 'cv_1', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_x', name: 'X-Men', publisher: 'Marvel', year: 2024, libraryId: 'lib_1', isManga: false
            });
        };
        const libraryRows = async (rows: Array<{ number: string; releaseDate: string | null; isAnnual?: boolean }>) => {
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue(rows.map((r, i) => ({
                id: `iss_${i}`, seriesId: 'series_x', isAnnual: false, filePath: null, status: 'WANTED',
                name: null, description: null, writers: null, artists: null, characters: null, ...r,
            })));
        };
        const copiedTo = () => (fs.copy as any).mock.calls.at(-1)?.[1] as string;
        afterEach(async () => {
            const { prisma } = await import('@/lib/db');
            (prisma.issue.findMany as any).mockResolvedValue([]);
        });

        it('uses the issue\'s release date in the library, not the series year from <Volume>', async () => {
            xmenDownload();
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'X-Men', number: '38', year: 2024 });
            await libraryRows([{ number: '37', releaseDate: '2025-12-10' }, { number: '38', releaseDate: '2026-01-14' }]);

            expect(await Importer.importRequest('req_1')).toBe(true);
            expect(copiedTo()).toMatch(/Marvel[\\/]X-Men \(2024\)[\\/](?:\d+_)?X-Men #038 \(2026\)\.cbz$/);
        });

        it('the library\'s release date wins over the file\'s own <Year>, so Standardize never renames it again', async () => {
            xmenDownload();
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'X-Men', number: '38', year: 2024, issueYear: 2026 });
            await libraryRows([{ number: '38', releaseDate: '2025-11-05' }]);

            await Importer.importRequest('req_1');
            expect(copiedTo()).toMatch(/(?:\d+_)?X-Men #038 \(2025\)\.cbz$/);
        });

        it('without a library row, uses the file\'s own ComicInfo <Year>', async () => {
            xmenDownload();
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'X-Men', number: '38', year: 2024, issueYear: 2026 });

            await Importer.importRequest('req_1');
            expect(copiedTo()).toMatch(/(?:\d+_)?X-Men #038 \(2026\)\.cbz$/);
        });

        it("never takes the year of a collected edition's book with the same number", async () => {
            xmenDownload();
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'X-Men', number: '38', year: 2024 });
            await libraryRows([
                { number: '38', releaseDate: '2025-03-01', attachedVolumeId: 'av_tpb' } as any,
                { number: '38', releaseDate: '2026-01-14' },
            ]);

            await Importer.importRequest('req_1');
            expect(copiedTo()).toMatch(/(?:\d+_)?X-Men #038 \(2026\)\.cbz$/);
        });

        it('with neither, falls back to the series year', async () => {
            xmenDownload();
            mocks.parseComicInfo.mockResolvedValueOnce(null);

            await Importer.importRequest('req_1');
            expect(copiedTo()).toMatch(/(?:\d+_)?X-Men #038 \(2024\)\.cbz$/);
        });

        it('an annual takes its year from the annual\'s row, never the main run\'s same number', async () => {
            xmenDownload();
            mocks.findUniqueRequest.mockReset();
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'X-Men Annual #1 (2025).cbz', volumeId: 'cv_1', createdAt: new Date()
            });
            mocks.parseComicInfo.mockResolvedValueOnce({ series: 'X-Men', number: '1', year: 2024, format: 'Annual' });
            await libraryRows([
                { number: '1', releaseDate: '2024-07-10', isAnnual: false },
                { number: '1', releaseDate: '2025-08-20', isAnnual: true },
            ]);

            await Importer.importRequest('req_1');
            expect(copiedTo()).toMatch(/(?:\d+_)?X-Men Annual #001 \(2025\)\.cbz$/);
        });
    });

    it.each([null, '', '   '])('adopts ComicInfo Imprint over stored %j and saves it for later naming', async (imprint) => {
        mocks.findManySettings.mockResolvedValue([
            { key: 'download_path', value: '/downloads' },
            { key: 'folder_naming_pattern', value: '{Imprint}/{Publisher}/{Series} ({Year})' },
            { key: 'file_naming_pattern', value: '{Imprint} {Series} #{Issue}' },
        ]);
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
        });
        mocks.findFirstSeries.mockResolvedValueOnce({
            id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016,
            libraryId: 'lib_1', isManga: false, hasCustomMetadata: false, imprint,
        });
        mocks.parseComicInfo.mockResolvedValueOnce({ imprint: 'Absolute' });

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        expect(fs.copy).toHaveBeenCalledWith(
            expect.any(String),
            expect.stringMatching(/Absolute[\\/]DC Comics[\\/]Batman \(2016\)[\\/](?:\d+_)?Absolute Batman #001\.cbz$/),
            expect.any(Object),
        );
        expect(mocks.updateSeries).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'series_1' },
            data: expect.objectContaining({ imprint: 'Absolute' }),
        }));
    });

    it('routes a nested batch archive to WATCHED via the engine without touching AdmZip', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Big Pack.cbz'
        });

        // Engine answers both calls: detection (list) then extraction (files written by the engine).
        mocks.fetch
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 2, entries: ['a.cbz', 'b.cbr'] }) })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 2, files: ['/watched/a.cbz', '/watched/b.cbz'] }) });

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        // Detection + extraction both went to the engine; the local AdmZip path never ran.
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
        const extractBody = JSON.parse(mocks.fetch.mock.calls[1][1].body);
        expect(extractBody.path).toContain('Big Pack.cbz');
        expect(extractBody.dest_dir).toBeTruthy();
        expect(mocks.zipGetEntries).not.toHaveBeenCalled();
        // Batch ROUTED, not closed (#240 PR B): the request waits at IMPORTING, the files are handed
        // over to the sweep under their watched-folder names, and the sync is queued under the batch.
        expect(mocks.updateManyRequest).toHaveBeenCalledWith({
            where: { id: { in: ['req_1'] } },
            data: expect.objectContaining({ status: 'IMPORTING' })
        });
        expect(mocks.recordHandoff).toHaveBeenCalledWith(expect.objectContaining({
            batchId: 'batch_test',
            requestIds: ['req_1'],
            relativePaths: ['a.cbz', 'b.cbz']
        }));
        expect(omnibusQueue.add).toHaveBeenCalledWith('WATCHED_FOLDER_SYNC', expect.any(Object), { jobId: 'batch_test' });
        // Nothing is announced at routing time any more — the bell no longer lies about the import.
        expect(notifierSendAlert).not.toHaveBeenCalled();
    });

    it('falls back to local AdmZip batch extraction when the engine is down', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Big Pack.cbz'
        });

        // Engine unreachable (default fetch rejection) → the ZIP's index finds the nested comics
        // (#240: without loading the pack into memory), then the local AdmZip extraction runs. Two of
        // them: a ZIP holding just one comic is a wrapper, unpacked and imported as one issue (below).
        mocks.readZipEntryNames.mockResolvedValueOnce(['nested/a.cbz', 'nested/b.cbz', 'readme.txt']);
        mocks.zipGetEntries.mockReturnValue([
            { entryName: 'nested/a.cbz', isDirectory: false, getData: () => Buffer.from('a') },
            { entryName: 'nested/b.cbz', isDirectory: false, getData: () => Buffer.from('b') },
            { entryName: 'readme.txt', isDirectory: false, getData: () => Buffer.from('junk') },
        ]);

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        // Only the nested comics were written to the watched folder.
        expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledTimes(2);
        expect(mocks.updateManyRequest).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'IMPORTING' })
        }));
        // The destination keeps a collision prefix when the watched folder already holds that name,
        // and the handoff key follows the file it actually wrote. #240 review: it is written per file,
        // BEFORE the extraction writes it.
        expect(mocks.recordPendingHandoff).toHaveBeenCalledTimes(2);
        expect(mocks.recordPendingHandoff).toHaveBeenCalledWith(expect.objectContaining({
            batchId: 'batch_test',
            requestIds: ['req_1'],
            relativePath: expect.stringMatching(/a\.cbz$/)
        }));
        // …and it is written before the extraction writes the file it names.
        expect(mocks.recordPendingHandoff.mock.invocationCallOrder[0])
            .toBeLessThan(vi.mocked(fs.writeFileSync).mock.invocationCallOrder[0]);
        expect(notifierSendAlert).not.toHaveBeenCalled();
    });

    // ==== #240 follow-up (conduit4731): one comic in a wrapper is one download, not a pack. ====
    // GetComics served "Action Comics #38" as "Action Comics #38 (2015).zip" holding one .cbz. As a
    // "batch" it went to the watched folder, where the sweep matches by the file's own name and year -
    // 2015 against "Action Comics (2011)" - and it landed in /unmatched though the request knew its
    // exact series. It is unpacked into a scratch folder of our own and imported like a plain .cbz.
    describe('one comic in a wrapper (#240 follow-up)', () => {
        const WRAPPER = 'Action Comics #38 (2015).zip';
        const INNER = 'Action Comics 038 (2015).cbz';
        const scratchFile = `/downloads/.omnibus-unwrap-req_1/${INNER}`;
        const isScratch = (p: unknown) => /[\\/]\.omnibus-unwrap-req_1$/.test(String(p));
        // The scratch folder is emptied before unpacking too, so "removed at all" proves nothing: the
        // clean-up is the removal that comes after the comic has landed.
        const lastScratchRemoval = () => Math.max(-1, ...vi.mocked(fs.remove).mock.calls
            .map(([p], i) => (isScratch(p) ? vi.mocked(fs.remove).mock.invocationCallOrder[i] : -1)));

        const actionComicsRequest = (downloadLink = 'https://getcomics.org/dls/action-38') => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: WRAPPER, volumeId: 'cv_7', metadataSource: 'COMICVINE',
                downloadLink, createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Action Comics', publisher: 'DC Comics', year: 2011, libraryId: 'lib_1', isManga: false
            });
        };
        // A GetComics download: only the copy under GetComics/ exists, so it is ours (moved, then gone).
        const onlyTheGetComicsCopy = () => vi.mocked(fs.existsSync).mockImplementation((p) => {
            const s = String(p).replace(/\\/g, '/');
            return !(s.endsWith(`/downloads/${WRAPPER}`));
        });
        const engineSaysOneComic = (extracted: { count: number; files?: string[] } = { count: 1, files: [scratchFile] }) => mocks.fetch
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 1, entries: [INNER] }) })
            .mockResolvedValueOnce({ ok: true, json: async () => extracted });

        afterEach(() => {
            vi.mocked(fs.existsSync).mockReset();
            vi.mocked(fs.existsSync).mockReturnValue(true);
            // clearMocks empties the call history but not queued *Once answers: one left unused here
            // would answer a later test's engine call. The outer beforeEach puts the defaults back.
            mocks.fetch.mockReset();
            mocks.readZipEntryNames.mockReset();
            mocks.readZipEntryNames.mockResolvedValue(['01.jpg']);
        });

        it("imports the one comic straight into the request's series - never through the watched folder", async () => {
            actionComicsRequest();
            onlyTheGetComicsCopy();
            engineSaysOneComic();

            expect(await Importer.importRequest('req_1')).toBe(true);

            // Unpacked into the scratch folder, not the watched folder - emptied first, so a retry
            // never finds an earlier attempt's file there.
            const extractBody = JSON.parse(mocks.fetch.mock.calls[1][1].body);
            expect(extractBody.path).toMatch(/GetComics[\\/]Action Comics #38 \(2015\)\.zip$/);
            expect(isScratch(extractBody.dest_dir)).toBe(true);
            const emptied = vi.mocked(fs.remove).mock.calls.findIndex(([p]) => isScratch(p));
            expect(emptied).toBeGreaterThan(-1);
            expect(vi.mocked(fs.remove).mock.invocationCallOrder[emptied]).toBeLessThan(mocks.fetch.mock.invocationCallOrder[1]);
            // Imported into Action Comics (2011) as #38, by the request's own series - no year match needed.
            expect(fs.move).toHaveBeenCalledWith(
                scratchFile,
                expect.stringMatching(/DC Comics[\\/]Action Comics \(2011\)[\\/](?:\d+_)?Action Comics #038\.cbz$/),
                expect.any(Object)
            );
            expect(mocks.createIssue).toHaveBeenCalled();
            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.any(Object));
            // No batch: no handoff rows, no IMPORTING wait, no sweep queued.
            expect(mocks.recordHandoff).not.toHaveBeenCalled();
            expect(mocks.recordPendingHandoff).not.toHaveBeenCalled();
            expect(mocks.updateManyRequest).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'IMPORTING' }) }));
            expect(omnibusQueue.add).not.toHaveBeenCalledWith('WATCHED_FOLDER_SYNC', expect.anything(), expect.anything());
        });

        it('deletes our own GetComics wrapper once its comic is in the library, and the scratch folder always', async () => {
            actionComicsRequest();
            onlyTheGetComicsCopy();
            engineSaysOneComic();

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(fs.remove).toHaveBeenCalledWith(expect.stringMatching(/GetComics[\\/]Action Comics #38 \(2015\)\.zip$/));
            expect(lastScratchRemoval()).toBeGreaterThan(vi.mocked(fs.move).mock.invocationCallOrder[0]);
        });

        it("a download client's wrapper stays where it is (a torrent may be seeding it): the comic is copied", async () => {
            actionComicsRequest('abc123hash');
            engineSaysOneComic();

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(fs.copy).toHaveBeenCalledWith(scratchFile, expect.stringMatching(/Action Comics #038\.cbz$/), expect.any(Object));
            expect(vi.mocked(fs.remove).mock.calls.some(([p]) => String(p).endsWith(WRAPPER))).toBe(false);
            // The copy is ours to clean up, once it has been copied.
            expect(lastScratchRemoval()).toBeGreaterThan(vi.mocked(fs.copy).mock.invocationCallOrder[0]);
        });

        it("a RAR comic in a ZIP wrapper is taken as a RAR, not as the wrapper's ZIP", async () => {
            actionComicsRequest();
            onlyTheGetComicsCopy();
            const innerRar = '/downloads/.omnibus-unwrap-req_1/Action Comics 038 (2015).cbr';
            engineSaysOneComic({ count: 1, files: [innerRar] });

            expect(await Importer.importRequest('req_1')).toBe(true);

            // No ComicInfo read as if it were a ZIP: the RAR goes to the converter instead.
            expect(mocks.parseComicInfo).not.toHaveBeenCalledWith(innerRar);
            expect(fs.move).toHaveBeenCalledWith(innerRar, expect.stringMatching(/Action Comics #038\.cbr$/), expect.any(Object));
        });

        it('unpacks a ZIP itself when the engine is down', async () => {
            actionComicsRequest();
            onlyTheGetComicsCopy();
            mocks.readZipEntryNames.mockResolvedValueOnce([INNER, 'info.txt']);
            mocks.zipGetEntries.mockReturnValue([
                { entryName: INNER, isDirectory: false, getData: () => Buffer.from('comic') },
                { entryName: 'info.txt', isDirectory: false, getData: () => Buffer.from('junk') },
            ]);

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(vi.mocked(fs.writeFileSync)).toHaveBeenCalledWith(expect.stringMatching(/[\\/]\.omnibus-unwrap-req_1[\\/]Action Comics 038 \(2015\)\.cbz$/), expect.anything());
            expect(mocks.createIssue).toHaveBeenCalled();
            expect(mocks.recordPendingHandoff).not.toHaveBeenCalled();
        });

        it("hands the wrapper to the watched folder as before when its comic can't be unpacked", async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: WRAPPER, volumeId: 'cv_7', downloadLink: 'https://getcomics.org/dls/action-38'
            });
            onlyTheGetComicsCopy();
            // Listed as one comic, but nothing comes out into the scratch folder (and AdmZip finds none
            // either) - the watched-folder route still takes it, so nothing is worse than before.
            engineSaysOneComic({ count: 1, files: [] });
            mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ count: 1, files: [`/watched/${INNER}`] }) });

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(mocks.recordHandoff).toHaveBeenCalledWith(expect.objectContaining({ relativePaths: [INNER] }));
            expect(mocks.updateManyRequest).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'IMPORTING' }) }));
            expect(mocks.createIssue).not.toHaveBeenCalled();
            expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining("Couldn't unpack"), 'warn');
            expect(lastScratchRemoval()).toBeGreaterThan(mocks.recordHandoff.mock.invocationCallOrder[0]);
        });
    });

    // ==== #240 review: the row must exist BEFORE the file it names does. ====
    // The importer moved the whole pack into the watched folder and only then wrote the handoff rows,
    // so a sweep that started inside that window imported files whose row appeared a moment later — a
    // row nothing can ever settle. The request then reads as "the batch never reported back" and an
    // unnumbered request (a whole-pack link, with no issue to look up in the library) closes
    // NEEDS_REVIEW over files that are already imported. The row goes in first now, per file, before
    // that file's own move.

    function armFolderBatch(entries: string[]) {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Invincible Vol. 1-25'
        });
        // A DDL pack: the source is found under the GetComics folder (not at the client root), so the
        // importer MOVES the files and isFromClient stays false — the case where the file leaves the
        // download folder as it is routed. Windows builds that path with backslashes (path.join), so
        // normalise the separator first: matching on the raw string made existsSync answer false there
        // and every folder-batch test bailed out before routing.
        vi.mocked(fs.existsSync).mockImplementation(((p: string) =>
            String(p).replace(/\\/g, '/').endsWith('GetComics/Invincible Vol. 1-25')
        ) as unknown as typeof fs.existsSync);
        // That source resolves to a FOLDER holding several archives (a scene pack), not to an archive.
        vi.mocked(fs.statSync).mockImplementation(((p: string) => ({
            isDirectory: () => !/\.[a-z0-9]{2,4}$/i.test(p),
            size: 1000000
        })) as unknown as typeof fs.statSync);
        vi.mocked(fs.promises.readdir).mockResolvedValue(
            entries.map(name => ({ name, isDirectory: () => false })) as unknown as never
        );
    }

    function releaseFolderBatchMocks() {
        vi.mocked(fs.existsSync).mockReset();
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.statSync).mockReturnValue({ isDirectory: () => false, size: 1000000 } as unknown as ReturnType<typeof fs.statSync>);
        vi.mocked(fs.promises.readdir).mockResolvedValue([] as unknown as never);
    }

    it("writes each file's handoff row before the file itself lands in the watched folder", async () => {
        armFolderBatch(['Invincible 01.cbz', 'Invincible 02.cbz']);

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        // One row per file, under the name the sweep will read.
        expect(mocks.recordPendingHandoff.mock.calls.map(c => c[0].relativePath))
            .toEqual(['Invincible 01.cbz', 'Invincible 02.cbz']);
        expect(mocks.recordPendingHandoff).toHaveBeenCalledWith(expect.objectContaining({
            batchId: 'batch_test',
            requestIds: ['req_1']
        }));
        // The order that closes the race: the first row exists before the first file is moved, and each
        // row before its own file.
        const rowOrder = mocks.recordPendingHandoff.mock.invocationCallOrder;
        const moveOrder = vi.mocked(fs.move).mock.invocationCallOrder;
        expect(rowOrder[0]).toBeLessThan(moveOrder[0]);
        expect(rowOrder[1]).toBeLessThan(moveOrder[1]);
        // Both files were handed over, so nothing is withdrawn.
        expect(mocks.dropPendingHandoff).not.toHaveBeenCalled();
        expect(omnibusQueue.add).toHaveBeenCalledWith('WATCHED_FOLDER_SYNC', expect.any(Object), { jobId: 'batch_test' });

        releaseFolderBatchMocks();
    });

    it('withdraws the row of a file the move could not route, instead of leaving a stall to report', async () => {
        armFolderBatch(['Invincible 01.cbz', 'Invincible 02.cbz']);
        vi.mocked(fs.move).mockImplementationOnce(async () => {
            throw new Error('EXDEV: cross-device link not permitted');
        });

        const result = await Importer.importRequest('req_1');

        // The pack still went over (one file), so the request is handed off…
        expect(result).toBe(true);
        expect(omnibusQueue.add).toHaveBeenCalledWith('WATCHED_FOLDER_SYNC', expect.any(Object), { jobId: 'batch_test' });
        // …but the file that never landed has no row left behind it.
        expect(mocks.recordPendingHandoff).toHaveBeenCalledTimes(2);
        expect(mocks.dropPendingHandoff).toHaveBeenCalledTimes(1);
        expect(mocks.dropPendingHandoff).toHaveBeenCalledWith('batch_test', 'Invincible 01.cbz');

        releaseFolderBatchMocks();
    });

    it('re-keys a row when the signature fix renamed the file after it landed', async () => {
        armFolderBatch(['Fake.cbr', 'Real.cbz']);
        // The extension lies: the fix renames it, so the engine will read the corrected name.
        mocks.fixMagicNumber.mockImplementationOnce((p: string) => p.replace(/\.cbr$/, '.cbz'));

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        expect(mocks.rekeyPendingHandoff).toHaveBeenCalledTimes(1);
        expect(mocks.rekeyPendingHandoff).toHaveBeenCalledWith('batch_test', 'Fake.cbr', 'Fake.cbz');

        releaseFolderBatchMocks();
    });

    it('takes a request that parks on the link while the pack is being routed into the same batch', async () => {
        armFolderBatch(['Invincible 01.cbz', 'Invincible 02.cbz']);
        mocks.findUniqueRequest.mockReset();
        mocks.findUniqueRequest.mockResolvedValue({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Invincible Vol. 1-25', downloadLink: 'https://host/pack'
        });
        // The link is read before the first file moves, because the rows need the batch id and the
        // request ids. A request that parks on that link *while* the pack is being routed is not in
        // that first read — and since #240 PR B nothing else closes a parked request, so it would sit
        // at DOWNLOADING and, for a torrent, the cron's client loop could match the finished torrent
        // and route the pack a second time.
        const { prisma } = await import('@/lib/db');
        const onTheLink: { id: string }[] = [{ id: 'req_1' }];
        vi.mocked(prisma.request.findMany).mockImplementation((async () => [...onTheLink]) as never);
        vi.mocked(fs.move).mockImplementationOnce((async () => {
            onTheLink.push({ id: 'req_late' });
        }) as never);

        expect(await Importer.importRequest('req_1')).toBe(true);

        const toImporting = mocks.updateManyRequest.mock.calls
            .map(([args]) => args as { where: { id: { in: string[] } }; data: { status?: string } })
            .filter(a => a.data.status === 'IMPORTING');
        expect(toImporting.flatMap(a => a.where.id.in)).toContain('req_late');
        // They need no rows of their own: the reconciler's joined-batch path already waits on the
        // newest batch on their link, so the rows keep the list the routing started with.
        expect(mocks.recordPendingHandoff).toHaveBeenCalledWith(expect.objectContaining({
            requestIds: ['req_1']
        }));

        vi.mocked(prisma.request.findMany).mockResolvedValue([] as never);
        releaseFolderBatchMocks();
    });

    // ==== #240 finding 4: a 1.2 GB pack cut short was imported as ONE issue with 0 pages. The engine
    // listing failed, the AdmZip fallback (which loads the whole pack into memory) threw, the error
    // was swallowed, and the file went down the single-issue path. An archive that can't be read is
    // now refused: never imported, the release is blocked, and the request searches again. ====
    describe('unreadable archives (#240)', () => {
        const unreadable = () => mocks.readZipEntryNames.mockRejectedValueOnce(new Error('EOCD signature not found'));

        it('refuses a ZIP whose index can\'t be read: no issue, no move, and the release is blocked for a re-search', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Big Pack (2024).cbz', downloadLink: 'abc123hash', retryCount: 0, volumeId: 'cv_1'
            });
            unreadable();

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(mocks.createIssue).not.toHaveBeenCalled();
            expect(fs.copy).not.toHaveBeenCalled();
            expect(fs.move).not.toHaveBeenCalled();
            expect(mocks.requeue).toHaveBeenCalledWith(expect.objectContaining({ id: 'req_1' }), { title: 'Big Pack (2024).cbz' });
            expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining("can't be read"), 'error');
            // A download client's file is left where it is (a torrent may still be seeding it).
            expect(fs.remove).not.toHaveBeenCalled();
        });

        it('deletes our own direct-download temp file when refusing it, so a folder search never picks it up again', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Big Pack (2024).cbz', downloadLink: 'https://getcomics.org/dls/x', retryCount: 0
            });
            // Only the GetComics copy exists (the engine's DDL target), not one in the download root.
            vi.mocked(fs.existsSync).mockImplementation((p: any) => {
                const s = String(p).replace(/\\/g, '/');
                return !(s.endsWith('/Big Pack (2024).cbz') && !s.includes('/GetComics/'));
            });
            unreadable();

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(fs.remove).toHaveBeenCalledWith(expect.stringMatching(/GetComics[\\/]Big Pack \(2024\)\.cbz$/));
            expect(mocks.requeue).toHaveBeenCalled();
            expect(mocks.createIssue).not.toHaveBeenCalled();
        });

        it('an admin\'s uploaded file that can\'t be read is reported - not deleted, not re-searched', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({ id: 'req_1', status: 'PENDING', activeDownloadName: 'X-Men 038.cbz' });
            unreadable();

            expect(await Importer.importRequest('req_1', { sourcePathOverride: '/downloads/X-Men 038.cbz' })).toBe(false);

            expect(mocks.requeue).not.toHaveBeenCalled();
            expect(fs.remove).not.toHaveBeenCalled();
            expect(mocks.createIssue).not.toHaveBeenCalled();
        });

        it('a readable ZIP is checked from its index alone - the file is never loaded into memory', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
            });

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(mocks.readZipEntryNames).toHaveBeenCalled();
            expect(mocks.createIssue).toHaveBeenCalled();
            expect(mocks.zipGetEntries).not.toHaveBeenCalled();
            expect(mocks.requeue).not.toHaveBeenCalled();
        });

        // beta.062: an EPUB is counted at import from its index too - it was left at 0 pages (and OPDS
        // said so) until the next library scan.
        it('an EPUB download gets its page count at import', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.epub', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
            });
            // The page counter reads the filed file with node's own fs (fs-extra is mocked here); with
            // no file on disk its index read fails and it counts through AdmZip's listing.
            mocks.zipGetEntries.mockReturnValue(['mimetype', 'META-INF/container.xml', 'OEBPS/images/01.jpg', 'OEBPS/images/02.jpg', 'OEBPS/p1.xhtml']
                .map(entryName => ({ entryName, isDirectory: false })));
            const nodeFs = (await import('fs')).default;
            const exists = vi.spyOn(nodeFs, 'existsSync').mockReturnValue(true);
            try {
                expect(await Importer.importRequest('req_1')).toBe(true);
            } finally {
                exists.mockRestore();
            }

            const written = mocks.createIssue.mock.calls.map(c => c[0]?.data ?? {});
            expect(written.some(d => d.pageCount === 2), JSON.stringify(written)).toBe(true);
        });

        // #276: a download that is really a 7z named .cbz is one comic. Read as a zip pack, its index
        // couldn't be read, so it was refused as cut short and its release blocked.
        it('imports a 7z named .cbz as one comic instead of refusing it as an unreadable zip', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'X-Factor Forever 004.cbz', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'X-Factor Forever', publisher: 'Marvel', year: 2010, libraryId: 'lib_1', isManga: false
            });
            const sevenZ = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]);
            vi.mocked(fs.openSync).mockReturnValueOnce(3 as any);
            vi.mocked(fs.readSync).mockImplementationOnce(((_fd: number, buf: Buffer) => sevenZ.copy(buf)) as any);

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(mocks.readZipEntryNames).not.toHaveBeenCalled();
            expect(mocks.requeue).not.toHaveBeenCalled();
            expect(mocks.createIssue).toHaveBeenCalled();
        });

        // The same file delivered the way SAB/qBit deliver one: alone in a job folder. The archive
        // found in the folder gets the same signature check as a bare download.
        it('imports a 7z named .cbz that arrives alone in a download-client job folder', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'X-Factor Forever 004 Job', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'X-Factor Forever', publisher: 'Marvel', year: 2010, libraryId: 'lib_1', isManga: false
            });
            vi.mocked(fs.statSync).mockImplementation((p: any) => ({
                isDirectory: () => typeof p === 'string' && !/\.cb[zr7t]$|\.zip$|\.rar$/i.test(p),
                size: 1000000
            }) as any);
            vi.mocked(fs.promises.readdir).mockResolvedValue([
                { name: 'X-Factor Forever 004.cbz', isDirectory: () => false }
            ] as any);
            const sevenZ = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04]);
            vi.mocked(fs.openSync).mockReturnValueOnce(3 as any);
            vi.mocked(fs.readSync).mockImplementationOnce(((_fd: number, buf: Buffer) => sevenZ.copy(buf)) as any);

            try {
                expect(await Importer.importRequest('req_1')).toBe(true);

                expect(vi.mocked(fs.openSync)).toHaveBeenCalledWith(expect.stringContaining('X-Factor Forever 004.cbz'), 'r');
                expect(mocks.readZipEntryNames).not.toHaveBeenCalled();
                expect(mocks.requeue).not.toHaveBeenCalled();
                expect(mocks.createIssue).toHaveBeenCalled();
            } finally {
                // vi.clearAllMocks does not reset implementations.
                vi.mocked(fs.statSync).mockReturnValue({ isDirectory: () => false, size: 1000000 } as any);
                vi.mocked(fs.promises.readdir).mockResolvedValue([] as any);
            }
        });

        it('when the engine lists the archive, its answer is trusted and the index isn\'t read again', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({
                id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date()
            });
            mocks.findFirstSeries.mockResolvedValueOnce({
                id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
            });
            mocks.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ count: 0, entries: [] }) });

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(mocks.readZipEntryNames).not.toHaveBeenCalled();
            expect(mocks.createIssue).toHaveBeenCalled();
        });
    });

    // ==== Issue #174: RAR packs (the dominant Usenet/scene container) must be batch-split too. ====

    it('routes a nested RAR batch pack to WATCHED via the engine (issue #174)', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 89 Echoes Pack.cbr'
        });

        // Engine answers detection (list) then extraction — the same pipeline zips already use.
        mocks.fetch
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 6, entries: ['Batman 89 Echoes 001.cbz'] }) })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 6, files: ['/watched/Batman 89 Echoes 001.cbz'] }) });

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
        // AdmZip can't read RAR — it must never be consulted for a .cbr pack.
        expect(mocks.zipGetEntries).not.toHaveBeenCalled();
        expect(mocks.updateManyRequest).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'IMPORTING' })
        }));
        expect(mocks.recordHandoff).toHaveBeenCalledWith(expect.objectContaining({
            relativePaths: ['Batman 89 Echoes 001.cbz']
        }));
        expect(notifierSendAlert).not.toHaveBeenCalled();
        expect(omnibusQueue.add).toHaveBeenCalledWith('WATCHED_FOLDER_SYNC', expect.any(Object), expect.any(Object));
    });

    it('treats a RAR file as a single issue when the engine is down (no AdmZip fallback for RAR)', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Wolverine 003.cbr', createdAt: new Date()
        });

        // Engine unreachable (default fetch rejection) → RAR can't be inspected locally; the file
        // must fall through to the normal single-issue import, NOT crash into AdmZip.
        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        // The engine list WAS attempted for the .cbr…
        expect(mocks.fetch).toHaveBeenCalledTimes(1);
        // …but AdmZip never touched the RAR.
        expect(mocks.zipGetEntries).not.toHaveBeenCalled();
    });

    it('fails with an accurate "could not be split" log when RAR pack extraction fails (issue #174)', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 89 Echoes Pack.cbr'
        });

        // Detection sees a batch, but the extraction call fails (engine died mid-flight).
        mocks.fetch
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 6, entries: ['a.cbz'] }) })
            .mockRejectedValueOnce(new Error('engine crashed'));

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(false);
        // The reason must be the REAL one — not a path-mapping/permissions red herring.
        expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining('could not be split'), 'error');
        // Nothing was handed over: the request is not marked IMPORTING and no handoff row exists —
        // a request that would wait forever on an import that was never queued (#240 PR B).
        expect(mocks.updateManyRequest).not.toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ status: 'IMPORTING' })
        }));
        expect(mocks.recordHandoff).not.toHaveBeenCalled();
    });

    it('splits a pack that arrives inside a download-client job folder (SAB case, issue #174)', async () => {
        mocks.findUniqueRequest.mockResolvedValueOnce({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 89 Echoes Job'
        });

        // SABnzbd delivers a job FOLDER containing the pack archive — the folder resolves to a
        // single archive, and that archive must still get nested-pack inspection.
        vi.mocked(fs.statSync).mockImplementation((p: any) => ({
            isDirectory: () => typeof p === 'string' && !/\.cb[zr7t]$|\.zip$|\.rar$/i.test(p),
            size: 1000000
        }) as any);
        vi.mocked(fs.promises.readdir).mockResolvedValue([
            { name: 'Batman 89 Echoes Pack.cbz', isDirectory: () => false }
        ] as any);

        mocks.fetch
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 6, entries: ['a.cbz'] }) })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 6, files: ['/watched/a.cbz'] }) });

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
        // The nested inspection ran against the archive INSIDE the folder.
        const listBody = JSON.parse(mocks.fetch.mock.calls[0][1].body);
        expect(listBody.path).toContain('Batman 89 Echoes Pack.cbz');
        expect(omnibusQueue.add).toHaveBeenCalledWith('WATCHED_FOLDER_SYNC', expect.any(Object), expect.any(Object));

        // Restore the shared statSync/readdir defaults for any tests added after this one
        // (vi.clearAllMocks does not reset implementations).
        vi.mocked(fs.statSync).mockReturnValue({ isDirectory: () => false, size: 1000000 } as any);
        vi.mocked(fs.promises.readdir).mockResolvedValue([] as any);
    });

    // ==== Issue #198: delete the original usenet download once its copy into the library is verified ====

    const usenetRequest = {
        id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01 (2016)',
        downloadLink: 'nzb_42', volumeId: 'cv_123', createdAt: new Date()
    };
    const usenetActiveItem = { id: 'nzb_42', name: 'Batman 01 (2016)', clientName: 'NZBGet', progress: '100.0', status: 'SUCCESS/ALL' };

    function armUsenetImport(clientType: string, toggle?: string) {
        mocks.findManySettings.mockResolvedValue([
            { key: 'download_path', value: '/downloads' },
            { key: 'folder_naming_pattern', value: '{Publisher}/{Series} ({Year})' },
            { key: 'file_naming_pattern', value: '{Series} #{Issue}' },
            ...(toggle ? [{ key: 'usenet_delete_after_import', value: toggle }] : [])
        ]);
        mocks.findUniqueRequest.mockResolvedValueOnce(usenetRequest);
        mocks.getAllActiveDownloads.mockResolvedValue([usenetActiveItem]);
        mocks.findFirstClient.mockResolvedValue({ type: clientType, localPath: '/nzbget/comics', name: 'NZBGet' });
        mocks.findFirstSeries.mockResolvedValueOnce({
            id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false
        });
    }

    it('deletes the verified usenet source after import when the toggle is on (issue #198)', async () => {
        armUsenetImport('nzbget', 'true');

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        // The copy still happened (usenet imports stay copy-then-delete, never a move mid-flight)…
        expect(fs.copy).toHaveBeenCalled();
        // …and the ORIGINAL job path in the client's folder was removed afterwards.
        expect(fs.remove).toHaveBeenCalledWith(expect.stringContaining('Batman 01 (2016)'));
        expect(vi.mocked(fs.remove).mock.calls[0][0]).toContain('nzbget');
    });

    it('leaves the usenet source alone when the toggle is off (the default)', async () => {
        armUsenetImport('nzbget'); // no usenet_delete_after_import key at all

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        expect(fs.copy).toHaveBeenCalled();
        expect(fs.remove).not.toHaveBeenCalled();
    });

    it('never deletes a torrent client source, even with the toggle on (seeding)', async () => {
        armUsenetImport('qbit', 'true');

        const result = await Importer.importRequest('req_1');

        expect(result).toBe(true);
        expect(fs.copy).toHaveBeenCalled();
        expect(fs.remove).not.toHaveBeenCalled();
    });

    // ==== beta.022: an import that fails says why, and stops ====
    // A thrown error used to leave the request at DOWNLOADING with nothing on it, and send a "download
    // failed" alert whose text was the series' synopsis - for a client's download once a minute, since
    // the cron imports it again on every check. The pack exits (no comic in the folder, a RAR pack the
    // engine couldn't split, a zip pack that couldn't be extracted, nothing routed) only logged.
    describe('a failed import (beta.022)', () => {
        const BATMAN = { id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false, description: 'The Dark Knight returns.' };
        const clientRequest = (over: Record<string, unknown> = {}) => ({
            id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123',
            downloadLink: 'hash_1', createdAt: new Date(), importFailures: 0, ...over,
        });
        const denied = (target: string) => Object.assign(new Error(`EACCES: permission denied, mkdir '${target}'`), { code: 'EACCES', path: target });
        const failedAlert = () => notifierSendAlert.mock.calls.find(([kind]) => kind === 'download_failed')?.[1];
        const writes = () => mocks.updateRequest.mock.calls.map(([args]) => args.data);

        it('a client download that fails writes why on the request, counts the try, and sends no alert yet', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest());
            mocks.findFirstSeries.mockResolvedValue(BATMAN);
            vi.mocked(fs.ensureDir).mockRejectedValueOnce(denied('/library/comics/DC Comics/Batman (2016)'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual({
                importFailures: 1,
                statusNote: expect.stringMatching(/permission denied.*\/library\/comics\/DC Comics\/Batman \(2016\).*Give that user write access.*try 1 of 3/),
            });
            expect(writes().some(d => d.status)).toBe(false);
            expect(failedAlert()).toBeUndefined();
            mocks.findFirstSeries.mockReset();
        });

        it('a second failure counts on from the first', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest({ importFailures: 1 }));
            mocks.findFirstSeries.mockResolvedValue(BATMAN);
            vi.mocked(fs.ensureDir).mockRejectedValueOnce(denied('/library/comics/DC Comics/Batman (2016)'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual({ importFailures: 2, statusNote: expect.stringMatching(/try 2 of 3/) });
            expect(failedAlert()).toBeUndefined();
            mocks.findFirstSeries.mockReset();
        });

        it('an error outside the import\'s own handling is a failed import too, not a throw into the cron', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest()).mockResolvedValueOnce(clientRequest());
            mocks.findManySettings.mockRejectedValueOnce(new Error('database is locked'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual({ importFailures: 1, statusNote: expect.stringMatching(/import failed: database is locked.*try 1 of 3/) });
        });

        it('the third failure in a row parks it Stalled, out of every retry, with one alert that says why', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest({ importFailures: 2 }));
            mocks.findFirstSeries.mockResolvedValue(BATMAN);
            vi.mocked(fs.ensureDir).mockRejectedValueOnce(denied('/library/comics/DC Comics/Batman (2016)'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            // The count is kept, for Retry to tell an import that stopped from a search that did.
            expect(writes()).toContainEqual({
                status: 'STALLED', retryCount: 3, importFailures: 3,
                statusNote: expect.stringMatching(/permission denied.*3 times/),
            });
            expect(failedAlert()?.description).toMatch(/permission denied/);
            expect(failedAlert()?.description).not.toContain('Dark Knight');
            mocks.findFirstSeries.mockReset();
        });

        it('a download nothing imports again on its own is parked Stalled at its first failure', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest({ downloadLink: 'https://getcomics.org/dls/batman-1' }));
            mocks.findFirstSeries.mockResolvedValue(BATMAN);
            vi.mocked(fs.ensureDir).mockRejectedValueOnce(denied('/library/comics/DC Comics/Batman (2016)'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual(expect.objectContaining({ status: 'STALLED', retryCount: 3, importFailures: 1, statusNote: expect.stringMatching(/tried once and stopped/) }));
            expect(failedAlert()?.description).toMatch(/permission denied/);
            mocks.findFirstSeries.mockReset();
        });

        it('a full disk and a read-only folder are named as such', async () => {
            for (const [code, words] of [['ENOSPC', /disk is full/], ['EROFS', /read-only/]] as const) {
                mocks.updateRequest.mockClear();
                mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest());
                mocks.findFirstSeries.mockResolvedValue(BATMAN);
                vi.mocked(fs.copy).mockRejectedValueOnce(Object.assign(new Error(code), { code, dest: '/library/comics/DC Comics/Batman (2016)/Batman #001.cbz' }));

                expect(await Importer.importRequest('req_1')).toBe(false);
                expect(writes()).toContainEqual(expect.objectContaining({ statusNote: expect.stringMatching(words) }));
            }
            mocks.findFirstSeries.mockReset();
        });

        it('on Linux a permission error on the copy is not taken for a network lock and tried five times', async () => {
            const restore = pinPlatform('linux');
            try {
                mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest());
                mocks.findFirstSeries.mockResolvedValue(BATMAN);
                vi.mocked(fs.copy).mockClear();
                vi.mocked(fs.copy).mockRejectedValueOnce(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM', dest: '/library/comics/x.cbz' }));

                expect(await Importer.importRequest('req_1')).toBe(false);

                expect(fs.copy).toHaveBeenCalledTimes(1);
                expect(writes()).toContainEqual(expect.objectContaining({ statusNote: expect.stringMatching(/permission denied.*Give that user write access/) }));
            } finally {
                restore();
                mocks.findFirstSeries.mockReset();
            }
        });

        it('a library folder Omnibus can\'t write to is named before anything moves, and the status is left alone', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest());
            mocks.findFirstSeries.mockResolvedValue(BATMAN);
            mocks.findManyLibraries.mockResolvedValue([{ id: 'lib_1', name: 'Standard Comics', path: '/library/comics', isManga: false, isDefault: true }]);
            mocks.storedFolderWriteProblem.mockImplementation((p: string) =>
                p === '/library/comics' ? 'Omnibus can\'t write to "/library/comics": permission denied.' : null);
            vi.mocked(fs.copy).mockClear();

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(fs.copy).not.toHaveBeenCalled();
            expect(writes()).toEqual([{ statusNote: expect.stringMatching(/library "Standard Comics".*can't write to "\/library\/comics"/) }]);
            mocks.findFirstSeries.mockReset();
        });

        it('a download folder that holds no comic says so', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest({ activeDownloadName: 'Batman Extras' }));
            vi.mocked(fs.statSync).mockImplementation(((p: string) => ({
                isDirectory: () => !/\.[a-z0-9]{2,4}$/i.test(p), size: 1000000,
            })) as unknown as typeof fs.statSync);
            vi.mocked(fs.promises.readdir).mockResolvedValue([{ name: 'readme.txt', isDirectory: () => false }] as unknown as never);

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual({ importFailures: 1, statusNote: expect.stringMatching(/no comic file.*Batman Extras.*try 1 of 3/) });
            releaseFolderBatchMocks();
        });

        it('a RAR pack the engine couldn\'t split says so', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest({ activeDownloadName: 'Batman 89 Echoes Pack.cbr' }));
            mocks.fetch
                .mockResolvedValueOnce({ ok: true, json: async () => ({ count: 6, entries: ['a.cbz'] }) })
                .mockRejectedValueOnce(new Error('engine crashed'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual({ importFailures: 1, statusNote: expect.stringMatching(/Batman 89 Echoes Pack\.cbr.*couldn't be split into issues.*try 1 of 3/) });
        });

        it('a zip pack that can\'t be extracted says why', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest({ activeDownloadName: 'Batman Pack.cbz' }));
            mocks.readZipEntryNames.mockResolvedValueOnce(['Batman 01.cbz', 'Batman 02.cbz']);
            mocks.zipGetEntries.mockReturnValueOnce([
                { isDirectory: false, entryName: 'Batman 01.cbz', getData: () => Buffer.from('x') },
                { isDirectory: false, entryName: 'Batman 02.cbz', getData: () => Buffer.from('y') },
            ]);
            vi.mocked(fs.writeFileSync).mockImplementationOnce(() => { throw denied('/watched/Batman 01.cbz'); });

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual({ importFailures: 1, statusNote: expect.stringMatching(/Batman Pack\.cbz.*couldn't be extracted.*permission denied.*try 1 of 3/) });
        });

        it('a pack none of whose comics could be routed says why', async () => {
            armFolderBatch(['Invincible 01.cbz', 'Invincible 02.cbz']);
            vi.mocked(fs.move).mockRejectedValueOnce(denied('/watched/Invincible 01.cbz')).mockRejectedValueOnce(denied('/watched/Invincible 02.cbz'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            // armFolderBatch's pack is our own direct download: nothing would import it again.
            expect(writes()).toContainEqual(expect.objectContaining({
                status: 'STALLED', statusNote: expect.stringMatching(/none of its 2 comics could be moved into the watched folder.*permission denied/),
            }));
            releaseFolderBatchMocks();
        });

        it('a watched folder that can\'t be made is a failure on the request, not an error out of the import', async () => {
            armFolderBatch(['Invincible 01.cbz', 'Invincible 02.cbz']);
            vi.mocked(fs.ensureDir).mockRejectedValueOnce(denied('/watched'));

            expect(await Importer.importRequest('req_1')).toBe(false);

            expect(writes()).toContainEqual(expect.objectContaining({ statusNote: expect.stringMatching(/watched folder.*permission denied/) }));
            releaseFolderBatchMocks();
        });

        it('an import that lands after failed tries starts the count over', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest({ importFailures: 2 }));
            mocks.findFirstSeries.mockResolvedValue(BATMAN);

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(writes()).toContainEqual({ importFailures: 0 });
            mocks.findFirstSeries.mockReset();
        });

        it('an import with no failed tries behind it writes no count', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest());
            mocks.findFirstSeries.mockResolvedValue(BATMAN);

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(writes().some(d => 'importFailures' in d)).toBe(false);
            mocks.findFirstSeries.mockReset();
        });

        // The alert hold: another open request of the same user in the volume held a single import's
        // "available" alert, and nothing ever sent it later - one stuck request muted the volume.
        it('the "available" alert is sent whatever else the user has open in the volume', async () => {
            const { prisma } = await import('@/lib/db');
            vi.mocked(prisma.request.count).mockResolvedValue(2 as never);
            mocks.findUniqueRequest.mockResolvedValueOnce(clientRequest());
            mocks.findFirstSeries.mockResolvedValue(BATMAN);

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(notifierSendAlert).toHaveBeenCalledWith('comic_available', expect.objectContaining({ title: 'Batman 01.cbz' }));
            vi.mocked(prisma.request.count).mockResolvedValue(0 as never);
            mocks.findFirstSeries.mockReset();
        });
    });

    // beta.023: a file already at the name the download is filed under, that isn't the issue's own (that
    // one is "already in the library", #295). The download took a timestamp prefix - "1733692800123_
    // Batman #001.cbz", a name the parser reads as part of the series - and the request closed as if
    // nothing had happened, two files for one issue in the folder.
    describe('a name the series folder already has (beta.023)', () => {
        const BATMAN = { id: 'series_1', name: 'Batman', publisher: 'DC Comics', year: 2016, libraryId: 'lib_1', isManga: false };
        const FOLDER = path.join('/library/comics', 'DC Comics', 'Batman (2016)');
        const taken = (name: string) => mocks.resolveUniquePathSync.mockImplementation((dir: string, n: string) =>
            path.join(dir, n === name ? n.replace(/(\.[^.]+)$/, ' (copy 1)$1') : n));
        const writes = () => mocks.updateRequest.mock.calls.map(([args]) => args.data);
        const alerts = (kind: string) => notifierSendAlert.mock.calls.filter(([k]) => k === kind);

        it('files the download beside it as " (copy 1)", links it, and holds the request for a person', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({ id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date() });
            mocks.findFirstSeries.mockResolvedValue(BATMAN);
            taken('Batman #001.cbz');
            vi.mocked(fs.move).mockClear();
            vi.mocked(fs.copy).mockClear();
            mocks.createIssue.mockClear();

            expect(await Importer.importRequest('req_1')).toBe(true);

            const copy = path.join(FOLDER, 'Batman #001 (copy 1).cbz');
            expect(mocks.resolveUniquePathSync).toHaveBeenCalledWith(FOLDER, 'Batman #001.cbz');
            // Into the library under the free name - copied or moved, as the source allows.
            expect([...vi.mocked(fs.move).mock.calls, ...vi.mocked(fs.copy).mock.calls].map(c => c[1])).toEqual([copy]);
            expect(mocks.createIssue.mock.calls.at(-1)![0].data.filePath).toBe(copy);
            expect(writes()).toContainEqual({
                status: 'NEEDS_REVIEW', reviewHeld: true,
                statusNote: expect.stringMatching(/"Batman #001\.cbz" was already in the series folder and isn't linked to this issue.*filed beside it as "Batman #001 \(copy 1\)\.cbz" and linked.*check which one belongs/),
            });
            expect(writes().some(d => d.status === 'COMPLETED')).toBe(false);
            expect(alerts('import_needs_review')).toHaveLength(1);
            expect(alerts('import_needs_review')[0][1].description).toMatch(/Batman #001 \(copy 1\)\.cbz/);
            expect(alerts('comic_available')).toHaveLength(0);
            mocks.findFirstSeries.mockReset();
        });

        it('closes the request as before when the name is free', async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({ id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman 01.cbz', volumeId: 'cv_123', createdAt: new Date() });
            mocks.findFirstSeries.mockResolvedValue(BATMAN);

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(writes()).toContainEqual({ status: 'COMPLETED', progress: 100, notified: false });
            expect(writes().some(d => d.reviewHeld)).toBe(false);
            expect(alerts('comic_available')).toHaveLength(1);
            mocks.findFirstSeries.mockReset();
        });

        it("a pack's comic whose name the watched folder already has goes in as \" (copy 1)\"", async () => {
            armFolderBatch(['Invincible 01.cbz', 'Invincible 02.cbz']);
            taken('Invincible 01.cbz');
            vi.mocked(fs.move).mockClear();

            expect(await Importer.importRequest('req_1')).toBe(true);

            const dests = vi.mocked(fs.move).mock.calls.map(c => path.basename(String(c[1])));
            expect(dests).toEqual(['Invincible 01 (copy 1).cbz', 'Invincible 02.cbz']);
            expect(mocks.recordPendingHandoff.mock.calls.map(c => c[0].relativePath)).toEqual(['Invincible 01 (copy 1).cbz', 'Invincible 02.cbz']);
            expect(dests.some(d => /^\d+_/.test(d))).toBe(false);
            releaseFolderBatchMocks();
        });

        it("a zip pack's comic whose name the watched folder already has goes in as \" (copy 1)\"", async () => {
            mocks.findUniqueRequest.mockResolvedValueOnce({ id: 'req_1', status: 'DOWNLOADING', activeDownloadName: 'Batman Pack.cbz', volumeId: 'cv_123', downloadLink: 'hash_1', createdAt: new Date() });
            mocks.readZipEntryNames.mockResolvedValueOnce(['Batman 01.cbz', 'Batman 02.cbz']);
            mocks.zipGetEntries.mockReturnValueOnce([
                { isDirectory: false, entryName: 'Batman 01.cbz', getData: () => Buffer.from('x') },
                { isDirectory: false, entryName: 'Batman 02.cbz', getData: () => Buffer.from('y') },
            ]);
            taken('Batman 02.cbz');
            vi.mocked(fs.writeFileSync).mockClear();

            expect(await Importer.importRequest('req_1')).toBe(true);

            expect(vi.mocked(fs.writeFileSync).mock.calls.map(c => path.basename(String(c[0])))).toEqual(['Batman 01.cbz', 'Batman 02 (copy 1).cbz']);
        });
    });
});
