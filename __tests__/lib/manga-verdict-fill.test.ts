import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    verdictFindMany: vi.fn(), seriesFindMany: vi.fn(), settingFindMany: vi.fn(), settingFindUnique: vi.fn(), settingUpsert: vi.fn(), record: vi.fn(),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        mangaVerdict: { findMany: mocks.verdictFindMany },
        series: { findMany: mocks.seriesFindMany },
        systemSetting: { findMany: mocks.settingFindMany, findUnique: mocks.settingFindUnique, upsert: mocks.settingUpsert },
    },
}));
vi.mock('@/lib/manga-verdict', () => ({ recordMangaVerdict: mocks.record }));

import { DAILY_CAP, DAY_KEY, VERDICT_FILL_PER_CHUNK, decideUnknown, runMangaVerdictFillChunk } from '@/lib/manga-verdict-fill';
import { isRuntimeSettingKey } from '@/lib/runtime-setting-keys';
import type { MuSearchHit, MuSeries } from '@/lib/mangaupdates';

// v1.4.12-beta.046: undecided manga verdicts are decided by AniList, then MangaUpdates, in the background.
const muHit = (over: Partial<MuSearchHit> = {}): MuSearchHit => ({ id: '9', title: 'Tower of God', hitTitle: 'Tower of God', type: 'Manhwa', year: 2010, ...over });
const muRecord = (over: Partial<MuSeries> = {}): MuSeries => ({
    id: '9', url: null, title: 'Tower of God', associated: [], type: 'Manhwa', year: 2010, status: null, completed: null, licensed: null,
    genres: [], authors: [], artists: [], publishers: { original: [], english: [{ name: 'Ize Press', notes: null }] }, cover: null, description: null, ...over,
});
const deps = (o: { aniList?: unknown; search?: unknown; get?: unknown } = {}) => ({
    aniList: vi.fn(async () => o.aniList ?? { ok: true, match: null }) as never,
    search: vi.fn(async () => o.search ?? { ok: true, value: [] }) as never,
    get: vi.fn(async () => o.get ?? { ok: true, value: muRecord() }) as never,
    today: () => '2026-12-14',
});

describe('deciding an undecided title', () => {
    const tog = { name: 'Tower of God', year: 2012, publisher: 'Ize Press' };

    it("takes AniList's answer with its type", async () => {
        const d = deps({ aniList: { ok: true, match: { id: 85143, country: 'KR' } } });
        expect(await decideUnknown(tog, d)).toEqual({ verdict: 'MANGA', source: 'ANILIST', mangaType: 'MANHWA', evidence: 'AniList 85143 (KR)' });
        expect(d.search).not.toHaveBeenCalled();
    });

    it("asks MangaUpdates when AniList doesn't know it, with its type", async () => {
        const d = deps({ search: { ok: true, value: [muHit()] } });
        expect(await decideUnknown(tog, d)).toEqual({ verdict: 'MANGA', source: 'MANGAUPDATES', mangaType: 'MANHWA', evidence: 'MangaUpdates 9 (Manhwa)' });
        expect(d.get).toHaveBeenCalledWith('9');
    });

    it('calls a title neither knows a comic', async () => {
        expect(await decideUnknown({ name: 'Saga', year: 2012, publisher: 'Image Comics' }, deps())).toEqual({ verdict: 'COMIC', source: 'MANGAUPDATES', evidence: 'on neither AniList nor MangaUpdates' });
        // A later English edition whose record lacks that publisher isn't taken either.
        const later = deps({ search: { ok: true, value: [muHit({ year: 2003 })] }, get: { ok: true, value: muRecord({ year: 2003, publishers: { original: [], english: [{ name: 'Yen Press', notes: null }] } }) } });
        expect((await decideUnknown({ name: 'Tower of God', year: 2020, publisher: 'Ize Press' }, later))?.verdict).toBe('COMIC');
    });

    it('decides nothing when either one does not answer', async () => {
        expect(await decideUnknown(tog, deps({ aniList: { ok: false, status: 429 } }))).toBeNull();
        expect(await decideUnknown(tog, deps({ search: { ok: false, paused: true } }))).toBeNull();
        expect(await decideUnknown(tog, deps({ search: { ok: true, value: [muHit()] }, get: { ok: false, status: 503 } }))).toBeNull();
    });
});

// beta.071: Settings → Discovery "Manga details from MangaUpdates" off stopped the links, not these searches.
describe('with MangaUpdates turned off', () => {
    it("goes by AniList's answer alone, and never asks MangaUpdates", async () => {
        const d = deps({ search: { ok: true, value: [muHit()] } });
        expect(await decideUnknown({ name: 'Tower of God', year: 2012, publisher: 'Ize Press' }, d, false)).toEqual({ verdict: 'COMIC', source: 'ANILIST', evidence: 'not on AniList (MangaUpdates is turned off)' });
        expect(d.search).not.toHaveBeenCalled();
        expect((await decideUnknown({ name: 'Tower of God', year: 2012, publisher: null }, deps({ aniList: { ok: true, match: { id: 1, country: 'KR' } } }), false))?.verdict).toBe('MANGA');
        expect(await decideUnknown({ name: 'Tower of God', year: 2012, publisher: null }, deps({ aniList: { ok: false, status: 500 } }), false)).toBeNull();
    });

    it.each([{ setting: 'false', searches: 0 }, { setting: 'true', searches: 1 }, { setting: null, searches: 1 }])('is what the job reads from Settings ($setting)', async ({ setting, searches }) => {
        mocks.settingFindUnique.mockReset().mockImplementation(async ({ where }: { where: { key: string } }) => where.key === 'manga_metadata_enabled' && setting ? { value: setting } : null);
        mocks.settingFindMany.mockReset().mockResolvedValue([]);
        mocks.settingUpsert.mockReset().mockResolvedValue({});
        mocks.record.mockReset().mockResolvedValue(undefined);
        mocks.verdictFindMany.mockReset().mockResolvedValue([{ metadataSource: 'COMICVINE', volumeId: '5', source: 'ANILIST' }]);
        mocks.seriesFindMany.mockReset().mockResolvedValue([{ metadataId: '5', name: 'Saga', year: 2012, publisher: 'Image' }]);
        const d = deps();
        await runMangaVerdictFillChunk(d);
        expect(d.search).toHaveBeenCalledTimes(searches);
        expect(mocks.record).toHaveBeenCalledTimes(1);
    });
});

describe('the verdict fill job', () => {
    const row = (volumeId: string, source = 'DISCOVER', metadataSource = 'COMICVINE') => ({ metadataSource, volumeId, source });
    const settings = (mode: string, day?: { day: string; count: number }) => mocks.settingFindUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
        where.key === 'discover_manga_filter_mode' ? { value: mode } : where.key === DAY_KEY && day ? { value: JSON.stringify(day) } : null);

    beforeEach(() => {
        mocks.verdictFindMany.mockReset().mockResolvedValue([]);
        mocks.seriesFindMany.mockReset().mockResolvedValue([]);
        mocks.settingFindMany.mockReset().mockResolvedValue([]);
        mocks.settingUpsert.mockReset().mockResolvedValue({});
        mocks.record.mockReset().mockResolvedValue(undefined);
        settings('HIDE_ALL');
    });

    it("reads undecided verdicts that aren't an admin's, and Discover's only while a manga mode hides something", async () => {
        await runMangaVerdictFillChunk(deps());
        expect(mocks.verdictFindMany.mock.calls[0][0].where).toEqual({ verdict: 'UNKNOWN', NOT: { source: 'ADMIN' } });
        settings('SHOW_ALL');
        await runMangaVerdictFillChunk(deps());
        expect(mocks.verdictFindMany.mock.calls[1][0].where).toEqual({ verdict: 'UNKNOWN', NOT: { source: 'ADMIN' }, source: { not: 'DISCOVER' } });
    });

    it("asks with the library series' name, else the Discover item's volume name or the For You item's name", async () => {
        mocks.verdictFindMany.mockResolvedValue([row('1', 'ANILIST'), row('2'), row('3')]);
        mocks.seriesFindMany.mockResolvedValue([{ metadataId: '1', name: 'Library Name', year: 2001, publisher: 'Pub A' }]);
        mocks.settingFindMany.mockResolvedValue([
            { key: 'discover_cache_new', value: JSON.stringify([{ volumeId: 2, name: 'Discover Vol #12', year: '2024', publisher: 'Pub B' }, { volumeId: 1, name: 'Ignored #1' }]) },
            { key: 'discover_cache_for_you', value: JSON.stringify({ items: [{ volumeId: '3', name: 'For You Vol', startYear: 2019, publisher: 'Pub C' }] }) },
        ]);
        const d = deps();
        await runMangaVerdictFillChunk(d);
        expect((d.aniList as unknown as ReturnType<typeof vi.fn>).mock.calls.map(c => c.slice(0, 2))).toEqual([['Library Name', 2001], ['Discover Vol', 2024], ['For You Vol', 2019]]);
        expect(mocks.record).toHaveBeenCalledWith({ metadataSource: 'COMICVINE', volumeId: '2' }, expect.objectContaining({ verdict: 'COMIC' }));
    });

    it('sends a volume with nothing to ask about to the back of the queue', async () => {
        mocks.verdictFindMany.mockResolvedValue([row('7')]);
        const d = deps();
        await runMangaVerdictFillChunk(d);
        expect(d.aniList).not.toHaveBeenCalled();
        expect(mocks.record).toHaveBeenCalledWith({ metadataSource: 'COMICVINE', volumeId: '7' }, { verdict: 'UNKNOWN', source: 'DISCOVER', evidence: 'no title to ask about yet' });
    });

    it('asks a chunk at a time, counts the day, and stops at the daily cap', async () => {
        const many = Array.from({ length: VERDICT_FILL_PER_CHUNK + 5 }, (_, i) => row(String(i + 1)));
        mocks.verdictFindMany.mockResolvedValue(many);
        mocks.seriesFindMany.mockResolvedValue(many.map(r => ({ metadataId: r.volumeId, name: `T${r.volumeId}`, year: 2000, publisher: null })));
        expect(await runMangaVerdictFillChunk(deps())).toBe(true);
        expect(mocks.record).toHaveBeenCalledTimes(VERDICT_FILL_PER_CHUNK);
        expect(mocks.settingUpsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: DAY_KEY }, update: { value: JSON.stringify({ day: '2026-12-14', count: VERDICT_FILL_PER_CHUNK }) } }));

        mocks.record.mockClear();
        settings('HIDE_ALL', { day: '2026-12-14', count: DAILY_CAP - 2 });
        expect(await runMangaVerdictFillChunk(deps())).toBe(false);
        expect(mocks.record).toHaveBeenCalledTimes(2);

        mocks.record.mockClear();
        settings('HIDE_ALL', { day: '2026-12-14', count: DAILY_CAP });
        expect(await runMangaVerdictFillChunk(deps())).toBe(false);
        expect(mocks.verdictFindMany).toHaveBeenCalledTimes(2);
        // A new day starts the count again.
        settings('HIDE_ALL', { day: '2026-12-13', count: DAILY_CAP });
        await runMangaVerdictFillChunk(deps());
        expect(mocks.record).toHaveBeenCalled();
        expect(isRuntimeSettingKey(DAY_KEY)).toBe(true);
    });

    it('ends the run, writing nothing more, when AniList or MangaUpdates does not answer', async () => {
        mocks.verdictFindMany.mockResolvedValue([row('1'), row('2')]);
        mocks.seriesFindMany.mockResolvedValue([{ metadataId: '1', name: 'A', year: 2000, publisher: null }, { metadataId: '2', name: 'B', year: 2000, publisher: null }]);
        expect(await runMangaVerdictFillChunk(deps({ aniList: { ok: false, status: 503 } }))).toBe(false);
        expect(mocks.record).not.toHaveBeenCalled();
    });

    // beta.051: a publisher of both comics and manga lets AniList match a later English edition.
    it('lets AniList match a later English edition for a publisher of both comics and manga', async () => {
        mocks.verdictFindMany.mockResolvedValue([row('1'), row('2')]);
        mocks.seriesFindMany.mockResolvedValue([
            { metadataId: '1', name: 'Berserk', year: 2003, publisher: 'Dark Horse Comics' },
            { metadataId: '2', name: 'Saga', year: 2012, publisher: 'Image Comics' },
        ]);
        const d = deps();
        await runMangaVerdictFillChunk(d);
        const calls = (d.aniList as unknown as ReturnType<typeof vi.fn>).mock.calls;
        expect(calls[0][3]).toEqual({ laterEditionOk: true });
        expect(calls[1][3]).toEqual({ laterEditionOk: false });
    });
});
