import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from '@/app/api/library/rename/route';
import { NextRequest } from 'next/server';
import path from 'path';
import { auditLog } from '../helpers/setup-global';

const mocks = vi.hoisted(() => ({
    seriesFindMany: vi.fn(),
    issueFindMany: vi.fn(),
    attachedVolumeFindMany: vi.fn(),
    libraryFindMany: vi.fn(),
    systemSettingFindMany: vi.fn(),
    seriesUpdate: vi.fn(),
    issueUpdate: vi.fn(),
    fsMove: vi.fn().mockResolvedValue(true),
    fsExistsSync: vi.fn(),
    // #286: the series folder's listing, for the companions that move with the issues.
    fsReaddirSync: vi.fn().mockReturnValue([]),
    log: vi.fn(),
    engineFetchLong: vi.fn(),
    auditLog: vi.fn(),
    mockSession: { user: { id: 'admin_1', role: 'ADMIN' } }
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        series: { findMany: mocks.seriesFindMany, update: mocks.seriesUpdate },
        issue: { findMany: mocks.issueFindMany, update: mocks.issueUpdate },
        attachedVolume: { findMany: mocks.attachedVolumeFindMany },
        library: { findMany: mocks.libraryFindMany },
        systemSetting: { findMany: mocks.systemSettingFindMany }
    }
}));

vi.mock('fs-extra', () => ({
    move: mocks.fsMove,
    existsSync: mocks.fsExistsSync,
    readdirSync: mocks.fsReaddirSync,
    ensureDir: vi.fn().mockResolvedValue(true),
    remove: vi.fn().mockResolvedValue(true),
    copy: vi.fn().mockResolvedValue(true),
    default: {
        move: mocks.fsMove,
        existsSync: mocks.fsExistsSync,
        readdirSync: mocks.fsReaddirSync,
        ensureDir: vi.fn().mockResolvedValue(true),
        remove: vi.fn().mockResolvedValue(true),
        copy: vi.fn().mockResolvedValue(true)
    }
}));

vi.mock('next-auth/next', () => ({ getServerSession: vi.fn().mockResolvedValue(mocks.mockSession) }));
vi.mock('next-auth', () => ({ getServerSession: vi.fn().mockResolvedValue(mocks.mockSession) }));
vi.mock('next-auth/jwt', () => ({ getToken: vi.fn().mockResolvedValue(mocks.mockSession.user) }));
vi.mock('@/lib/auth', () => ({ getAuthSession: vi.fn().mockResolvedValue(mocks.mockSession) }));

vi.mock('@/lib/engine', () => ({
    ENGINE_URL: 'http://engine',
    engineHeaders: (extra?: Record<string, string>) => extra || {},
    engineFetchLong: mocks.engineFetchLong,
}));

describe('API Route: Bulk Library Renamer', () => {
    beforeEach(() => {
        // Default: engine offload unavailable → the route falls back to the local rename loop.
        mocks.engineFetchLong.mockRejectedValue(new Error('engine unavailable'));
        // The route now resolves the manga pattern BEFORE the engine offload, so every path reads
        // settings; individual tests override with their own values.
        mocks.systemSettingFindMany.mockResolvedValue([]);
        // No attachment keeps any series as its own unless a test says so (#239).
        mocks.attachedVolumeFindMany.mockResolvedValue([]);
    });

    it('returns the engine summary without running the local loop when the engine handles the job', async () => {
        mocks.engineFetchLong.mockResolvedValue({
            ok: true,
            json: async () => ({ filesRenamed: 7, foldersRenamed: 2, conflicts: 1, newPath: '/data/comics/DC Comics/Batman (2016)' })
        });

        const req = new NextRequest('http://localhost/api/library/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                seriesIds: ['series_1'],
                folderPattern: '{Publisher}/{Series} ({Year})',
                filePattern: '{Series} #{Issue}'
            })
        });

        const res = await POST(req);
        const data = await res.json();

        expect(data).toMatchObject({ success: true, filesRenamed: 7, foldersRenamed: 2, conflicts: 1, newPath: '/data/comics/DC Comics/Batman (2016)' });
        // The engine got snake_case params and the whole local pipeline was skipped.
        const body = JSON.parse(mocks.engineFetchLong.mock.calls[0][1].body);
        expect(body).toEqual({
            series_ids: ['series_1'],
            folder_pattern: '{Publisher}/{Series} ({Year})',
            file_pattern: '{Series} #{Issue}',
            manga_file_pattern: '{Series} Vol. {Issue}',
            // #203 COLLECTED: resolved alongside the others so the engine and the local fallback
            // name a trade identically. null = the engine's built-in default.
            collected_file_pattern: null,
            // #244: the issue_number_padding setting (3 digits when unset).
            issue_padding: '3'
        });
        expect(mocks.seriesFindMany).not.toHaveBeenCalled();
        expect(mocks.fsMove).not.toHaveBeenCalled();
        // The audit entry still records the engine-reported counts.
        expect(auditLog).toHaveBeenCalledWith('BULK_RENAME_FILES', expect.objectContaining({ filesRenamed: 7, conflicts: 1 }), 'admin_1');
    });

    // 2026-07-25 worklist item 8: the manga file pattern existed but the standardize path leaked it
    // three ways — the engine payload never carried it, and the client's filePattern shadowed the
    // config value (`filePattern || config.manga_file_naming_pattern` was always the former).
    it('sends the CONFIG manga pattern to the engine even when the client supplies a comic filePattern', async () => {
        mocks.engineFetchLong.mockResolvedValue({
            ok: true,
            json: async () => ({ filesRenamed: 1, foldersRenamed: 0, conflicts: 0, newPath: '/x' })
        });
        mocks.systemSettingFindMany.mockResolvedValue([
            { key: 'manga_file_naming_pattern', value: '{Series} - Chapter {Issue}' }
        ]);

        const req = new NextRequest('http://localhost/api/library/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                seriesIds: ['series_1'],
                folderPattern: '{Publisher}/{Series} ({Year})',
                filePattern: '{Series} #{Issue}'
            })
        });
        await POST(req);

        const body = JSON.parse(mocks.engineFetchLong.mock.calls[0][1].body);
        expect(body.file_pattern).toBe('{Series} #{Issue}');
        expect(body.manga_file_pattern).toBe('{Series} - Chapter {Issue}');
    });

    it('lets an explicit client mangaFilePattern win over the config value', async () => {
        mocks.engineFetchLong.mockResolvedValue({
            ok: true,
            json: async () => ({ filesRenamed: 1, foldersRenamed: 0, conflicts: 0, newPath: '/x' })
        });
        mocks.systemSettingFindMany.mockResolvedValue([
            { key: 'manga_file_naming_pattern', value: '{Series} - Chapter {Issue}' }
        ]);

        const req = new NextRequest('http://localhost/api/library/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                seriesIds: ['series_1'],
                folderPattern: '{Publisher}/{Series} ({Year})',
                filePattern: '{Series} #{Issue}',
                mangaFilePattern: '{Series} c{Issue}'
            })
        });
        await POST(req);

        const body = JSON.parse(mocks.engineFetchLong.mock.calls[0][1].body);
        expect(body.manga_file_pattern).toBe('{Series} c{Issue}');
    });

    // #244: Standardize pads by the issue_number_padding setting - the engine gets it, and the Node
    // fallback names with it.
    it('sends the padding setting to the engine', async () => {
        mocks.engineFetchLong.mockResolvedValue({ ok: true, json: async () => ({ filesRenamed: 1, foldersRenamed: 0, conflicts: 0, newPath: '/x' }) });
        mocks.systemSettingFindMany.mockResolvedValue([{ key: 'issue_number_padding', value: 'none' }]);
        await POST(new NextRequest('http://localhost/api/library/rename', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesIds: ['series_1'], folderPattern: '{Series}', filePattern: '{Series} #{Issue}' }),
        }));
        expect(JSON.parse(mocks.engineFetchLong.mock.calls.at(-1)![1].body).issue_padding).toBe('none');
    });

    it.each([
        { padding: 'none', filename: 'Batman #1.cbz' },
        { padding: '2', filename: 'Batman #01.cbz' },
    ])('pads the Node fallback filename by the setting ($padding)', async ({ padding, filename }) => {
        mocks.systemSettingFindMany.mockResolvedValue([{ key: 'issue_number_padding', value: padding }]);
        mocks.libraryFindMany.mockResolvedValue([{ id: 'lib_1', path: '/data/comics' }]);
        mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => !String(p).includes('#'));
        mocks.seriesFindMany.mockResolvedValue([{
            id: 'series_1', libraryId: 'lib_1', folderPath: '/data/comics/Batman',
            publisher: 'DC Comics', name: 'Batman', year: 2016, isManga: false, imprint: null,
        }]);
        mocks.issueFindMany.mockResolvedValue([{
            id: 'issue_1', seriesId: 'series_1', filePath: '/data/comics/Batman/Batman 1.cbz',
            number: '1', releaseDate: '2016-01-01',
        }]);
        const res = await POST(new NextRequest('http://localhost/api/library/rename', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesIds: ['series_1'], folderPattern: '{Series}', filePattern: '{Series} #{Issue}' }),
        }));
        expect(res.status).toBe(200);
        expect(mocks.fsMove).toHaveBeenCalledWith('/data/comics/Batman/Batman 1.cbz', path.join('/data/comics/Batman', filename));
    });

    it.each([
        { pattern: '{Series} --- #{Issue}', filename: 'Batman - - #001.cbz' },
        { pattern: '{Series} #{Issue} [{Imprint}]', filename: 'Batman #001.cbz' },
    ])('cleans the Node fallback filename once before adding the extension: $pattern', async ({ pattern, filename }) => {
        mocks.libraryFindMany.mockResolvedValue([{ id: 'lib_1', path: '/data/comics' }]);
        mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => !String(p).includes('#001'));
        mocks.seriesFindMany.mockResolvedValue([{
            id: 'series_1', libraryId: 'lib_1', folderPath: '/data/comics/Batman',
            publisher: 'DC Comics', name: 'Batman', year: 2016, isManga: false, imprint: null,
        }]);
        mocks.issueFindMany.mockResolvedValue([{
            id: 'issue_1', seriesId: 'series_1', filePath: '/data/comics/Batman/Batman 1.cbz',
            number: '1', releaseDate: '2016-01-01',
        }]);
        const res = await POST(new NextRequest('http://localhost/api/library/rename', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesIds: ['series_1'], folderPattern: '{Series}', filePattern: pattern }),
        }));
        expect(res.status).toBe(200);
        expect(mocks.fsMove).toHaveBeenCalledWith(
            '/data/comics/Batman/Batman 1.cbz', path.join('/data/comics/Batman', filename),
        );
    });

    it('should physically move and rename files based on pattern matching', async () => {
        mocks.libraryFindMany.mockResolvedValue([{ id: 'lib_1', path: '/data/comics' }]);
        mocks.systemSettingFindMany.mockResolvedValue([]); 
        
        // CRITICAL FIX: Make the mock smart. Source folders exist, target files do not.
        mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => {
            if (!p) return false;
            // Our test target name will be "Batman #001.cbz". We must tell the route this DOES NOT exist yet.
            if (p.toString().includes('#001')) return false; 
            return true; // The source folders and messy files DO exist
        });

        mocks.seriesFindMany.mockResolvedValue([{
            id: 'series_1',
            libraryId: 'lib_1',
            folderPath: '/data/comics/messy_folder',
            publisher: 'DC Comics',
            name: 'Batman',
            year: 2016,
            isManga: false
        }]);

        mocks.issueFindMany.mockResolvedValue([{
            id: 'issue_1',
            seriesId: 'series_1',
            filePath: '/data/comics/messy_folder/Batman 1.cbz',
            number: '1',
            releaseDate: '2016-01-01'
        }]);

        const req = new NextRequest('http://localhost/api/library/rename', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                seriesIds: ['series_1'],
                folderPattern: '{Publisher}/{Series} ({Year})',
                filePattern: '{Series} #{Issue}'
            })
        });

        const res = await POST(req);
        const data = await res.json();

        expect(data.success).toBe(true);
        expect(data.filesRenamed).toBe(1); // Now this will successfully pass!

        // The fix relocates files INDIVIDUALLY into the standardized folder — never a destructive
        // folder-level move with overwrite (which deleted any files already in the target).
        expect(mocks.fsMove).toHaveBeenCalledWith(
            '/data/comics/messy_folder/Batman 1.cbz',
            expect.stringContaining(path.normalize('Batman #001.cbz'))
        );
        // Regression guard: it must NOT move the whole series directory (the data-loss path).
        expect(mocks.fsMove).not.toHaveBeenCalledWith(
            '/data/comics/messy_folder',
            expect.anything(),
            expect.anything()
        );

        expect(mocks.issueUpdate).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                filePath: expect.stringContaining('Batman #001.cbz')
            })
        }));
    });

    // #286: Standardize moved the issues and left series.json and the cover behind, so the old folder
    // wasn't empty and stayed beside the new one. Omnibus' own companions go with the issues now
    // (never over one the new folder has), the user's files stay, and the cover URL follows the cover.
    describe('series.json and the cover go with the issues (#286)', () => {
        const OLD = '/data/comics/Unknown/Batman (2099)';
        const TARGET = path.join('/data/comics', 'DC Comics', 'Batman (2016)');
        const run = async (coverUrl: string | null) => {
            mocks.seriesFindMany.mockResolvedValue([{
                id: 'series_1', libraryId: 'lib_1', folderPath: OLD,
                publisher: 'DC Comics', name: 'Batman', year: 2016, isManga: false, coverUrl,
            }]);
            const res = await POST(new NextRequest('http://localhost/api/library/rename', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seriesIds: ['series_1'], folderPattern: '{Publisher}/{Series} ({Year})', filePattern: '{Series} #{Issue}' }),
            }));
            expect(res.status).toBe(200);
        };
        beforeEach(() => {
            mocks.libraryFindMany.mockResolvedValue([{ id: 'lib_1', path: '/data/comics' }]);
            mocks.issueFindMany.mockResolvedValue([{
                id: 'issue_1', seriesId: 'series_1', filePath: `${OLD}/Batman 1.cbz`, number: '1', releaseDate: '2016-01-01',
            }]);
            mocks.fsReaddirSync.mockReturnValue(['Batman 1.cbz', 'series.json', 'Cover.JPG', 'notes.txt']);
            mocks.fsMove.mockClear();
            mocks.seriesUpdate.mockClear();
        });

        it('moves series.json and the cover into the new folder, and the cover URL follows the cover', async () => {
            mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => !String(p).startsWith(TARGET));
            const oldCover = path.join(OLD, 'Cover.JPG');
            await run(`/api/library/cover?path=${encodeURIComponent(oldCover)}&v=7`);

            expect(mocks.fsMove).toHaveBeenCalledWith(path.join(OLD, 'series.json'), path.join(TARGET, 'series.json'));
            expect(mocks.fsMove).toHaveBeenCalledWith(oldCover, path.join(TARGET, 'Cover.JPG'));
            expect(mocks.fsMove.mock.calls.some((c: any[]) => String(c[0]).endsWith('notes.txt'))).toBe(false);
            const withCover = mocks.seriesUpdate.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.coverUrl);
            expect(withCover?.coverUrl).toBe(`/api/library/cover?path=${encodeURIComponent(path.join(TARGET, 'Cover.JPG'))}&v=7`);
        });

        it('never moves a companion over one the new folder already has, and leaves a cover URL elsewhere alone', async () => {
            mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) =>
                String(p) === path.join(TARGET, 'series.json') || !String(p).startsWith(TARGET));
            await run('https://comicvine.example/cover.jpg');

            expect(mocks.fsMove.mock.calls.some((c: any[]) => c[0] === path.join(OLD, 'series.json'))).toBe(false);
            expect(mocks.fsMove).toHaveBeenCalledWith(path.join(OLD, 'Cover.JPG'), path.join(TARGET, 'Cover.JPG'));
            expect(mocks.seriesUpdate.mock.calls.some((c: any[]) => 'coverUrl' in c[0].data)).toBe(false);
        });

        it('moves nothing besides the issues when the folder stays the same', async () => {
            mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => !String(p).includes('#001'));
            mocks.seriesFindMany.mockResolvedValue([{
                id: 'series_1', libraryId: 'lib_1', folderPath: TARGET,
                publisher: 'DC Comics', name: 'Batman', year: 2016, isManga: false, coverUrl: null,
            }]);
            mocks.issueFindMany.mockResolvedValue([{
                id: 'issue_1', seriesId: 'series_1', filePath: path.join(TARGET, 'Batman 1.cbz'), number: '1', releaseDate: '2016-01-01',
            }]);
            await POST(new NextRequest('http://localhost/api/library/rename', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seriesIds: ['series_1'], folderPattern: '{Publisher}/{Series} ({Year})', filePattern: '{Series} #{Issue}' }),
            }));
            expect(mocks.fsMove.mock.calls.map((c: any[]) => path.basename(String(c[0])))).toEqual(['Batman 1.cbz']);
        });
    });

    // A LOCAL collected edition's files are claimed by NAME alone (no provider id to fall back on),
    // so the local loop must name its books after the edition — "Batman Compendium Vol. 001" — while
    // a provider-backed trade in the same series still takes the series name.
    it('names a LOCAL collected edition\'s books after the edition, and a provider trade after the series', async () => {
        mocks.libraryFindMany.mockResolvedValue([{ id: 'lib_1', path: '/data/comics' }]);
        mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => {
            if (!p) return false;
            // Targets do not exist yet; the source folder and its files do.
            if (/Vol\. 00\d|#00\d/.test(p.toString())) return false;
            return true;
        });
        mocks.seriesFindMany.mockResolvedValue([{
            id: 'series_1', libraryId: 'lib_1', folderPath: '/data/comics/DC Comics/Batman (2016)',
            publisher: 'DC Comics', name: 'Batman', year: 2016, isManga: false,
        }]);
        mocks.issueFindMany.mockResolvedValue([
            {
                id: 'local_book', seriesId: 'series_1', number: '1', name: 'Vol. 1', releaseDate: null,
                filePath: '/data/comics/DC Comics/Batman (2016)/Batman Compendium 01.cbz',
                attachedVolume: { kind: 'COLLECTED', metadataSource: 'LOCAL', name: 'Batman Compendium', seriesId: 'series_1' },
            },
            {
                id: 'cv_book', seriesId: 'series_1', number: '2', name: 'Vol. 2: City of Owls', releaseDate: '2016-06-01',
                filePath: '/data/comics/DC Comics/Batman (2016)/Batman TPB 02.cbz',
                attachedVolume: { kind: 'COLLECTED', metadataSource: 'COMICVINE', name: 'Batman', seriesId: 'series_1' },
            },
            {
                id: 'issue_3', seriesId: 'series_1', number: '3', name: 'Batman #3', releaseDate: '2016-03-01',
                filePath: '/data/comics/DC Comics/Batman (2016)/Batman 3.cbz', attachedVolume: null,
            },
        ]);

        const req = new NextRequest('http://localhost/api/library/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                seriesIds: ['series_1'],
                folderPattern: '{Publisher}/{Series} ({Year})',
                filePattern: '{Series} #{Issue}',
            }),
        });
        const data = await (await POST(req)).json();
        expect(data).toMatchObject({ success: true, filesRenamed: 3, conflicts: 0 });

        // The route has to ask for what the rule needs: the attachment's source and name.
        expect(mocks.issueFindMany).toHaveBeenCalledWith(expect.objectContaining({
            include: { attachedVolume: { select: expect.objectContaining({ kind: true, metadataSource: true, name: true, seriesId: true }) } },
        }));
        const targets = mocks.fsMove.mock.calls.map(c => path.basename(c[1]));
        expect(targets).toContain('Batman Compendium Vol. 001 (2016).cbz');
        expect(targets).toContain('Batman Vol. 002 (2016).cbz');
        expect(targets).toContain('Batman #003.cbz');
        expect(targets).not.toContain('Batman Vol. 001 (2016).cbz');
    });

    // #255: the local loop names a Special after its own volume, in the fixed Special pattern —
    // beside the run's same number, whatever the series template says.
    it("names a Special after its own volume beside the run's same number", async () => {
        mocks.libraryFindMany.mockResolvedValue([{ id: 'lib_1', path: '/data/comics' }]);
        mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => {
            if (!p) return false;
            if (/#001|- 001/.test(p.toString())) return false;
            return true;
        });
        mocks.seriesFindMany.mockResolvedValue([{
            id: 'series_1', libraryId: 'lib_1', folderPath: '/data/comics/DC Comics/Batman (2016)',
            publisher: 'DC Comics', name: 'Batman', year: 2016, isManga: false,
        }]);
        mocks.issueFindMany.mockResolvedValue([
            {
                id: 'sp1', seriesId: 'series_1', number: '1', name: 'A History of Arkham', releaseDate: '2026-01-14',
                filePath: '/data/comics/DC Comics/Batman (2016)/Ark-M 01.cbz',
                attachedVolume: { kind: 'SPECIAL', metadataSource: 'COMICVINE', name: 'Batman: Ark-M', seriesId: 'series_1' },
            },
            {
                id: 'issue_1', seriesId: 'series_1', number: '1', name: null, releaseDate: '2016-06-15',
                filePath: '/data/comics/DC Comics/Batman (2016)/Batman 1.cbz', attachedVolume: null,
            },
        ]);

        const req = new NextRequest('http://localhost/api/library/rename', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesIds: ['series_1'], folderPattern: '{Publisher}/{Series} ({Year})', filePattern: '{Series} - {Issue}' }),
        });
        const data = await (await POST(req)).json();
        expect(data).toMatchObject({ success: true, filesRenamed: 2, conflicts: 0 });
        const targets = mocks.fsMove.mock.calls.map(c => path.basename(c[1]));
        expect(targets).toEqual(expect.arrayContaining(['Batman Ark-M #001 (2026).cbz', 'Batman - 001.cbz']));
    });

    // #239: a collected volume kept as its own series ("Leave it as its own series") is Standardized
    // from its OWN page: its books take the collected pattern in its own folder, under its own name
    // and year, and each book keeps its own year. A row carrying ANOTHER series' attachment id (what
    // the child's sync once adopted) is named by this series' rules, never by that foreign lane.
    describe('a volume kept as its own series (#239)', () => {
        const child = {
            id: 'child', libraryId: 'lib_1', folderPath: '/data/comics/DC Comics/Absolute Batman (2025)',
            publisher: 'DC Comics', name: 'Absolute Batman', year: 2025, isManga: false,
            metadataSource: 'COMICVINE', metadataId: '167340',
        };
        const books = [
            {
                id: 'c1', seriesId: 'child', number: '1', name: 'The Zoo', releaseDate: '2025-03-25',
                filePath: '/data/comics/DC Comics/Absolute Batman (2025)/Absolute Batman #01.cbz', attachedVolume: null,
            },
            {
                id: 'c2', seriesId: 'child', number: '2', name: 'Abomination', releaseDate: '2026-01-20',
                filePath: '/data/comics/DC Comics/Absolute Batman (2025)/Absolute Batman #02.cbz',
                attachedVolume: { kind: 'COLLECTED', metadataSource: 'COMICVINE', name: 'Absolute Batman', seriesId: 'parent' },
            },
        ];
        const run = async () => {
            mocks.libraryFindMany.mockResolvedValue([{ id: 'lib_1', path: '/data/comics' }]);
            mocks.fsExistsSync.mockImplementation((p: string | Buffer | URL) => !!p && !/Vol\. 00\d|#00\d/.test(p.toString()));
            mocks.seriesFindMany.mockResolvedValue([child]);
            mocks.issueFindMany.mockResolvedValue(books);
            const req = new NextRequest('http://localhost/api/library/rename', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seriesIds: ['child'], folderPattern: '{Publisher}/{Series} ({Year})', filePattern: '{Series} #{Issue}' }),
            });
            return (await POST(req)).json();
        };

        beforeEach(() => { mocks.fsMove.mockClear(); });

        it('names its books as collected editions in its own folder', async () => {
            mocks.attachedVolumeFindMany.mockResolvedValue([{ kind: 'COLLECTED' }]);
            const data = await run();
            expect(data).toMatchObject({ success: true, filesRenamed: 2, conflicts: 0 });
            expect(mocks.attachedVolumeFindMany).toHaveBeenCalledWith(expect.objectContaining({
                where: { retained: true, metadataSource: 'COMICVINE', volumeId: '167340', seriesId: { not: 'child' } },
            }));
            const targets = mocks.fsMove.mock.calls.map(c => c[1].toString().replace(/\\/g, '/'));
            expect(targets).toEqual([
                '/data/comics/DC Comics/Absolute Batman (2025)/Absolute Batman Vol. 001 (2025).cbz',
                '/data/comics/DC Comics/Absolute Batman (2025)/Absolute Batman Vol. 002 (2026).cbz',
            ]);
        });

        it('keeps the plain pattern when nothing keeps it, whatever a stray attachment id says', async () => {
            const data = await run();
            expect(data).toMatchObject({ success: true, filesRenamed: 2 });
            const targets = mocks.fsMove.mock.calls.map(c => path.basename(c[1]));
            expect(targets).toEqual(['Absolute Batman #001.cbz', 'Absolute Batman #002.cbz']);
        });
    });
});
