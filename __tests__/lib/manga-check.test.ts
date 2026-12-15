import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ settings: vi.fn(), series: vi.fn(), verdicts: vi.fn() }));
vi.mock('@/lib/db', () => ({
    prisma: { systemSetting: { findMany: mocks.settings }, series: { findMany: mocks.series }, mangaVerdict: { findMany: mocks.verdicts } },
}));

import { findMangaDisagreements } from '@/lib/manga-check';

// v1.4.12-beta.047: the library's series whose manga flag disagrees with what Omnibus knows now.
const series = (over: Record<string, unknown>) => ({
    id: 's', name: 'X', year: 2000, publisher: 'Other', folderPath: '/lib/X', isManga: false, genres: null,
    metadataSource: 'COMICVINE', metadataId: null, mangaLinkBy: null, mangaInfo: null, ...over,
});

describe('Manga check', () => {
    beforeEach(() => {
        mocks.settings.mockResolvedValue([]);
        mocks.verdicts.mockReset().mockResolvedValue([]);
    });

    it("never lists a flag the admin set, or a series with no folder", async () => {
        mocks.series.mockResolvedValue([]);
        await findMangaDisagreements();
        expect(mocks.series.mock.calls[0][0].where).toEqual({ OR: [{ isMangaSource: null }, { isMangaSource: { not: 'ADMIN' } }], folderPath: { not: '' } });
    });

    it('lists each disagreement with its reason, manga first', async () => {
        mocks.series.mockResolvedValue([
            series({ id: 'a', name: 'Naruto', publisher: 'VIZ Media' }),
            series({ id: 'b', name: 'Spider-Man', publisher: 'Marvel', isManga: true }),
            series({ id: 'c', name: 'Shounen Thing', genres: '["Action","Shōnen"]' }),
            series({ id: 'd', name: 'Berserk', publisher: 'Dark Horse Comics', metadataId: '50' }),
            series({ id: 'e', name: 'Tower of God', mangaLinkBy: 'AUTO', mangaInfo: JSON.stringify({ type: 'Manhwa' }) }),
            series({ id: 'f', name: 'Marked', metadataId: '60' }),
        ]);
        mocks.verdicts.mockResolvedValue([
            { volumeId: '50', verdict: 'MANGA', source: 'ANILIST', evidence: 'AniList 30002 (JP)' },
            { volumeId: '60', verdict: 'MANGA', source: 'ADMIN', evidence: 'marked on Discover' },
        ]);

        const rows = await findMangaDisagreements();

        expect(rows.map(r => [r.id, r.suggestManga, r.reason])).toEqual([
            ['d', true, 'AniList: AniList 30002 (JP)'],
            ['f', true, 'marked on Discover by an admin'],
            ['a', true, 'its publisher "VIZ Media" is on the manga list'],
            ['c', true, 'its genres include a manga genre'],
            ['e', true, 'MangaUpdates: linked as Manhwa'],
            ['b', false, 'its publisher "Marvel" is on the Western list'],
        ]);
        expect(mocks.verdicts).toHaveBeenCalledWith(expect.objectContaining({ where: { metadataSource: 'COMICVINE', volumeId: { in: ['50', '60'] } } }));
    });

    it("never lists agreement, a series nothing speaks for, or one judged by its own flag", async () => {
        mocks.series.mockResolvedValue([
            series({ id: 'a', publisher: 'VIZ Media', isManga: true }),
            series({ id: 'b', publisher: 'Marvel' }),
            series({ id: 'c', publisher: 'Small Press', isManga: true }),
            series({ id: 'd', publisher: 'Small Press', metadataId: '70' }),
        ]);
        mocks.verdicts.mockResolvedValue([{ volumeId: '70', verdict: 'UNKNOWN', source: 'DISCOVER', evidence: null }]);
        expect(await findMangaDisagreements()).toEqual([]);
    });

    it('never proposes a Western publisher as manga without a concept or an admin', async () => {
        mocks.series.mockResolvedValue([series({ id: 'a', publisher: 'DC Comics', metadataId: '80' })]);
        mocks.verdicts.mockResolvedValue([{ volumeId: '80', verdict: 'MANGA', source: 'ANILIST', evidence: 'x' }]);
        expect(await findMangaDisagreements()).toEqual([]);
    });

    it("uses the admin's own lists", async () => {
        mocks.settings.mockResolvedValue([{ key: 'manga_publishers', value: 'small press' }]);
        mocks.series.mockResolvedValue([series({ id: 'a', publisher: 'Small Press' })]);
        expect((await findMangaDisagreements()).map(r => r.id)).toEqual(['a']);
    });
});
