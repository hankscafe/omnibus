// __tests__/api/match-series.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { POST } from '@/app/api/library/match-series/route';
import fs from 'fs';
import axios from 'axios';
import { makePostJson } from '../helpers/request';
import { pinPlatform } from '../helpers/platform';
import { Logger } from '@/lib/logger';
import { omnibusQueue } from '@/lib/queue';
import { getServerSession } from 'next-auth/next';

// 1. Hoist the mocks
const mocks = vi.hoisted(() => ({
    findManyLibraries: vi.fn(),
    findUniqueSetting: vi.fn(),
    findUniqueSeries: vi.fn(),
    findFirstSeries: vi.fn(),
    findManySeries: vi.fn(),
    createSeries: vi.fn(),
    log: vi.fn(),
    getSeriesDetails: vi.fn(),
    findManySettings: vi.fn(),
    findManyRequests: vi.fn(),
    updateManyRequests: vi.fn(),
    findManyIssues: vi.fn(),
    updateManyIssues: vi.fn(),
    findFirstIssue: vi.fn(),
    createIssue: vi.fn(),
    updateIssue: vi.fn(),
    updateSeries: vi.fn(),
    deleteSeries: vi.fn(),
    transaction: vi.fn(),
    safeRelocateFolder: vi.fn(),
    moveFileSafe: vi.fn(),
    closeFulfilled: vi.fn().mockResolvedValue(0)
}));

// 2. Mock Server Dependencies

vi.mock('next-auth', () => ({
    getServerSession: vi.fn().mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } })
}));

vi.mock('next-auth/next', () => ({
    getServerSession: vi.fn().mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } })
}));



// 3. Mock Database & App Dependencies
vi.mock('@/lib/db', () => ({
    prisma: {
        library: { findMany: mocks.findManyLibraries },
        systemSetting: { findMany: mocks.findManySettings, findUnique: mocks.findUniqueSetting },
        // findMany: the folder-collision guard asks who owns the computed folder before any write.
        series: { findUnique: mocks.findUniqueSeries, findFirst: mocks.findFirstSeries, findMany: mocks.findManySeries, create: mocks.createSeries, update: mocks.updateSeries, delete: mocks.deleteSeries },
        issue: { findMany: mocks.findManyIssues, updateMany: mocks.updateManyIssues, findFirst: mocks.findFirstIssue, create: mocks.createIssue, update: mocks.updateIssue },
        request: { findMany: mocks.findManyRequests, updateMany: mocks.updateManyRequests },
        $transaction: mocks.transaction
    }
}));

vi.mock('axios');
// The CV path fetches through the pooled apiClient (via cachedCvGet) — alias it to the same
// automocked axios.get so per-test mocks and call assertions serve both clients.
vi.mock('@/lib/api-client', async () => {
    const axios = (await import('axios')).default;
    return { apiClient: { get: axios.get } };
});

vi.mock('fs', () => ({
    default: {
        existsSync: vi.fn().mockReturnValue(true),
        mkdirSync: vi.fn(),
        promises: {
            access: vi.fn().mockResolvedValue(undefined),
            stat: vi.fn().mockResolvedValue({ isFile: () => false }),
            readdir: vi.fn().mockResolvedValue([]),
            rename: vi.fn().mockResolvedValue(true),
            mkdir: vi.fn().mockResolvedValue(true),
            rmdir: vi.fn().mockResolvedValue(true),
            writeFile: vi.fn().mockResolvedValue(true),
            // The file-signature check (#276): no file to read unless a test gives one.
            open: vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
        }
    }
}));



vi.mock('@/lib/manga-detector', () => ({ detectManga: vi.fn().mockResolvedValue(false) }));

vi.mock('@/lib/metadata/providers/metron', () => {
    return { MetronProvider: class { getSeriesDetails = mocks.getSeriesDetails } }
});

vi.mock('@/lib/queue', () => ({ omnibusQueue: { add: vi.fn() } }));

// beta.009: which requests a match closes is request-fulfilment.ts's business (tested there).
vi.mock('@/lib/request-fulfilment', () => ({ closeRequestsFulfilledBySeries: mocks.closeFulfilled }));

// Non-destructive folder relocator — mocked so we can assert the route surfaces its conflict count.
vi.mock('@/lib/utils/safe-fs', () => ({
    safeRelocateFolder: mocks.safeRelocateFolder,
    moveFileSafe: mocks.moveFileSafe,
    cleanupEmptyDirs: vi.fn(),
    ensureLibraryDir: vi.fn() // #199 UMASK-aware mkdir — a no-op here, the real thing is unit-tested in safe-fs.test.ts
}));

const createReq = makePostJson('http://localhost/api/library/match-series');

describe('API Route: Smart Matcher (/api/library/match-series)', () => {
    beforeEach(() => {
        // clearAllMocks resets call history but NOT implementations — restore the fs.existsSync default
        // so a per-test mockImplementation can't leak into later tests.
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.promises.access).mockResolvedValue(undefined);
        // Setup default path access
        process.env.OMNIBUS_AWAITING_MATCH_DIR = '/unmatched';
        mocks.findManyLibraries.mockResolvedValue([{ id: 'lib_1', path: '/comics', isDefault: true }]);
        mocks.findUniqueSeries.mockResolvedValue(null);
        mocks.findFirstSeries.mockResolvedValue(null);
        mocks.findManySeries.mockResolvedValue([]); // no series owns the computed folder
        mocks.findManySettings.mockResolvedValue([]);
        mocks.findManyRequests.mockResolvedValue([]);
        mocks.findManyIssues.mockResolvedValue([]);
        mocks.findFirstIssue.mockResolvedValue(null);
        mocks.createIssue.mockResolvedValue({ id: 'issue_99' });
        mocks.updateIssue.mockResolvedValue({ id: 'issue_99' });
        mocks.createSeries.mockResolvedValue({ id: 'series_123', folderPath: '/comics/Batman' });
        mocks.updateSeries.mockResolvedValue({ id: 'series_123', folderPath: '/comics/Batman' });
        mocks.safeRelocateFolder.mockResolvedValue({ conflicts: 0 });
        mocks.moveFileSafe.mockResolvedValue(undefined);
    });

    it.each([
        { stored: null, override: undefined, effective: 'Absolute', saved: 'Absolute' },
        { stored: '   ', override: undefined, effective: 'Absolute', saved: 'Absolute' },
        { stored: 'Vertigo', override: undefined, effective: 'Vertigo', saved: undefined },
        { stored: null, override: '', effective: '', saved: null },
        { stored: 'Vertigo', override: 'Black Label', effective: 'Black Label', saved: 'Black Label' },
    ])('keeps merge naming and storage consistent for $stored with override $override', async ({ stored, override, effective, saved }) => {
        mocks.findManySettings.mockResolvedValue([{ key: 'folder_naming_pattern', value: '{Imprint}/{Series} ({Year})' }]);
        mocks.findUniqueSeries.mockResolvedValue({ id: 'target', imprint: stored, year: 2016 });
        mocks.findFirstSeries.mockResolvedValue({ id: 'source', imprint: 'Absolute' });
        mocks.deleteSeries.mockResolvedValue({});
        mocks.updateManyIssues.mockResolvedValue({ count: 1 });
        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman', metadataId: '1234',
            name: 'Batman', year: 2016, publisher: 'DC Comics',
            imprint: override,
        }));
        expect(res.status).toBe(200);
        const data = mocks.updateSeries.mock.calls[0][0].data;
        expect(data.folderPath).toBe(`/comics/${effective ? effective + '/' : ''}Batman (2016)`);
        expect(mocks.deleteSeries).toHaveBeenCalledWith({ where: { id: 'source' } });
        expect(data.imprint).toBe(saved);
    });

    it('removes empty optional imprint before appending the extension', async () => {
        mocks.findManySettings.mockResolvedValue([{ key: 'file_naming_pattern', value: '{Series} #{Issue} [{Imprint}]' }]);
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Batman 001.cbz');
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Batman 001.cbz'] as any);
        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman 001.cbz', metadataId: '1234',
            name: 'Batman', year: 2016, publisher: 'DC Comics', exactIssueNumber: '1',
        }));
        expect(res.status).toBe(200);
        expect(mocks.moveFileSafe.mock.calls.map(c => String(c[1]).replace(/\\/g, '/')).at(-1))
            .toBe('/comics/DC Comics/Batman (2016)/Batman #001.cbz');
    });

    // #276: a .cbz that is really a 7z is filed as .cb7, so Auto-Convert turns it into a real .cbz the
    // way it does any .cb7 (it used to keep its .cbz name and fail every ComicInfo.xml write).
    it.each([
        { kind: '7z', head: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04], ext: '.cb7' },
        { kind: 'RAR', head: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0x00], ext: '.cbr' },
    ])('files a .cbz that is really a $kind under $ext and queues its conversion', async ({ head, ext }) => {
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Batman 001.cbz');
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Batman 001.cbz'] as any);
        const read = vi.fn(async (buf: Buffer) => { Buffer.from(head).copy(buf); return { bytesRead: head.length, buffer: buf }; });
        vi.mocked(fs.promises.open).mockResolvedValueOnce({ read, close: vi.fn() } as any);

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman 001.cbz', metadataId: '1234',
            name: 'Batman', year: 2016, publisher: 'DC Comics', exactIssueNumber: '1',
        }));

        expect(res.status).toBe(200);
        expect(vi.mocked(fs.promises.open)).toHaveBeenCalledWith(expect.stringMatching(/Batman 001\.cbz$/), 'r');
        expect(mocks.moveFileSafe.mock.calls.map(c => String(c[1]).replace(/\\/g, '/')).at(-1))
            .toBe(`/comics/DC Comics/Batman (2016)/Batman #001${ext}`);
        expect(vi.mocked(omnibusQueue.add).mock.calls.filter(c => c[0] === 'CBR_CONVERSION')).toHaveLength(1);
    });

    it('files a real .cbz under its own name and queues no conversion', async () => {
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Batman 001.cbz');
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Batman 001.cbz'] as any);
        const zipHead = [0x50, 0x4b, 0x03, 0x04, 0x0a, 0x00, 0x00, 0x00];
        const read = vi.fn(async (buf: Buffer) => { Buffer.from(zipHead).copy(buf); return { bytesRead: zipHead.length, buffer: buf }; });
        vi.mocked(fs.promises.open).mockResolvedValueOnce({ read, close: vi.fn() } as any);

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman 001.cbz', metadataId: '1234',
            name: 'Batman', year: 2016, publisher: 'DC Comics', exactIssueNumber: '1',
        }));

        expect(res.status).toBe(200);
        expect(mocks.moveFileSafe.mock.calls.map(c => String(c[1]).replace(/\\/g, '/')).at(-1))
            .toBe('/comics/DC Comics/Batman (2016)/Batman #001.cbz');
        expect(vi.mocked(omnibusQueue.add).mock.calls.filter(c => c[0] === 'CBR_CONVERSION')).toHaveLength(0);
    });

    // beta.037: a manga series' file is read in manga mode when the Smart Matcher files it, as the
    // scanner reads it - "Berserk c025" is chapter 25, where a comic's reading finds no number (#1).
    it.each([
        { isManga: true, number: '25' },
        { isManga: false, number: '1' },
    ])('numbers "Berserk c025.cbz" $number when the series is manga: $isManga', async ({ isManga, number }) => {
        mocks.findManyLibraries.mockResolvedValue([
            { id: 'lib_1', path: '/comics', isDefault: true, isManga: false },
            { id: 'lib_m', path: '/manga', isDefault: true, isManga: true },
        ]);
        mocks.findUniqueSeries.mockResolvedValue({ id: 'series_123', year: 1989, isManga, libraryId: isManga ? 'lib_m' : 'lib_1' });
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Berserk c025.cbz');
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Berserk c025.cbz'] as any);
        mocks.createIssue.mockClear();

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Berserk c025.cbz', metadataId: '1234',
            name: 'Berserk', year: 1989, publisher: 'Dark Horse',
        }));

        expect(res.status).toBe(200);
        expect(mocks.createIssue.mock.calls.at(-1)![0].data.number).toBe(number);
    });

    // #255: a run file matched into a series never adopts an attached lane's row of the same number
    // (a Special's "#1", a trade's "Vol. 1") — it would take over that row and its provider link.
    it("never adopts a Special's row for the run's issue of the same number", async () => {
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Batman 001.cbz');
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Batman 001.cbz'] as any);
        const specialRow = { id: 'sp_1', number: '1', name: 'A History of Arkham', releaseDate: '2026-01-14' };
        mocks.findManyIssues.mockImplementation(async ({ where }: any) =>
            where?.isAnnual === false && where?.attachedVolumeId !== null ? [specialRow] : []);

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman 001.cbz', metadataId: '1234',
            name: 'Batman', year: 2016, publisher: 'DC Comics', exactIssueNumber: '1',
        }));

        expect(res.status).toBe(200);
        expect(mocks.updateIssue.mock.calls.some(c => c[0]?.where?.id === 'sp_1')).toBe(false);
        expect(mocks.createIssue).toHaveBeenCalled();
    });

    // The naming cleanup (#244): a matched file is named by the same rules as every other path. The
    // Smart Matcher used to leave {IssueTitle} in the name as literal text and pad only one digit.
    it.each([
        { padding: undefined, expected: 'Batman #001 - The Court of Owls.cbz' },
        { padding: '2', expected: 'Batman #01 - The Court of Owls.cbz' },
        { padding: 'none', expected: 'Batman #1 - The Court of Owls.cbz' },
    ])('names a matched file with its issue title and the padding setting ($padding)', async ({ padding, expected }) => {
        mocks.findManySettings.mockResolvedValue([
            { key: 'file_naming_pattern', value: '{Series} #{Issue} - {IssueTitle}' },
            ...(padding ? [{ key: 'issue_number_padding', value: padding }] : []),
        ]);
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Batman 001.cbz');
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Batman 001.cbz'] as any);
        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman 001.cbz', metadataId: '1234',
            name: 'Batman', year: 2016, publisher: 'DC Comics', exactIssueNumber: '1', issueTitle: 'The Court of Owls',
        }));
        expect(res.status).toBe(200);
        expect(mocks.moveFileSafe.mock.calls.map(c => String(c[1]).replace(/\\/g, '/')).at(-1))
            .toBe(`/comics/DC Comics/Batman (2016)/${expected}`);
    });

    it('should query ComicVine by default if metadataSource is not provided', async () => {
        mocks.findUniqueSetting.mockResolvedValueOnce({ value: 'cv_api_key' });
        vi.mocked(axios.get).mockResolvedValueOnce({ data: { results: { name: 'Batman (CV)', start_year: '2016' } } } as any);

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234' }));
        expect(res.status).toBe(200);

        expect(axios.get).toHaveBeenCalledWith(
            expect.stringContaining('comicvine'),
            expect.objectContaining({ params: expect.objectContaining({ api_key: 'cv_api_key' }) })
        );
        expect(mocks.createSeries).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ metadataSource: 'COMICVINE', name: 'Batman (CV)', year: 2016 })
        }));
    });

    // #251 (#230 item 7): the match's embed rides on the METADATA_SYNC it queues, so the dialog's
    // "Write to file" toggle has to travel with that sync - it used to be read and then dropped.
    const cvVolume = { data: { results: { name: 'Batman (CV)', start_year: '2016' } } } as unknown as Awaited<ReturnType<typeof axios.get>>;

    it.each([false, true])('hands the dialog\'s write-to-file choice (%s) to the sync it queues', async (writeToFile) => {
        mocks.findUniqueSetting.mockResolvedValueOnce({ value: 'cv_api_key' });
        vi.mocked(axios.get).mockResolvedValueOnce(cvVolume);

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234', writeToFile }));
        expect(res.status).toBe(200);

        const syncs = vi.mocked(omnibusQueue.add).mock.calls.filter(c => c[0] === 'METADATA_SYNC');
        expect(syncs).toHaveLength(1);
        expect(syncs[0][1]).toEqual({ type: 'METADATA_SYNC', seriesIds: ['series_123'], writeComicInfo: writeToFile });
    });

    it('leaves the write to the setting when the request makes no choice', async () => {
        mocks.findUniqueSetting.mockResolvedValueOnce({ value: 'cv_api_key' });
        vi.mocked(axios.get).mockResolvedValueOnce(cvVolume);

        await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234' }));

        const syncs = vi.mocked(omnibusQueue.add).mock.calls.filter(c => c[0] === 'METADATA_SYNC');
        expect(syncs[0][1]).toEqual({ type: 'METADATA_SYNC', seriesIds: ['series_123'] });
    });

    it('should route to Metron if metadataSource is explicitly passed as METRON', async () => {
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Batman (Metron)', year: 2020, publisher: 'DC Comics', coverUrl: 'http://metron.image' });
        vi.mocked(axios.get).mockResolvedValueOnce({ data: Buffer.from('fake_image_data') } as any); // Mock the image download

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        expect(mocks.getSeriesDetails).toHaveBeenCalledWith('987');
        
        // Ensure CV was skipped (but allow the cover image download via axios)
        expect(axios.get).not.toHaveBeenCalledWith(
            expect.stringContaining('comicvine'),
            expect.any(Object)
        );
        
        expect(mocks.createSeries).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ metadataSource: 'METRON', name: 'Batman (Metron)', year: 2020 })
        }));
    });

    it('should reject access if the oldFolderPath is outside of authorized libraries', async () => {
        // Attack attempt: Trying to rename a system file
        const res = await POST(createReq({ oldFolderPath: '/etc/shadow', metadataId: '123' }));
        expect(res.status).toBe(403);
        const data = await res.json();
        expect(data.error).toBe('Unauthorized path access');
    });

    // Discord field report (2026-10-13, Docker Desktop on Windows): a library saved as `C:\Comics`
    // before saves were checked failed every match with "EACCES: permission denied, mkdir 'C:'".
    // The match now says which library is wrong and how to fix it - before touching anything.
    it('refuses to match into a library whose Root Path the server cannot use, saying why', async () => {
        const restore = pinPlatform('linux');
        try {
            mocks.findManyLibraries.mockResolvedValue([{ id: 'lib_1', name: 'Comics', path: 'C:\\Comics', isDefault: true }]);
            const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '1234', name: 'Batman', year: 2016, publisher: 'DC Comics' }));

            expect(res.status).toBe(400);
            const { error } = await res.json();
            expect(error).toContain('Root Path of library "Comics": "C:\\Comics" is a Windows path');
            expect(error).toContain('Settings > Library & Files');
            expect(mocks.safeRelocateFolder).not.toHaveBeenCalled();
            expect(mocks.moveFileSafe).not.toHaveBeenCalled();
            expect(mocks.createSeries).not.toHaveBeenCalled();
            expect(mocks.updateSeries).not.toHaveBeenCalled();
        } finally {
            restore();
        }
    });

    it('should substitute admin-supplied {SeriesGroup}/{UniverseName} into the folder and persist + lock them', async () => {
        mocks.findManySettings.mockResolvedValue([
            { key: 'folder_naming_pattern', value: '{SeriesGroup}/{Series} ({Year})' }
        ]);

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman',
            metadataId: '4050-1234',
            name: 'Batman',
            year: 2016,
            publisher: 'DC Comics',
            seriesGroup: 'Batman Family',
            universe: 'DC Universe',
            description: 'The Caped Crusader.',
            lockMetadata: true,
        }));
        expect(res.status).toBe(200);

        expect(mocks.createSeries).toHaveBeenCalledTimes(1);
        const data = mocks.createSeries.mock.calls[0][0].data;
        // The group becomes a real folder tier — no literal token left behind.
        expect(data.folderPath).toContain('Batman Family');
        expect(data.folderPath).toContain('Batman (2016)');
        expect(data.folderPath).not.toContain('{SeriesGroup}');
        // ...and the descriptive fields are persisted + the series is locked from auto-sync.
        expect(data).toMatchObject({
            seriesGroup: 'Batman Family',
            universe: 'DC Universe',
            description: 'The Caped Crusader.',
            hasCustomMetadata: true,
        });
    });

    it('persists the #199 ComicInfo defaults: lists as JSON arrays, validated numbers, two-way B&W', async () => {
        mocks.findManySettings.mockResolvedValue([
            { key: 'folder_naming_pattern', value: '{Imprint}/{Series} ({Year})' }
        ]);
        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Caravan',
            metadataId: '4050-1',
            name: 'Caravan', year: 2009, publisher: 'Sergio Bonelli Editore',
            writer: 'A. Writer, B. Writer', penciller: '', inker: 'C. Inker',
            genre: 'Sci-Fi , Western,, ', tags: 'ninja',
            imprint: 'Vertigo', languageISO: 'it', ageRating: 'Mature 17+',
            communityRating: '7.3', alternateCount: 'six', storyArcNumber: '2',
            blackAndWhite: true,
        }));
        expect(res.status).toBe(200);

        const data = mocks.createSeries.mock.calls[0][0].data;
        expect(data).toMatchObject({
            writers: JSON.stringify(['A. Writer', 'B. Writer']), // comma text → JSON array string
            inker: JSON.stringify(['C. Inker']),
            genres: JSON.stringify(['Sci-Fi', 'Western']),       // stray commas/whitespace dropped
            tags: JSON.stringify(['ninja']),
            artists: null,            // explicitly-empty penciller clears the column
            imprint: 'Vertigo',
            languageISO: 'it',
            ageRating: 'Mature 17+',
            communityRating: 5,       // clamped to ComicInfo's 0-5 range
            alternateCount: null,     // garbage number → null, never NaN
            storyArcNumber: '2',
            blackAndWhite: true,
        });
        expect(data.folderPath).toContain('/comics/Vertigo/Caravan (2009)');
    });

    it('clears B&W to null when the switch is off — never stores a false "No" claim', async () => {
        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Caravan', metadataId: '4050-1', name: 'Caravan', year: 2009,
            blackAndWhite: false,
        }));
        expect(res.status).toBe(200);
        expect(mocks.createSeries.mock.calls[0][0].data.blackAndWhite).toBeNull();
    });

    it('leaves every ComicInfo default column untouched when the dialog was never used', async () => {
        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Caravan', metadataId: '4050-1', name: 'Caravan', year: 2009,
        }));
        expect(res.status).toBe(200);
        const data = mocks.createSeries.mock.calls[0][0].data;
        for (const k of ['writers', 'artists', 'inker', 'imprint', 'tags', 'ageRating', 'communityRating', 'alternateCount', 'blackAndWhite']) {
            expect(data).not.toHaveProperty(k);
        }
    });

    it('should drop an empty {SeriesGroup} segment when no group is supplied (no literal token, no empty tier)', async () => {
        mocks.findManySettings.mockResolvedValue([
            { key: 'folder_naming_pattern', value: '{SeriesGroup}/{Series} ({Year})' }
        ]);

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman',
            metadataId: '4050-1234',
            name: 'Batman',
            year: 2016,
        }));
        expect(res.status).toBe(200);

        const data = mocks.createSeries.mock.calls[0][0].data;
        expect(data.folderPath).not.toContain('{SeriesGroup}');
        expect(data.folderPath).not.toMatch(/\/\//); // no empty leading directory tier
        expect(data.folderPath).toContain('Batman (2016)');
        // No override → no lock, no group persisted.
        expect(data.hasCustomMetadata).toBeUndefined();
        expect(data.seriesGroup).toBeUndefined();
    });

    it('should relocate a folder non-destructively and surface the conflict count', async () => {
        // A target that already holds same-named files → safeRelocateFolder merges (never deletes) and
        // reports the dupes it left in place; the route must pass that count through to the caller.
        mocks.safeRelocateFolder.mockResolvedValue({ conflicts: 2 });

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman',
            metadataId: '4050-1234',
            name: 'Batman',
            year: 2016,
        }));
        expect(res.status).toBe(200);

        // The move went through the safe (merge, never overwrite) helper, sourced from /unmatched.
        expect(mocks.safeRelocateFolder).toHaveBeenCalledWith('/unmatched/Batman', expect.any(String), expect.any(String));
        const data = await res.json();
        expect(data.conflicts).toBe(2);
    });

    describe('repointing Issue.filePath after a folder relocate (comicinfo-embed-stale-path)', () => {
        // Every variant matches into the SAME existing series (triggers the update, not create, branch)
        // at the SAME computed destination, "/comics/DC Comics/Batman (2016)" (default naming pattern).
        const NEW_FOLDER = '/comics/DC Comics/Batman (2016)';
        const matchReq = () => createReq({
            oldFolderPath: '/unmatched/Batman',
            metadataId: '4050-1234',
            name: 'Batman',
            year: 2016,
            publisher: 'DC Comics',
        });

        let logSpy: ReturnType<typeof vi.spyOn>;
        const logLines = (): string[] => logSpy.mock.calls.map((c: any[]) => String(c[0]));

        // The disk AFTER safeRelocateFolder ran: exactly the listed paths exist. Drives both the
        // route's sync precondition checks (existsSync) and the repoint's async probes (access).
        const onDisk = (...paths: string[]) => {
            const has = (p: any) => paths.includes(String(p));
            vi.mocked(fs.existsSync).mockImplementation(has);
            vi.mocked(fs.promises.access).mockImplementation(async (p: any) => {
                if (!has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
            });
        };
        const issueRows = (rows: { id: string; filePath: string }[]) =>
            mocks.findManyIssues.mockImplementation(({ where }: any) =>
                Promise.resolve(rows.filter(i => i.filePath.startsWith(where.filePath.startsWith)))
            );

        beforeEach(() => {
            mocks.findUniqueSeries.mockResolvedValue({ id: 'series_123', year: 2016, isManga: false });
            mocks.updateSeries.mockResolvedValue({ id: 'series_123', folderPath: NEW_FOLDER });
            mocks.transaction.mockImplementation((ops: any[]) => Promise.all(ops));
            logSpy = vi.spyOn(Logger, 'log').mockImplementation(() => undefined as any);
        });
        afterEach(() => logSpy.mockRestore());

        it('repoints every sibling issue under the relocated folder, in one transaction', async () => {
            issueRows([
                { id: 'i1', filePath: '/unmatched/Batman/Batman 001.cbz' },
                { id: 'i2', filePath: '/unmatched/Batman/Batman 002.cbz' },
            ]);
            // The physical move already happened (safeRelocateFolder's job) -- new paths exist, old ones
            // don't, except the matched folder itself which the route's own precondition check requires.
            onDisk('/unmatched/Batman', NEW_FOLDER, `${NEW_FOLDER}/Batman 001.cbz`, `${NEW_FOLDER}/Batman 002.cbz`);

            const res = await POST(matchReq());
            expect(res.status).toBe(200);

            // Queried with a trailing separator, not a bare prefix, and only for the two columns used.
            expect(mocks.findManyIssues).toHaveBeenCalledWith(expect.objectContaining({
                where: expect.objectContaining({ filePath: { startsWith: '/unmatched/Batman/' } }),
                select: { id: true, filePath: true },
            }));
            expect(mocks.transaction).toHaveBeenCalledTimes(1);
            expect(mocks.updateIssue).toHaveBeenCalledWith({ where: { id: 'i1' }, data: { filePath: `${NEW_FOLDER}/Batman 001.cbz` } });
            expect(mocks.updateIssue).toHaveBeenCalledWith({ where: { id: 'i2' }, data: { filePath: `${NEW_FOLDER}/Batman 002.cbz` } });
            // Per-row existence probes are async (a big series on a network share must not block
            // the event loop with hundreds of sync stats).
            expect(fs.promises.access).toHaveBeenCalledWith('/unmatched/Batman/Batman 001.cbz');
            expect(fs.existsSync).not.toHaveBeenCalledWith('/unmatched/Batman/Batman 001.cbz');
            expect(fs.existsSync).not.toHaveBeenCalledWith(`${NEW_FOLDER}/Batman 001.cbz`);
            expect(logLines()).toContainEqual(expect.stringContaining('Repointed filePath for 2 issue(s)'));
        });

        it('never even considers an unrelated sibling series ("Batman" vs "Batman Family")', async () => {
            // "Batman Family"'s own issue starts with the bare string "/unmatched/Batman" but is NOT
            // under "/unmatched/Batman/". Its file is still at its own path (it's another series'
            // folder), so even a bare-prefix query couldn't repoint it -- what pins the separator is
            // that the row is never fetched, so its path is never probed.
            issueRows([{ id: 'sibling_1', filePath: '/unmatched/Batman Family/Annual 001.cbz' }]);
            onDisk('/unmatched/Batman', NEW_FOLDER, '/unmatched/Batman Family/Annual 001.cbz');

            const res = await POST(matchReq());
            expect(res.status).toBe(200);

            expect(fs.promises.access).not.toHaveBeenCalledWith('/unmatched/Batman Family/Annual 001.cbz');
            expect(mocks.updateIssue).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sibling_1' } }));
        });

        it('merging "X" into an existing "X (2016)" repoints the moved issues and never touches the destination series\' own', async () => {
            // The #230 review case: the old folder is a startsWith-prefix of the destination folder.
            // The match merged the source series' rows into series_123, which already owned issues
            // under the destination.
            const oldFolder = '/comics/DC Comics/Batman';
            issueRows([
                { id: 'moved', filePath: `${oldFolder}/Batman 001.cbz` },
                { id: 'dest_own', filePath: `${NEW_FOLDER}/Batman 010.cbz` },
            ]);
            onDisk(oldFolder, NEW_FOLDER, `${NEW_FOLDER}/Batman 001.cbz`, `${NEW_FOLDER}/Batman 010.cbz`);

            const res = await POST(createReq({
                oldFolderPath: oldFolder, metadataId: '4050-1234', name: 'Batman', year: 2016, publisher: 'DC Comics',
            }));
            expect(res.status).toBe(200);

            expect(mocks.findManyIssues).toHaveBeenCalledWith(expect.objectContaining({
                where: expect.objectContaining({ filePath: { startsWith: `${oldFolder}/` } }),
            }));
            expect(mocks.updateIssue).toHaveBeenCalledWith({ where: { id: 'moved' }, data: { filePath: `${NEW_FOLDER}/Batman 001.cbz` } });
            expect(mocks.updateIssue).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'dest_own' } }));
            expect(fs.promises.access).not.toHaveBeenCalledWith(`${NEW_FOLDER}/Batman 010.cbz`);
        });

        it('leaves a row pointing at a name-collision file in place (safeRelocateFolder left it at the old path)', async () => {
            issueRows([
                { id: 'moved', filePath: '/unmatched/Batman/Batman 001.cbz' },
                { id: 'collided', filePath: '/unmatched/Batman/Batman 002.cbz' },
            ]);
            // "001" moved cleanly (new exists, old doesn't). "002" collided with a same-named file
            // already at the destination -- safeRelocateFolder left the source file in place, so
            // BOTH the old and new paths exist, and this row must not be repointed.
            onDisk('/unmatched/Batman', NEW_FOLDER,
                `${NEW_FOLDER}/Batman 001.cbz`,
                `${NEW_FOLDER}/Batman 002.cbz`, '/unmatched/Batman/Batman 002.cbz');

            const res = await POST(matchReq());
            expect(res.status).toBe(200);

            expect(mocks.updateIssue).toHaveBeenCalledWith({ where: { id: 'moved' }, data: { filePath: `${NEW_FOLDER}/Batman 001.cbz` } });
            expect(mocks.updateIssue).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'collided' } }));
            const summary = logLines().find(l => l.includes('Repointed filePath for 1 issue(s)'));
            expect(summary).toContain('1 left at the old path');
        });

        it('checks the stored path as-is: a left-behind file with a backslash in its name keeps its row', async () => {
            // On Linux "\" is an ordinary filename character. Normalising it to "/" before the probe
            // looked for ".../AC/DC 001.cbz", found nothing, decided the file had moved, and pointed the
            // row at the destination's same-named file -- two rows, one file.
            const leftBehind = '/unmatched/Batman/AC\\DC 001.cbz';
            issueRows([{ id: 'acdc', filePath: leftBehind }]);
            onDisk('/unmatched/Batman', NEW_FOLDER, leftBehind, `${NEW_FOLDER}/AC\\DC 001.cbz`);

            const res = await POST(matchReq());
            expect(res.status).toBe(200);

            expect(fs.promises.access).toHaveBeenCalledWith(leftBehind);
            expect(mocks.updateIssue).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'acdc' } }));
        });

        it('logs success only when the repoint transaction commits', async () => {
            issueRows([{ id: 'i1', filePath: '/unmatched/Batman/Batman 001.cbz' }]);
            onDisk('/unmatched/Batman', NEW_FOLDER, `${NEW_FOLDER}/Batman 001.cbz`);
            mocks.transaction.mockRejectedValueOnce(new Error('database is locked'));

            const res = await POST(matchReq());
            expect(res.status).toBe(200);

            const lines = logLines();
            expect(lines).toContainEqual(expect.stringContaining('database is locked'));
            expect(lines).not.toContainEqual(expect.stringContaining('Repointed filePath'));
        });

        it('still reports when nothing was repointed, and tells a left-behind file apart from a missing one', async () => {
            issueRows([
                { id: 'collided', filePath: '/unmatched/Batman/Batman 002.cbz' },
                { id: 'gone', filePath: '/unmatched/Batman/Batman 003.cbz' },
            ]);
            // 002 is still at the old path (collision); 003 exists at neither path.
            onDisk('/unmatched/Batman', NEW_FOLDER, `${NEW_FOLDER}/Batman 002.cbz`, '/unmatched/Batman/Batman 002.cbz');

            const res = await POST(matchReq());
            expect(res.status).toBe(200);

            expect(mocks.transaction).not.toHaveBeenCalled();
            const summary = logLines().find(l => l.includes('No filePath repointed'));
            expect(summary).toBeDefined();
            expect(summary).toContain('1 left at the old path');
            expect(summary).toContain('1 not found at the old or the new path');
        });
    });

    it('should preserve a custom cover on re-match (no cover.jpg write, no coverUrl override)', async () => {
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Batman', year: 2020, publisher: 'DC Comics', coverUrl: 'http://cover/img.jpg', status: 'Ongoing' });
        // The series already has an admin-uploaded cover — a manual re-match must not clobber it.
        mocks.findFirstSeries.mockResolvedValue({ id: 's_custom', hasCustomCover: true });

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        // The provider cover was neither downloaded nor written over cover.jpg.
        expect(vi.mocked(fs.promises.writeFile)).not.toHaveBeenCalled();
        // ...and the series update did not repoint coverUrl at the provider art.
        expect(mocks.updateSeries.mock.calls[0][0].data.coverUrl).toBeUndefined();
    });

    it('should apply an admin-supplied cover from the Smart Matcher editor (write + lock, skip provider)', async () => {
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Batman', year: 2020, publisher: 'DC Comics', coverUrl: 'http://cover/img.jpg', status: 'Ongoing' });
        const coverB64 = 'data:image/png;base64,' + Buffer.from('my-custom-cover').toString('base64');

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman',
            metadataId: '987',
            metadataSource: 'METRON',
            coverImageBase64: coverB64,
        }));
        expect(res.status).toBe(200);

        // The supplied bytes were written to cover.jpg...
        expect(vi.mocked(fs.promises.writeFile)).toHaveBeenCalledTimes(1);
        const [coverPath, buf] = vi.mocked(fs.promises.writeFile).mock.calls[0] as any[];
        expect(String(coverPath)).toContain('cover.jpg');
        expect(Buffer.isBuffer(buf) ? buf.toString() : '').toBe('my-custom-cover');
        // ...the series is created with the custom cover + lock...
        expect(mocks.createSeries).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ hasCustomCover: true, coverUrl: expect.stringContaining('/api/library/cover') })
        }));
        // ...and the provider image was never downloaded.
        expect(vi.mocked(axios.get)).not.toHaveBeenCalled();
    });

    it('should write a per-issue custom cover keyed by issue id and lock it', async () => {
        // A loose file matched cleanly into an existing series, creating one issue.
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        // Only the source file "exists" — so the move + rename hit no collision path.
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Batman 001.cbz');
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Batman 001.cbz'] as any);
        vi.mocked(axios.get).mockResolvedValue({ data: Buffer.from('series-cover') } as any);
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Batman', year: 2020, publisher: 'DC Comics', coverUrl: 'http://cover/img.jpg', status: 'Ongoing' });
        mocks.findFirstSeries.mockResolvedValue({ id: 's1' });          // unmatchedRecord → update branch
        mocks.updateSeries.mockResolvedValue({ id: 's1', year: 2020 }); // becomes existingRecord
        mocks.findFirstIssue.mockResolvedValue(null);                   // no existing issue → create
        mocks.createIssue.mockResolvedValue({ id: 'issue_99' });

        const coverB64 = 'data:image/png;base64,' + Buffer.from('issue-cover-bytes').toString('base64');
        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman 001.cbz',
            metadataId: '987',
            metadataSource: 'METRON',
            exactIssueNumber: '1',
            issueCoverImageBase64: coverB64,
        }));
        expect(res.status).toBe(200);

        // The issue cover was written under uploads/issue-covers, keyed by the created issue id.
        const coverWrite = vi.mocked(fs.promises.writeFile).mock.calls.find(c => String(c[0]).includes('issue-covers'));
        expect(coverWrite).toBeTruthy();
        expect(String(coverWrite![0])).toContain('issue_99.jpg');
        expect(Buffer.isBuffer(coverWrite![1]) ? (coverWrite![1] as Buffer).toString() : '').toBe('issue-cover-bytes');
        // ...and the issue row was locked + repointed at the uploads path.
        expect(mocks.updateIssue).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 'issue_99' },
            data: expect.objectContaining({ hasCustomCover: true, coverUrl: expect.stringContaining('/api/uploads/issue-covers/issue_99.jpg') })
        }));
    });

    // #205 (BeepbopbeepityBop): ComicVine's row for Bone (1991) #13.5 is numbered "13½"; the admin's
    // exact override says "13.5". Looked up as a raw string the row was never found, so Accept
    // created a SECOND row for the file beside it — "missing and there at the same time".
    it('#205: an exact override "13.5" adopts the existing "13½" row instead of creating a twin', async () => {
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Bone (1991) 13.5.cbz');
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Bone (1991) 13.5.cbz'] as any);
        vi.mocked(axios.get).mockResolvedValue({ data: Buffer.from('series-cover') } as any);
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Bone', year: 1991, publisher: 'Cartoon Books', coverUrl: 'http://cover/img.jpg', status: 'Ended' });
        mocks.findFirstSeries.mockResolvedValue({ id: 's1' });
        mocks.updateSeries.mockResolvedValue({ id: 's1', year: 1991 });
        // The series' rows in the file's domain: ComicVine's own "13½" and its neighbours.
        mocks.findManyIssues.mockImplementation(async (args: any) =>
            args?.where?.seriesId === 's1' && args?.where?.isAnnual === false
                ? [{ id: 'cv_row', number: '13½' }, { id: 'i13', number: '13' }, { id: 'i14', number: '14' }]
                : []
        );
        mocks.updateIssue.mockResolvedValue({ id: 'cv_row' });

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Bone (1991) 13.5.cbz',
            metadataId: '2127',
            metadataSource: 'METRON',
            exactIssueNumber: '13.5',
            exactIssueId: '317233',
        }));
        expect(res.status).toBe(200);

        // The existing row took the file and the provider link; nothing new was created.
        expect(mocks.createIssue).not.toHaveBeenCalled();
        const adopt = mocks.updateIssue.mock.calls.map(c => c[0]).find(c => c?.where?.id === 'cv_row');
        expect(adopt).toBeTruthy();
        expect(adopt.data).toEqual(expect.objectContaining({ filePath: expect.stringContaining('13.5'), metadataId: '317233', matchState: 'MATCHED', status: 'DOWNLOADED' }));
        // The row's number is its identity — ComicVine's "13½" is not rewritten to the typed form.
        expect(adopt.data.number).toBeUndefined();
    });

    // #243: {IssueYear} used the series' year for every file the Smart Matcher renamed. It is the
    // matched issue row's release date now (the year Standardize writes), else the series year.
    it('#243: names a matched file with the issue\'s own release year, not the series year', async () => {
        mocks.findManySettings.mockResolvedValue([{ key: 'file_naming_pattern', value: '{Series} #{Issue} ({IssueYear})' }]);
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
        vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Bone 14.cbz');
        vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Bone 14.cbz'] as any);
        vi.mocked(axios.get).mockResolvedValue({ data: Buffer.from('series-cover') } as any);
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Bone', year: 1991, publisher: 'Cartoon Books', coverUrl: 'http://cover/img.jpg', status: 'Ended' });
        mocks.findFirstSeries.mockResolvedValue({ id: 's1' });
        mocks.updateSeries.mockResolvedValue({ id: 's1', year: 1991 });
        mocks.findManyIssues.mockImplementation(async (args: any) =>
            args?.where?.seriesId === 's1' && args?.where?.isAnnual === false
                ? [{ id: 'i13', number: '13', releaseDate: '1994-04-01' }, { id: 'i14', number: '14', releaseDate: '1994-07-01' }]
                : []
        );
        mocks.updateIssue.mockResolvedValue({ id: 'i14' });

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Bone 14.cbz', metadataId: '2127', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        const renamedTo = mocks.moveFileSafe.mock.calls.map(c => String(c[1]));
        expect(renamedTo).toContainEqual(expect.stringMatching(/Bone #014 \(1994\)\.cbz$/));
        expect(renamedTo).not.toContainEqual(expect.stringMatching(/\(1991\)\.cbz$/));
    });

    // Issue.fileAddedAt (#206 follow-up): matching is a RE-HOME, not an arrival. A file the scan
    // already indexed was announced when it appeared; Accept carries that row's time over, so a
    // bulk matching session never floods Recently Added, the Updates feed or the digest.
    describe('fileAddedAt', () => {
        const OLD = new Date('2026-06-01T08:00:00.000Z');
        const boneSetup = () => {
            vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
            vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Bone (1991) 13.5.cbz');
            vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Bone (1991) 13.5.cbz'] as any);
            vi.mocked(axios.get).mockResolvedValue({ data: Buffer.from('series-cover') } as any);
            mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Bone', year: 1991, publisher: 'Cartoon Books', coverUrl: 'http://cover/img.jpg', status: 'Ended' });
            mocks.findFirstSeries.mockResolvedValue({ id: 's1' });
            mocks.updateSeries.mockResolvedValue({ id: 's1', year: 1991 });
        };
        const accept = () => POST(createReq({
            oldFolderPath: '/unmatched/Bone (1991) 13.5.cbz', metadataId: '2127', metadataSource: 'METRON',
            exactIssueNumber: '13.5', exactIssueId: '317233',
        }));

        it('carries the arrival time of the row that already held the file onto the row that adopts it', async () => {
            boneSetup();
            mocks.findManyIssues.mockImplementation(async (args: any) =>
                args?.where?.seriesId === 's1' && args?.where?.isAnnual === false ? [{ id: 'cv_row', number: '13½' }] : []
            );
            mocks.findFirstIssue.mockImplementation(async (args: any) =>
                JSON.stringify(args?.where ?? {}).includes('/unmatched/Bone (1991) 13.5.cbz') ? { fileAddedAt: OLD, createdAt: new Date('2026-05-01T00:00:00Z') } : null
            );

            expect((await accept()).status).toBe(200);

            const adopt = mocks.updateIssue.mock.calls.map(c => c[0]).find(c => c?.where?.id === 'cv_row');
            expect(adopt.data.fileAddedAt).toEqual(OLD);
        });

        it('stamps now when the file never had a row — its first appearance in the library', async () => {
            boneSetup();
            mocks.findManyIssues.mockResolvedValue([]);
            mocks.findFirstIssue.mockResolvedValue(null);
            const before = Date.now();

            expect((await accept()).status).toBe(200);

            const created = mocks.createIssue.mock.calls.at(-1)![0].data;
            expect(created.fileAddedAt).toBeInstanceOf(Date);
            expect(created.fileAddedAt.getTime()).toBeGreaterThanOrEqual(before);
        });
    });

    it('should refuse to overwrite a same-named loose file and report the conflict', async () => {
        // isFile = true and the target name already exists (existsSync defaults to true) → leave the loose
        // file in place, count the conflict, and never call rename (no clobber).
        vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);

        const res = await POST(createReq({
            oldFolderPath: '/unmatched/Batman 001.cbz',
            metadataId: '4050-1234',
            name: 'Batman',
            year: 2016,
        }));
        expect(res.status).toBe(200);

        const data = await res.json();
        expect(data.conflicts).toBe(1);
        // No move of any kind (cross-device-safe or otherwise) — the loose file stays put.
        expect(mocks.moveFileSafe).not.toHaveBeenCalled();
        expect(vi.mocked(fs.promises.rename)).not.toHaveBeenCalled();
    });

    // #293 (Tobechukwu-Njoku): the issue a file is matched to already has its own file, under another
    // name (here the year token). The only check was whether the NEW name existed, so the row was
    // repointed at the incoming copy, the old file lost its row, and the match reported 0 conflicts.
    describe('#293: the matched issue already has a file', () => {
        const EXISTING = '/comics/Series A (2016)/Series A #001 (2016).cbz';
        const setup = (existingOnDisk: boolean) => {
            vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
            vi.mocked(fs.existsSync).mockImplementation((p: any) => {
                const s = String(p).replace(/\\/g, '/'); // path.join answers with "\" on Windows
                if (s === EXISTING) return existingOnDisk;
                if (s === '/unmatched/Series A 001.cbz') return true;
                // The loose file's spot in the series folder, and its new name there, are both free.
                return !s.endsWith('/Series A 001.cbz') && !s.endsWith('/Series A #001.cbz');
            });
            vi.mocked(fs.promises.readdir).mockResolvedValueOnce(['Series A 001.cbz'] as any);
            mocks.findFirstSeries.mockResolvedValue({ id: 's1' });
            mocks.updateSeries.mockResolvedValue({ id: 's1', year: 2016 });
            mocks.findManyIssues.mockImplementation(async (args: any) =>
                args?.where?.seriesId === 's1' && args?.where?.isAnnual === false
                    ? [{ id: 'i1', number: '1', name: null, releaseDate: null, filePath: EXISTING }]
                    : []
            );
        };
        const accept = () => POST(createReq({ oldFolderPath: '/unmatched/Series A 001.cbz', metadataId: '777', name: 'Series A', year: 2016 }));

        it('is a conflict that names the existing file: the row keeps it and the new copy goes back to unmatched', async () => {
            setup(true);
            const logSpy = vi.spyOn(Logger, 'log').mockImplementation(() => undefined as any);

            const res = await accept();
            expect(res.status).toBe(200);
            const data = await res.json();

            expect(data.conflicts).toBe(1);
            expect(data.duplicateOf).toEqual({ issueNumber: '1', filePath: EXISTING });
            // The row is neither repointed nor twinned.
            expect(mocks.updateIssue.mock.calls.find(c => c[0]?.where?.id === 'i1')).toBeUndefined();
            expect(mocks.createIssue).not.toHaveBeenCalled();
            // The incoming copy went into the folder, then back where it came from.
            expect(mocks.moveFileSafe.mock.calls.at(-1)).toEqual([expect.stringMatching(/[\\/]Series A 001\.cbz$/), '/unmatched/Series A 001.cbz']);
            expect(mocks.moveFileSafe.mock.calls.map(c => String(c[1]))).not.toContainEqual(expect.stringMatching(/Series A #001\.cbz$/));
            expect(logSpy.mock.calls.map(c => String(c[0]))).toContainEqual(expect.stringContaining(EXISTING));
            logSpy.mockRestore();
        });

        it('the file the issue already holds is matched again, not refused as a copy of itself', async () => {
            setup(true);
            mocks.findManyIssues.mockImplementation(async (args: any) =>
                args?.where?.seriesId === 's1' && args?.where?.isAnnual === false
                    ? [{ id: 'i1', number: '1', name: null, releaseDate: null, filePath: '/unmatched/Series A 001.cbz' }]
                    : []
            );

            const data = await (await accept()).json();

            expect(data.conflicts).toBe(0);
            expect(data.duplicateOf).toBeUndefined();
            const adopt = mocks.updateIssue.mock.calls.map(c => c[0]).find(c => c?.where?.id === 'i1');
            expect(adopt?.data).toEqual(expect.objectContaining({ filePath: expect.stringMatching(/Series A #001\.cbz$/) }));
        });

        it('a matched issue whose file is gone from disk takes the new one, as before', async () => {
            setup(false);

            const res = await accept();
            expect(res.status).toBe(200);
            const data = await res.json();

            expect(data.conflicts).toBe(0);
            expect(data.duplicateOf).toBeUndefined();
            const adopt = mocks.updateIssue.mock.calls.map(c => c[0]).find(c => c?.where?.id === 'i1');
            expect(adopt?.data).toEqual(expect.objectContaining({ filePath: expect.stringMatching(/Series A #001\.cbz$/), status: 'DOWNLOADED' }));
        });
    });

    it('should store the raw provider name in the DB while paths use the sanitized form (#194 e)', async () => {
        mocks.findUniqueSetting.mockResolvedValueOnce({ value: 'cv_api_key' });
        vi.mocked(axios.get).mockResolvedValueOnce({
            data: { results: { name: 'Batman: White Knight', start_year: '2017', publisher: { name: 'DC Comics' } } }
        } as any);

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman White Knight', metadataId: '4050-9999' }));
        expect(res.status).toBe(200);

        const data = mocks.createSeries.mock.calls[0][0].data;
        // The DB keeps the colon the provider returned (no more name flip-flop with the sync)...
        expect(data.name).toBe('Batman: White Knight');
        // ...while the folder path uses the sanitized, colon-free form.
        expect(data.folderPath).toContain('Batman White Knight (2017)');
        expect(data.folderPath).not.toContain(':');
    });

    it("should keep an existing local cover in 'archive' mode (no provider download or overwrite) (#194 d)", async () => {
        mocks.findManySettings.mockResolvedValue([{ key: 'cover_source', value: 'archive' }]);
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Batman', year: 2020, publisher: 'DC Comics', coverUrl: 'http://cover/img.jpg', status: 'Ongoing' });

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        // existsSync defaults to true → a local cover.jpg "exists": the provider image is neither
        // downloaded nor written over it (this route used to stamp it unconditionally).
        expect(vi.mocked(axios.get)).not.toHaveBeenCalled();
        expect(vi.mocked(fs.promises.writeFile)).not.toHaveBeenCalled();
        // The series still points at the local folder cover.
        const data = mocks.createSeries.mock.calls[0][0].data;
        expect(decodeURIComponent(String(data.coverUrl))).toContain('cover.jpg');
    });

    it('should still stamp provider art over cover.jpg in the default cover mode', async () => {
        mocks.getSeriesDetails.mockResolvedValueOnce({ name: 'Batman', year: 2020, publisher: 'DC Comics', coverUrl: 'http://cover/img.jpg', status: 'Ongoing' });
        vi.mocked(axios.get).mockResolvedValueOnce({ data: Buffer.from('provider-art') } as any);

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Batman', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        expect(vi.mocked(axios.get)).toHaveBeenCalledWith('http://cover/img.jpg', expect.any(Object));
        const coverWrite = vi.mocked(fs.promises.writeFile).mock.calls.find(c => String(c[0]).includes('cover.jpg'));
        expect(coverWrite).toBeTruthy();
    });

    // The match is what finally puts a requested issue on disk, so it closes the requests that were
    // waiting for it - #240 review: including the NEEDS_REVIEW one a review asked for; beta.009: in
    // every waiting state, whichever provider the request was made against. The rules (states,
    // identity, annuals, the "available" alert) live in request-fulfilment.ts and are tested there;
    // the match's part is to ask for the series it matched, after its files are in place.
    describe('closing the requests the match fulfilled', () => {
        const matchReq = () => createReq({
            oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234',
            name: 'Batman', year: 2016, publisher: 'DC Comics',
        });

        it('asks for the series it matched', async () => {
            const res = await POST(matchReq());
            expect(res.status).toBe(200);

            expect(mocks.closeFulfilled).toHaveBeenCalledTimes(1);
            expect(mocks.closeFulfilled).toHaveBeenCalledWith('series_123');
        });

        it('never fails the match when closing its requests does', async () => {
            mocks.closeFulfilled.mockRejectedValueOnce(new Error('database is locked'));

            const res = await POST(matchReq());

            expect(res.status).toBe(200);
            expect(Logger.log).toHaveBeenCalledWith(expect.stringContaining('database is locked'), 'warn');
            expect((await res.json()).requestsClosed).toBe(0);
        });

        // beta.010: the Accept toast says what the match closed.
        it('says how many requests it closed', async () => {
            mocks.closeFulfilled.mockResolvedValueOnce(2);

            const res = await POST(matchReq());

            expect((await res.json()).requestsClosed).toBe(2);
        });

        // 15C: the requests the admin ticked in the Smart Matcher's picker close with the match, in
        // their name; one with no series id is filed under the volume just matched.
        const pickReq = (requestIds: unknown) => createReq({
            oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234', metadataSource: 'METRON',
            name: 'Batman', year: 2016, publisher: 'DC Comics', requestIds,
        });

        it('closes the requests the admin picked too, in their name, with the volume it matched', async () => {
            vi.mocked(getServerSession).mockResolvedValueOnce({ user: { id: 'admin_1', name: 'adam', role: 'ADMIN' } } as never);

            const res = await POST(pickReq(['req_1', 'req_2']));

            expect(res.status).toBe(200);
            expect(mocks.closeFulfilled).toHaveBeenCalledTimes(1);
            expect(mocks.closeFulfilled).toHaveBeenCalledWith('series_123', { ids: ['req_1', 'req_2'], by: 'adam', metadataSource: 'METRON', volumeId: '4050-1234' });
        });

        it('keeps only the request ids it can use, once each', async () => {
            await POST(pickReq(['req_1', 7, '', null, { id: 'x' }, 'req_1', 'req_2']));
            expect(mocks.closeFulfilled).toHaveBeenLastCalledWith('series_123', expect.objectContaining({ ids: ['req_1', 'req_2'], by: 'an admin' }));

            for (const junk of ['req_1', [], [3, ''], null]) {
                await POST(pickReq(junk));
                expect(mocks.closeFulfilled).toHaveBeenLastCalledWith('series_123');
            }
        });
    });

    // #275 (CaptainEpix): the series row used to be repointed at the new folder BEFORE anything moved,
    // so a move that failed (EACCES on a bind mount) left the series pointing at a folder that isn't
    // there. The move now comes first; when it fails, nothing is written and the answer says why.
    describe('a move that fails (#275)', () => {
        const NEW_FOLDER = '/comics/DC Comics/Batman (2016)';
        const eacces = (what: string) => Object.assign(new Error(`EACCES: permission denied, ${what}`), { code: 'EACCES' });
        const expectNothingWritten = () => {
            expect(mocks.updateSeries).not.toHaveBeenCalled();
            expect(mocks.createSeries).not.toHaveBeenCalled();
            expect(mocks.deleteSeries).not.toHaveBeenCalled();
            expect(mocks.updateManyIssues).not.toHaveBeenCalled();
            expect(vi.mocked(omnibusQueue.add).mock.calls.filter(c => c[0] === 'METADATA_SYNC')).toHaveLength(0);
        };

        it('a Fix Match whose folder move fails leaves the series where it was and says why', async () => {
            // The series being re-matched owns the old folder (the #275 report: a fresh install's
            // first match, fixed to the right volume).
            mocks.findFirstSeries.mockResolvedValue({ id: 'series_9', folderPath: '/unmatched/Batman', libraryId: 'lib_1' });
            // The error names neither folder (a mkdir of the publisher folder), so the answer has to.
            mocks.safeRelocateFolder.mockRejectedValueOnce(eacces(`mkdir '/comics/DC Comics'`));

            const res = await POST(createReq({
                oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234', name: 'Batman', year: 2016, publisher: 'DC Comics',
            }));

            expectNothingWritten();
            expect(res.status).toBe(500);
            const { error } = await res.json();
            expect(error).toContain('/unmatched/Batman');
            expect(error).toContain(NEW_FOLDER);
            expect(error).toContain('EACCES');
            expect(error).toMatch(/match wasn't saved/i);
        });

        it('a merge into the series that already has the volume moves nothing over in the database either', async () => {
            mocks.findUniqueSeries.mockResolvedValue({ id: 'series_123', year: 2016, isManga: false });
            mocks.findFirstSeries.mockResolvedValue({ id: 'series_9', folderPath: '/unmatched/Batman', libraryId: 'lib_1' });
            mocks.safeRelocateFolder.mockRejectedValueOnce(eacces(`mkdir '${NEW_FOLDER}'`));

            const res = await POST(createReq({
                oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234', name: 'Batman', year: 2016, publisher: 'DC Comics',
            }));

            expectNothingWritten();
            expect(res.status).toBe(500);
            expect((await res.json()).error).toMatch(/match wasn't saved/i);
        });

        it('a loose file that cannot be moved leaves the database untouched too', async () => {
            vi.mocked(fs.promises.stat).mockResolvedValueOnce({ isFile: () => true } as any);
            vi.mocked(fs.existsSync).mockImplementation((p: any) => String(p) === '/unmatched/Batman 001.cbz');
            mocks.moveFileSafe.mockRejectedValueOnce(eacces('copyfile'));

            const res = await POST(createReq({
                oldFolderPath: '/unmatched/Batman 001.cbz', metadataId: '4050-1234', name: 'Batman', year: 2016, publisher: 'DC Comics',
            }));

            expectNothingWritten();
            expect(res.status).toBe(500);
            const { error } = await res.json();
            expect(error).toContain('/unmatched/Batman 001.cbz');
            expect(error).toMatch(/match wasn't saved/i);
        });

        it('a move that works still saves the series at the new folder', async () => {
            mocks.findFirstSeries.mockResolvedValue({ id: 'series_9', folderPath: '/unmatched/Batman', libraryId: 'lib_1' });

            const res = await POST(createReq({
                oldFolderPath: '/unmatched/Batman', metadataId: '4050-1234', name: 'Batman', year: 2016, publisher: 'DC Comics',
            }));

            expect(res.status).toBe(200);
            expect(mocks.safeRelocateFolder).toHaveBeenCalledWith('/unmatched/Batman', NEW_FOLDER, expect.any(String));
            expect(mocks.updateSeries).toHaveBeenCalledWith(expect.objectContaining({
                where: { id: 'series_9' }, data: expect.objectContaining({ folderPath: NEW_FOLDER }),
            }));
        });

        it('a re-match that keeps its folder leaves the issue paths alone (nothing moved, nothing to follow)', async () => {
            const logSpy = vi.spyOn(Logger, 'log').mockImplementation(() => undefined as any);
            try {
                mocks.findFirstSeries.mockResolvedValue({ id: 'series_9', folderPath: NEW_FOLDER, libraryId: 'lib_1' });
                mocks.findManyIssues.mockResolvedValue([{ id: 'i1', filePath: `${NEW_FOLDER}/Batman 001.cbz` }]);

                const res = await POST(createReq({
                    oldFolderPath: NEW_FOLDER, metadataId: '4050-1234', name: 'Batman', year: 2016, publisher: 'DC Comics',
                }));

                expect(res.status).toBe(200);
                expect(mocks.safeRelocateFolder).not.toHaveBeenCalled();
                expect(mocks.findManyIssues).not.toHaveBeenCalledWith(expect.objectContaining({
                    where: expect.objectContaining({ filePath: { startsWith: expect.any(String) } }),
                }));
                expect(logSpy.mock.calls.map(c => String(c[0]))).not.toContainEqual(expect.stringContaining('filePath'));
            } finally {
                logSpy.mockRestore();
            }
        });
    });
});

// 2026-07-25 worklist item 5: matching used to recompute detectManga({name, publisher, year}) with
// no file/library/existing-row context, then overwrite isManga, repoint libraryId, and physically
// move manga-library series into the Comics library. The rule now: NEVER demote — the admin's
// library placement and any existing DB rows outrank a context-free re-detection; detection only
// runs (and can only PROMOTE) when no prior signal exists.
describe('manga never-demote on match (worklist item 5)', () => {
    const comicLib = { id: 'lib_1', path: '/comics', isDefault: true, isManga: false };
    const mangaLib = { id: 'lib_manga', path: '/manga', isDefault: false, isManga: true };

    beforeEach(async () => {
        const { detectManga } = await import('@/lib/manga-detector');
        // mockReset (not clear) drops any stale mockResolvedValueOnce queues left by earlier suites.
        vi.mocked(detectManga).mockReset().mockResolvedValue(false);
        mocks.getSeriesDetails.mockReset().mockResolvedValue({ name: 'Naruto', year: 1999, publisher: 'Shueisha', coverUrl: null, status: 'Ongoing' });
    });

    it('keeps a manga-library series manga and in its own library even when detection would demote it', async () => {
        const { detectManga } = await import('@/lib/manga-detector');
        mocks.findManyLibraries.mockResolvedValue([comicLib, mangaLib]);
        mocks.findFirstSeries.mockResolvedValue({ id: 'series_m', folderPath: '/manga/Naruto', isManga: true, libraryId: 'lib_manga' });
        mocks.updateSeries.mockResolvedValue({ id: 'series_m', folderPath: '/manga/Shueisha/Naruto (1999)' });

        const res = await POST(createReq({ oldFolderPath: '/manga/Naruto', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        expect(mocks.updateSeries).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ isManga: true, libraryId: 'lib_manga' })
        }));
        // A positive prior signal short-circuits detection entirely.
        expect(vi.mocked(detectManga)).not.toHaveBeenCalled();
    });

    it('keeps a series in the manga library when only the LIBRARY flag says manga (no series row yet)', async () => {
        mocks.findManyLibraries.mockResolvedValue([comicLib, mangaLib]);
        // Series row exists but untyped (isManga false), sitting in the manga library.
        mocks.findFirstSeries.mockResolvedValue({ id: 'series_u', folderPath: '/manga/Naruto', isManga: false, libraryId: 'lib_manga' });
        mocks.updateSeries.mockResolvedValue({ id: 'series_u', folderPath: '/manga/Shueisha/Naruto (1999)' });

        const res = await POST(createReq({ oldFolderPath: '/manga/Naruto', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        expect(mocks.updateSeries).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ isManga: true, libraryId: 'lib_manga' })
        }));
    });

    it('does not move a comic series between same-type libraries on re-match', async () => {
        const comicLib2 = { id: 'lib_2', path: '/comics2', isDefault: false, isManga: false };
        mocks.findManyLibraries.mockResolvedValue([comicLib, comicLib2]);
        mocks.findFirstSeries.mockResolvedValue({ id: 'series_c', folderPath: '/comics2/Batman', isManga: false, libraryId: 'lib_2' });
        mocks.updateSeries.mockResolvedValue({ id: 'series_c', folderPath: '/comics2/Shueisha/Naruto (1999)' });

        const res = await POST(createReq({ oldFolderPath: '/comics2/Batman', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        expect(mocks.updateSeries).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ isManga: false, libraryId: 'lib_2' })
        }));
    });

    it('still promotes: detection may route a fresh unmatched series into the manga library', async () => {
        const { detectManga } = await import('@/lib/manga-detector');
        vi.mocked(detectManga).mockResolvedValue(true);
        mocks.findManyLibraries.mockResolvedValue([comicLib, mangaLib]);
        mocks.findFirstSeries.mockResolvedValue(null);
        mocks.createSeries.mockResolvedValue({ id: 'series_new', folderPath: '/manga/Shueisha/Naruto (1999)' });

        const res = await POST(createReq({ oldFolderPath: '/unmatched/Naruto', metadataId: '987', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);

        expect(mocks.createSeries).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ isManga: true, libraryId: 'lib_manga' })
        }));
        // beta.042: the detector keeps its verdict under the matched volume's key.
        expect(vi.mocked(detectManga)).toHaveBeenCalledWith(expect.objectContaining({ verdictKey: { metadataSource: 'METRON', volumeId: '987' } }));
    });
});

// beta.041: matching a folder to a series the library already has merges the folder's row into the series'
// row and deletes it. Its manga type used to go with it - even one the admin picked.
describe('a merge keeps the manga type set more firmly (beta.041)', () => {
    const mangaLib = { id: 'lib_manga', path: '/manga', isDefault: true, isManga: true };

    beforeEach(async () => {
        const { detectManga } = await import('@/lib/manga-detector');
        vi.mocked(detectManga).mockReset().mockResolvedValue(false);
        mocks.getSeriesDetails.mockReset().mockResolvedValue({ name: 'Tower of God', year: 2020, publisher: 'Webtoon', coverUrl: null, status: 'Ongoing' });
        mocks.findManyLibraries.mockResolvedValue([mangaLib]);
        mocks.updateSeries.mockReset().mockResolvedValue({ id: 'kept', folderPath: '/manga/Webtoon/Tower of God (2020)' });
        mocks.deleteSeries.mockReset().mockResolvedValue({});
    });
    afterEach(() => {
        mocks.findUniqueSeries.mockReset().mockResolvedValue(null);
        mocks.findFirstSeries.mockReset();
    });

    const merge = async (kept: Record<string, unknown>, absorbed: Record<string, unknown>) => {
        mocks.findUniqueSeries.mockResolvedValue({ id: 'kept', year: 2020, isManga: true, libraryId: 'lib_manga', ...kept });
        mocks.findFirstSeries.mockResolvedValue({ id: 'absorbed', isManga: true, libraryId: 'lib_manga', folderPath: '/manga/ToG', ...absorbed });
        const res = await POST(createReq({ oldFolderPath: '/manga/ToG', metadataId: '555', metadataSource: 'METRON' }));
        expect(res.status).toBe(200);
        expect(mocks.deleteSeries).toHaveBeenCalledWith({ where: { id: 'absorbed' } });
        return mocks.updateSeries.mock.calls.find((c: any[]) => c[0].where?.id === 'kept')?.[0].data;
    };

    it("carries the admin's type from the folder's row onto the series' row", async () => {
        const data = await merge({ mangaType: 'MANGA', mangaTypeSource: 'ANILIST' }, { mangaType: 'MANHWA', mangaTypeSource: 'ADMIN' });
        expect(data).toMatchObject({ mangaType: 'MANHWA', mangaTypeSource: 'ADMIN' });
    });

    // beta.045: the MangaUpdates link goes with the merge the same way.
    it("carries the folder's MangaUpdates link when the series' row has none", async () => {
        const data = await merge({}, { mangaLinkSource: 'MANGAUPDATES', mangaLinkId: '55099564912', mangaLinkBy: 'ADMIN', mangaInfo: '{"v":1}' });
        expect(data).toMatchObject({ mangaLinkSource: 'MANGAUPDATES', mangaLinkId: '55099564912', mangaLinkBy: 'ADMIN', mangaInfo: '{"v":1}' });
    });

    it("keeps the series' row's own type when the folder's was set less firmly", async () => {
        const data = await merge({ mangaType: 'MANHWA', mangaTypeSource: 'ADMIN' }, { mangaType: 'MANGA', mangaTypeSource: 'ANILIST' });
        expect(data).not.toHaveProperty('mangaType');
        expect(data).not.toHaveProperty('mangaTypeSource');
    });
});

// beta.043: an admin's flag (isMangaSource ADMIN) stands over detection and library placement, either
// way; a match records who set the flag otherwise.
describe("the Smart Matcher and an admin's manga flag (beta.043)", () => {
    const comicLib = { id: 'lib_1', path: '/comics', isDefault: true, isManga: false };
    const mangaLib = { id: 'lib_manga', path: '/manga', isDefault: true, isManga: true };
    const saved = () => (mocks.updateSeries.mock.calls.at(-1) ?? mocks.createSeries.mock.calls.at(-1))?.[0].data;

    beforeEach(async () => {
        const { detectManga } = await import('@/lib/manga-detector');
        vi.mocked(detectManga).mockReset().mockResolvedValue(true);
        mocks.getSeriesDetails.mockReset().mockResolvedValue({ name: 'Monster', year: 2006, publisher: 'Other', coverUrl: null, status: 'Ongoing' });
        mocks.findManyLibraries.mockResolvedValue([comicLib, mangaLib]);
        mocks.updateSeries.mockReset().mockResolvedValue({ id: 's', folderPath: '/x' });
        mocks.createSeries.mockReset().mockResolvedValue({ id: 's_new', folderPath: '/x' });
    });
    afterEach(() => { mocks.findFirstSeries.mockReset(); });

    it("keeps an admin's comic a comic in a manga library, with no detection, and moves it to the comics library", async () => {
        const { detectManga } = await import('@/lib/manga-detector');
        mocks.findFirstSeries.mockResolvedValue({ id: 's', folderPath: '/manga/Monster', isManga: false, isMangaSource: 'ADMIN', libraryId: 'lib_manga' });

        expect((await POST(createReq({ oldFolderPath: '/manga/Monster', metadataId: '987', metadataSource: 'METRON' }))).status).toBe(200);

        expect(saved()).toMatchObject({ isManga: false, isMangaSource: 'ADMIN', libraryId: 'lib_1' });
        expect(vi.mocked(detectManga)).not.toHaveBeenCalled();
    });

    it("keeps an admin's manga manga", async () => {
        mocks.findFirstSeries.mockResolvedValue({ id: 's', folderPath: '/comics/Monster', isManga: true, isMangaSource: 'ADMIN', libraryId: 'lib_1' });
        await POST(createReq({ oldFolderPath: '/comics/Monster', metadataId: '987', metadataSource: 'METRON' }));
        expect(saved()).toMatchObject({ isManga: true, isMangaSource: 'ADMIN' });
    });

    it('records the library, a detection, or keeps a manga row\'s own source', async () => {
        mocks.findFirstSeries.mockResolvedValue({ id: 's', folderPath: '/manga/Monster', isManga: false, libraryId: 'lib_manga' });
        await POST(createReq({ oldFolderPath: '/manga/Monster', metadataId: '987', metadataSource: 'METRON' }));
        expect(saved()).toMatchObject({ isManga: true, isMangaSource: 'LIBRARY' });

        mocks.updateSeries.mockClear(); mocks.createSeries.mockClear();
        mocks.findFirstSeries.mockResolvedValue(null);
        await POST(createReq({ oldFolderPath: '/unmatched/Monster', metadataId: '987', metadataSource: 'METRON' }));
        expect(saved()).toMatchObject({ isManga: true, isMangaSource: 'DETECTED' });

        mocks.updateSeries.mockClear(); mocks.createSeries.mockClear();
        mocks.findFirstSeries.mockResolvedValue({ id: 's', folderPath: '/manga/Monster', isManga: true, isMangaSource: 'LIBRARY', libraryId: 'lib_manga' });
        await POST(createReq({ oldFolderPath: '/manga/Monster', metadataId: '987', metadataSource: 'METRON' }));
        expect(saved()).toMatchObject({ isManga: true, isMangaSource: 'LIBRARY' });
    });
});

