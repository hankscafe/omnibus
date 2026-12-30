// __tests__/api/series-update-lock.test.ts
//
// Issue #194 (f), series side: the metadata editor always sends lockMetadata, and the update
// route used to stamp hasCustomMetadata AND queue a WHOLE-SERIES ComicInfo embed on every save —
// including a zero-change one. These tests pin the new contract: a no-op save writes nothing
// (no lock, no embed, changed:false), the lock engages only when a narrative field genuinely
// changed, identity-only edits never lock, and { clearCustomMetadata: true } removes the lock.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    seriesFindFirst: vi.fn(),
    seriesUpdate: vi.fn(),
    seriesUpsert: vi.fn(),
    libraryFindMany: vi.fn(),
    settingFindMany: vi.fn(),
    settingFindUnique: vi.fn(),
    issueFindMany: vi.fn(),
    transaction: vi.fn(),
    queueAdd: vi.fn(),
    getServerSession: vi.fn(),
    audit: vi.fn(),
    log: vi.fn(),
    fsExistsSync: vi.fn(),
    safeRelocateFolder: vi.fn(),
    setAdminMangaVerdict: vi.fn(),
}));
vi.mock('@/lib/manga-verdict', () => ({
    mangaVerdictKey: (source: string, id: string) => ({ metadataSource: source, volumeId: String(id) }),
    setAdminMangaVerdict: mocks.setAdminMangaVerdict,
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        series: { findFirst: mocks.seriesFindFirst, findMany: vi.fn(async () => []), update: mocks.seriesUpdate, upsert: mocks.seriesUpsert },
        library: { findMany: mocks.libraryFindMany },
        systemSetting: { findMany: mocks.settingFindMany, findUnique: mocks.settingFindUnique },
        issue: { findMany: mocks.issueFindMany },
        $transaction: mocks.transaction,
    }
}));
vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));
vi.mock('@/lib/queue', () => ({ omnibusQueue: { add: mocks.queueAdd } }));
vi.mock('@/lib/utils/safe-fs', () => ({ safeRelocateFolder: mocks.safeRelocateFolder }));
vi.mock('fs-extra', () => ({
    existsSync: mocks.fsExistsSync,
    default: { existsSync: mocks.fsExistsSync },
}));

import { POST } from '@/app/api/library/update/route';
import { COMIC_INFO_DEFAULT_KEYS } from '@/lib/utils/comicinfo-fields';
import { auditLog } from '../helpers/setup-global';
import { makePostJson } from '../helpers/request';
import { applySeriesEdit } from '@/lib/series-edit';

const PATH = '/lib/DC/Batman (2020)';

// A series whose stored state exactly matches what the editor round-trips for a no-op save.
const record = () => ({
    id: 'S1', name: 'Batman', year: 2020, publisher: 'DC', folderPath: PATH,
    monitored: true, isManga: false, metadataId: '111', cvId: 111, metronId: null,
    metadataSource: 'COMICVINE', libraryId: 'L1', status: 'Ongoing', bookType: null,
    seriesGroup: null, description: 'stored description', universe: null, hasCustomMetadata: false,
});

// The editor's series payload: identity echoed verbatim + the narrative trio + the always-on lock.
const editorBody = (overrides: Record<string, any> = {}) => ({
    currentPath: PATH, name: 'Batman', year: 2020, publisher: 'DC',
    status: 'Ongoing', bookType: null, monitored: true, isManga: false,
    description: 'stored description', universe: '', seriesGroup: '',
    lockMetadata: true, writeToFile: true,
    ...overrides,
});

const req = makePostJson('http://localhost/api/library/update');

beforeEach(() => {
    mocks.getServerSession.mockResolvedValue({ user: { id: 'admin1', role: 'ADMIN' } });
    mocks.libraryFindMany.mockResolvedValue([{ id: 'L1', path: '/lib', isDefault: true, isManga: false }]);
    mocks.settingFindMany.mockResolvedValue([]); // default folder pattern
    mocks.settingFindUnique.mockResolvedValue(null);
    mocks.seriesFindFirst.mockResolvedValue(record());
    mocks.seriesUpdate.mockResolvedValue({});
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.fsExistsSync.mockReturnValue(true);
    mocks.safeRelocateFolder.mockResolvedValue({ conflicts: 0 });
    mocks.transaction.mockResolvedValue([]);
});

describe('POST /api/library/update — no-op saves are inert (issue #194 (f), series)', () => {
    it('a zero-change editor save writes nothing: no update, no lock, no whole-series embed', async () => {
        const res = await POST(req(editorBody()));
        const json = await res.json();

        expect(res.status).toBe(200);
        expect(json.changed).toBe(false);
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
        expect(mocks.queueAdd).not.toHaveBeenCalled();
        expect(auditLog).toHaveBeenCalledWith('UPDATE_SERIES_METADATA',
            expect.objectContaining({ changed: false }), 'admin1');
    });

    it('a narrative change with lockMetadata engages the lock and queues the embed', async () => {
        const res = await POST(req(editorBody({ description: 'my curated synopsis' })));
        const json = await res.json();

        expect(json.changed).toBe(true);
        const data = mocks.seriesUpdate.mock.calls[0][0].data;
        expect(data.description).toBe('my curated synopsis');
        expect(data.hasCustomMetadata).toBe(true);
        expect(mocks.queueAdd).toHaveBeenCalledTimes(1);
    });

    it('#199: a ComicInfo-default change engages the lock and persists converted values', async () => {
        const res = await POST(req(editorBody({
            writer: 'A. Writer, B. Writer', imprint: 'Vertigo', blackAndWhite: true, communityRating: '7',
        })));
        const json = await res.json();

        expect(json.changed).toBe(true);
        const data = mocks.seriesUpdate.mock.calls[0][0].data;
        expect(data.writers).toBe(JSON.stringify(['A. Writer', 'B. Writer']));
        expect(data.imprint).toBe('Vertigo');
        expect(data.blackAndWhite).toBe(true);
        expect(data.communityRating).toBe(5); // clamped
        expect(data.hasCustomMetadata).toBe(true);
        expect(mocks.queueAdd).toHaveBeenCalledTimes(1);
    });

    it('#199: the editor sending every field EMPTY over an unset record is still a no-op', async () => {
        // The series editor sends all ~28 keys unconditionally ("" = clear) plus blackAndWhite:false.
        // Over a record that never had them set, that must not count as a change — or every plain
        // description-only save would lock the series and rewrite every archive.
        const empties = Object.fromEntries(COMIC_INFO_DEFAULT_KEYS.map(k => [k, '']));
        const res = await POST(req(editorBody({ ...empties, blackAndWhite: false })));
        const json = await res.json();

        expect(json.changed).toBe(false);
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
        expect(mocks.queueAdd).not.toHaveBeenCalled();
    });

    it.each(['', '   '])('#199: clearing a stored ComicInfo default (%j) counts as a change and stores null', async (blank) => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), imprint: 'Vertigo' });
        const res = await POST(req(editorBody({ imprint: blank })));
        const json = await res.json();

        expect(json.changed).toBe(true);
        expect(mocks.seriesUpdate.mock.calls[0][0].data.imprint).toBeNull();
    });

    it('an identity-only change never locks (year corrected, narrative untouched)', async () => {
        const res = await POST(req(editorBody({ year: 2021 })));
        const json = await res.json();

        expect(json.changed).toBe(true);
        const data = mocks.seriesUpdate.mock.calls[0][0].data;
        expect(data.year).toBe(2021);
        expect('hasCustomMetadata' in data).toBe(false);
    });

    it('a narrative change WITHOUT lockMetadata (other callers) never locks', async () => {
        const res = await POST(req(editorBody({ description: 'changed', lockMetadata: undefined })));
        expect((await res.json()).changed).toBe(true);
        const data = mocks.seriesUpdate.mock.calls[0][0].data;
        expect('hasCustomMetadata' in data).toBe(false);
    });

    it('clearCustomMetadata unlocks the series, audits, and touches nothing else', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), hasCustomMetadata: true });
        const res = await POST(req({ currentPath: PATH, clearCustomMetadata: true }));
        const json = await res.json();

        expect(res.status).toBe(200);
        expect(json.unlocked).toBe(true);
        expect(mocks.seriesUpdate).toHaveBeenCalledWith({
            where: { id: 'S1' },
            data: { hasCustomMetadata: false },
        });
        expect(mocks.queueAdd).not.toHaveBeenCalled();
        expect(auditLog).toHaveBeenCalledWith('RESTORE_SERIES_DEFAULTS',
            expect.objectContaining({ seriesName: 'Batman' }), 'admin1');
    });

    it('is admin-only', async () => {
        mocks.getServerSession.mockResolvedValue({ user: { id: 'u', role: 'USER' } });
        const res = await POST(req(editorBody()));
        expect(res.status).toBe(403);
    });
});

// The library a series lives in, and what a save leaves out. The route used to pick the target
// library from isManga + the default library alone, so any save of a series in a second comics
// library moved its folder into the default one - even a save that changed nothing. And it wrote
// name/year/publisher/monitored/isManga unconditionally, so a body without them blanked them
// ("Unknown Series", this year, no publisher) and moved the folder to match.
describe('POST /api/library/update — the series\' own library, and fields a save leaves out', () => {
    const PATH2 = '/lib2/DC/Batman (2020)';
    const comics = { id: 'L1', path: '/lib', isDefault: true, isManga: false };
    const second = { id: 'L2', path: '/lib2', isDefault: false, isManga: false };
    const manga = { id: 'L3', path: '/manga', isDefault: true, isManga: true };
    const saved = () => mocks.seriesUpdate.mock.calls[0][0].data;

    beforeEach(() => {
        mocks.libraryFindMany.mockResolvedValue([comics, second, manga]);
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), folderPath: PATH2, libraryId: 'L2' });
    });

    it('a save that changes nothing leaves a series in its second library alone', async () => {
        const res = await POST(req(editorBody({ currentPath: PATH2 })));

        expect((await res.json()).changed).toBe(false);
        expect(mocks.safeRelocateFolder).not.toHaveBeenCalled();
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
    });

    it('a year change renames the folder inside the series\' own library', async () => {
        const res = await POST(req(editorBody({ currentPath: PATH2, year: 2021 })));
        const json = await res.json();

        expect(json.newPath).toBe('/lib2/DC/Batman (2021)');
        expect(mocks.safeRelocateFolder).toHaveBeenCalledWith(PATH2, '/lib2/DC/Batman (2021)', '/lib2');
        expect(saved()).toMatchObject({ libraryId: 'L2', folderPath: '/lib2/DC/Batman (2021)' });
    });

    it('a series with no library recorded stays in the library whose folder holds it', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), folderPath: PATH2, libraryId: null });
        const res = await POST(req(editorBody({ currentPath: PATH2, year: 2021 })));

        expect((await res.json()).newPath).toBe('/lib2/DC/Batman (2021)');
        expect(saved().libraryId).toBe('L2');
    });

    it('a series whose folder is outside every library keeps the library recorded on it', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), folderPath: '/old/Batman', libraryId: 'L2' });
        const res = await POST(req(editorBody({ currentPath: '/old/Batman' })));

        expect((await res.json()).newPath).toBe('/lib2/DC/Batman (2020)');
        expect(saved().libraryId).toBe('L2');
    });

    it('a manga series saved without the flag stays manga, in its manga library', async () => {
        const PATH3 = '/manga/DC/Batman (2020)';
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), folderPath: PATH3, libraryId: 'L3', isManga: true });
        const res = await POST(req({ currentPath: PATH3, year: 2021 }));

        expect((await res.json()).newPath).toBe('/manga/DC/Batman (2021)');
        expect(saved()).toMatchObject({ isManga: true, libraryId: 'L3' });
    });

    it('marking it manga moves it to the default manga library, as before', async () => {
        mocks.libraryFindMany.mockResolvedValue([comics, second, { id: 'L5', path: '/manga-extra', isDefault: false, isManga: true }, manga]);
        const res = await POST(req(editorBody({ currentPath: PATH2, isManga: true })));

        expect((await res.json()).newPath).toBe('/manga/DC/Batman (2020)');
        expect(saved()).toMatchObject({ libraryId: 'L3', isManga: true });
    });

    it('marking it manga with no manga library keeps it where it is', async () => {
        mocks.libraryFindMany.mockResolvedValue([comics, second]);
        const res = await POST(req(editorBody({ currentPath: PATH2, isManga: true })));

        expect((await res.json()).newPath).toBe(PATH2);
        expect(mocks.safeRelocateFolder).not.toHaveBeenCalled();
        expect(saved()).toMatchObject({ libraryId: 'L2', isManga: true });
    });

    it('a manga series already in a manga library stays there when marked manga', async () => {
        const PATH3 = '/manga2/DC/Batman (2020)';
        mocks.libraryFindMany.mockResolvedValue([comics, manga, { id: 'L4', path: '/manga2', isDefault: false, isManga: true }]);
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), folderPath: PATH3, libraryId: 'L4', isManga: false });
        const res = await POST(req(editorBody({ currentPath: PATH3, isManga: true })));

        expect((await res.json()).newPath).toBe(PATH3);
        expect(saved()).toMatchObject({ libraryId: 'L4', isManga: true });
    });

    it('a body with only a year keeps the stored name, publisher and flags', async () => {
        mocks.libraryFindMany.mockResolvedValue([comics]);
        mocks.seriesFindFirst.mockResolvedValue(record());
        const res = await POST(req({ currentPath: PATH, year: 2021 }));

        expect((await res.json()).newPath).toBe('/lib/DC/Batman (2021)');
        expect(saved()).toMatchObject({
            name: 'Batman', year: 2021, publisher: 'DC', monitored: true, isManga: false, libraryId: 'L1',
        });
    });

    it('a body that repeats only the stored year changes nothing', async () => {
        mocks.libraryFindMany.mockResolvedValue([comics]);
        mocks.seriesFindFirst.mockResolvedValue(record());
        const res = await POST(req({ currentPath: PATH, year: 2020 }));

        expect((await res.json()).changed).toBe(false);
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
    });

    it('a description-only body changes the description and nothing else', async () => {
        mocks.libraryFindMany.mockResolvedValue([comics]);
        mocks.seriesFindFirst.mockResolvedValue(record());
        const res = await POST(req({ currentPath: PATH, description: 'new words', lockMetadata: true }));

        expect((await res.json()).newPath).toBe(PATH);
        expect(mocks.safeRelocateFolder).not.toHaveBeenCalled();
        expect(saved()).toMatchObject({
            name: 'Batman', year: 2020, publisher: 'DC', monitored: true, isManga: false,
            description: 'new words', hasCustomMetadata: true,
        });
    });

    it('a blank name or year keeps the stored one; false flags and a cleared publisher are written', async () => {
        mocks.libraryFindMany.mockResolvedValue([comics]);
        mocks.seriesFindFirst.mockResolvedValue(record());
        const res = await POST(req(editorBody({ name: '  ', year: '', publisher: '', monitored: false })));

        expect((await res.json()).newPath).toBe('/lib/Other/Batman (2020)');
        expect(saved()).toMatchObject({ name: 'Batman', year: 2020, publisher: null, monitored: false });
    });
});

// The Print follow-up: the Edit Info dialog sent 'Print' on every save and the route wrote it, so a
// save made for anything else classified an unclassified series as Print - for good, since nothing
// automatic replaced it. A bookType sent is now the admin's choice; none sent leaves it alone.
describe('POST /api/library/update — the book type is the admin\'s choice (Print follow-up)', () => {
    const { bookType: _omitted, ...withoutBookType } = editorBody();
    const saved = () => mocks.seriesUpdate.mock.calls[0][0].data;

    it('a save for something else leaves a detected Print alone', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), bookType: 'Print', bookTypeSource: null });
        const res = await POST(req({ ...withoutBookType, year: 2021 }));

        expect((await res.json()).changed).toBe(true);
        expect('bookType' in saved()).toBe(false);
        expect('bookTypeSource' in saved()).toBe(false);
    });

    it('a chosen type is written and recorded as the admin\'s', async () => {
        const res = await POST(req(editorBody({ bookType: 'TPB' })));

        expect((await res.json()).changed).toBe(true);
        expect(saved()).toMatchObject({ bookType: 'TPB', bookTypeSource: 'ADMIN' });
    });

    it('choosing the Print something else put there makes it the admin\'s', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), bookType: 'Print', bookTypeSource: 'SERIES_JSON' });
        const res = await POST(req(editorBody({ bookType: 'Print' })));

        expect((await res.json()).changed).toBe(true);
        expect(saved()).toMatchObject({ bookType: 'Print', bookTypeSource: 'ADMIN' });
    });

    it('sending back the admin\'s own type is a no-op', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), bookType: 'TPB', bookTypeSource: 'ADMIN' });
        const res = await POST(req(editorBody({ bookType: 'TPB' })));

        expect((await res.json()).changed).toBe(false);
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
    });

    it('null (the dialog\'s Automatic) hands the type back to the files and Metron', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), bookType: 'TPB', bookTypeSource: 'ADMIN' });
        const res = await POST(req(editorBody({ bookType: null })));

        expect((await res.json()).changed).toBe(true);
        expect(saved()).toMatchObject({ bookType: null, bookTypeSource: null });
    });

    it('a value that is no book type is ignored', async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), bookType: 'Print', bookTypeSource: null });
        const res = await POST(req(editorBody({ bookType: 'Standard', year: 2021 })));

        expect((await res.json()).changed).toBe(true);
        expect('bookType' in saved()).toBe(false);
    });
});

// beta.036: the series dialog's Manga Type (src/lib/manga-type.ts), handled like Book Type.
const fillMocks = vi.hoisted(() => ({ queueMangaTypeFill: vi.fn() }));
vi.mock('@/lib/manga-type-fill', () => ({ queueMangaTypeFill: fillMocks.queueMangaTypeFill }));

describe('Manga type (beta.036)', () => {
    const manga = (over: Record<string, unknown> = {}) => ({ ...record(), isManga: true, mangaType: null, mangaTypeSource: null, ...over });
    const body = (over: Record<string, unknown> = {}) => editorBody({ isManga: true, ...over });
    const saved = () => mocks.seriesUpdate.mock.calls[0][0].data;

    beforeEach(() => {
        fillMocks.queueMangaTypeFill.mockReset().mockResolvedValue(undefined);
        mocks.queueAdd.mockClear();
        mocks.seriesUpdate.mockClear();
        mocks.safeRelocateFolder.mockClear();
    });

    it("writes a chosen type as the admin's, counts it as a change and re-embeds the files - without moving the series", async () => {
        mocks.seriesFindFirst.mockResolvedValue(manga({ mangaType: 'MANHWA', mangaTypeSource: 'ANILIST' }));

        const res = await POST(req(body({ mangaType: 'OEL' })));

        expect((await res.json()).changed).toBe(true);
        expect(saved()).toMatchObject({ mangaType: 'OEL', mangaTypeSource: 'ADMIN', libraryId: 'L1', isManga: true, folderPath: PATH });
        expect(mocks.safeRelocateFolder).not.toHaveBeenCalled();
        expect(mocks.queueAdd).toHaveBeenCalledWith('EMBED_METADATA', expect.objectContaining({ seriesId: 'S1' }), expect.anything());
        expect(fillMocks.queueMangaTypeFill).not.toHaveBeenCalled();
    });

    it("makes a detected type the admin's when it is chosen", async () => {
        mocks.seriesFindFirst.mockResolvedValue(manga({ mangaType: 'MANHWA', mangaTypeSource: 'ANILIST' }));

        await POST(req(body({ mangaType: 'MANHWA' })));

        expect(saved()).toMatchObject({ mangaType: 'MANHWA', mangaTypeSource: 'ADMIN' });
    });

    it('hands the type back for Automatic and asks again now', async () => {
        mocks.seriesFindFirst.mockResolvedValue(manga({ mangaType: 'MANHWA', mangaTypeSource: 'ADMIN' }));

        await POST(req(body({ mangaType: null })));

        expect(saved()).toMatchObject({ mangaType: null, mangaTypeSource: null });
        expect(fillMocks.queueMangaTypeFill).toHaveBeenCalledTimes(1);
    });

    it('leaves the type alone on a save that sends none, the same one, or one it does not know', async () => {
        for (const sent of [{}, { mangaType: 'MANHWA' }, { mangaType: 'WEBTOON' }]) {
            mocks.seriesFindFirst.mockResolvedValue(manga({ mangaType: 'MANHWA', mangaTypeSource: 'ADMIN' }));
            const res = await POST(req(body(sent)));
            expect((await res.json()).changed).toBe(false);
        }
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
        expect(fillMocks.queueMangaTypeFill).not.toHaveBeenCalled();
    });
});

// beta.043: the manga flag becomes the admin's (isMangaSource ADMIN, which detection and library placement
// never replace) when the dialog changes it, and the series' volume gets an admin verdict. The dialogs
// always send the flag, so a save that leaves it alone claims nothing and stays inert. The bulk action
// claims it even when unchanged - and then writes only the claim.
describe('POST /api/library/update - the manga flag becomes the admin\'s (beta.043)', () => {
    beforeEach(() => {
        mocks.setAdminMangaVerdict.mockReset().mockResolvedValue(undefined);
        mocks.queueAdd.mockReset().mockResolvedValue({});
        mocks.seriesUpdate.mockClear();
        mocks.libraryFindMany.mockResolvedValue([
            { id: 'L1', path: '/lib', isDefault: true, isManga: false },
            { id: 'LM', path: '/manga', isDefault: true, isManga: true },
        ]);
    });

    it("a changed flag is the admin's, keeps an admin verdict, and moves like before", async () => {
        const res = await POST(req(editorBody({ isManga: true })));

        expect((await res.json()).changed).toBe(true);
        const data = mocks.seriesUpdate.mock.calls[0][0].data;
        expect(data).toMatchObject({ isManga: true, isMangaSource: 'ADMIN', libraryId: 'LM' });
        expect(mocks.setAdminMangaVerdict).toHaveBeenCalledWith({ metadataSource: 'COMICVINE', volumeId: '111' }, true);
    });

    it('a save that leaves the flag alone claims nothing and stays inert', async () => {
        const res = await POST(req(editorBody()));

        expect((await res.json()).changed).toBe(false);
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
        expect(mocks.setAdminMangaVerdict).not.toHaveBeenCalled();
    });

    it('another change without touching the flag never claims it', async () => {
        await POST(req(editorBody({ name: 'Batman Returns' })));
        expect(mocks.seriesUpdate.mock.calls[0][0].data).not.toHaveProperty('isMangaSource');
        expect(mocks.setAdminMangaVerdict).not.toHaveBeenCalled();
    });

    it('the bulk action claims an unchanged flag - only the claim is written, nothing moved or embedded', async () => {
        const res = await applySeriesEdit({ currentPath: PATH, isManga: false }, 'admin1', { claimMangaFlag: true });

        expect((await res.json()).changed).toBe(true);
        expect(mocks.seriesUpdate).toHaveBeenCalledTimes(1);
        expect(mocks.seriesUpdate).toHaveBeenCalledWith({ where: { id: 'S1' }, data: { isMangaSource: 'ADMIN' } });
        expect(mocks.safeRelocateFolder).not.toHaveBeenCalled();
        expect(mocks.queueAdd).not.toHaveBeenCalled();
        expect(mocks.setAdminMangaVerdict).toHaveBeenCalledWith({ metadataSource: 'COMICVINE', volumeId: '111' }, false);
    });

    it("the bulk action on a flag that is already the admin's writes nothing", async () => {
        mocks.seriesFindFirst.mockResolvedValue({ ...record(), isMangaSource: 'ADMIN' });
        const res = await applySeriesEdit({ currentPath: PATH, isManga: false }, 'admin1', { claimMangaFlag: true });

        expect((await res.json()).changed).toBe(false);
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
    });

    it('the bulk action that changes the flag saves like the dialog: new library, embed, claim', async () => {
        const res = await applySeriesEdit({ currentPath: PATH, isManga: true }, 'admin1', { claimMangaFlag: true });

        expect((await res.json()).changed).toBe(true);
        expect(mocks.seriesUpdate.mock.calls[0][0].data).toMatchObject({ isManga: true, isMangaSource: 'ADMIN', libraryId: 'LM', name: 'Batman', year: 2020 });
        expect(mocks.safeRelocateFolder).toHaveBeenCalledWith(PATH, expect.stringMatching(/^\/manga\//), '/manga');
        expect(mocks.queueAdd).toHaveBeenCalledWith('EMBED_METADATA', expect.anything(), expect.anything());
    });
});

