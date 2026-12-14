import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ settings: vi.fn(), series: vi.fn(), verdicts: vi.fn(), queueAdd: vi.fn() }));
vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { findMany: mocks.settings },
        series: { findMany: mocks.series },
        mangaVerdict: { findMany: mocks.verdicts },
    },
}));
vi.mock('@/lib/queue', () => ({ omnibusQueue: { add: mocks.queueAdd } }));

import { mangaFilterSettings, queueSyncsIfMangaFilterChanged, showByMangaMode } from '@/lib/discover-manga-filter';

// v1.4.12-beta.044: Discover's feeds are checked against the manga mode again at read time, with what is
// known now - an admin's mark, the library, a kept verdict - so a mark applies before the next sync.
const item = (volumeId: string, publisher: string, name = `${volumeId} #1`, metadataSource = 'COMICVINE') => ({ volumeId, publisher, name, metadataSource });
const mode = (m: string, allowed = '') => mocks.settings.mockResolvedValue([
    { key: 'discover_manga_filter_mode', value: m },
    ...(allowed ? [{ key: 'discover_manga_allowed_publishers', value: allowed }] : []),
]);
const ids = (items: { volumeId: string }[]) => items.map(i => i.volumeId);

describe("Discover's read-time manga filter", () => {
    beforeEach(() => {
        mocks.series.mockReset().mockResolvedValue([]);
        mocks.verdicts.mockReset().mockResolvedValue([]);
    });

    it('returns every item untouched under Show All, reading nothing', async () => {
        mode('SHOW_ALL');
        const feed = [item('1', 'VIZ Media'), item('2', 'Marvel')];
        expect(await showByMangaMode(feed)).toBe(feed);
        mocks.settings.mockResolvedValue([]);
        expect(await showByMangaMode(feed)).toBe(feed);
        expect(mocks.series).not.toHaveBeenCalled();
        expect(mocks.verdicts).not.toHaveBeenCalled();
    });

    it("hides under Hide All what an admin marked, the library flags, or a kept verdict says is manga", async () => {
        mode('HIDE_ALL');
        mocks.verdicts.mockResolvedValue([
            { volumeId: '1', verdict: 'MANGA', source: 'ADMIN' },
            { volumeId: '3', verdict: 'MANGA', source: 'ANILIST' },
            { volumeId: '5', verdict: 'COMIC', source: 'ADMIN' },
            { volumeId: '6', verdict: 'UNKNOWN', source: 'DISCOVER' },
        ]);
        mocks.series.mockResolvedValue([{ metadataId: '2', isManga: true, isMangaSource: null }, { metadataId: '7', isManga: false, isMangaSource: 'ADMIN' }]);
        const feed = [item('1', 'Marvel'), item('2', 'Dark Horse Comics'), item('3', 'Ablaze'), item('4', 'Image Comics'),
            item('5', 'VIZ Media'), item('6', 'Ablaze'), item('7', 'Kodansha'), item('8', 'Kodansha')];

        expect(ids(await showByMangaMode(feed))).toEqual(['4', '5', '6', '7']);
        expect(mocks.series).toHaveBeenCalledWith(expect.objectContaining({ where: { metadataSource: 'COMICVINE', metadataId: { in: ['1', '2', '3', '4', '5', '6', '7', '8'] } } }));
    });

    it('keeps only the allowed publishers\' manga under Allowed Only', async () => {
        mode('ALLOWED_ONLY', 'viz media');
        const feed = [item('1', 'VIZ Media'), item('2', 'Kodansha'), item('3', 'Marvel')];
        expect(ids(await showByMangaMode(feed))).toEqual(['1', '3']);
    });

    it('asks about Metron volumes by their own source, and skips id "0"', async () => {
        mode('HIDE_ALL');
        mocks.verdicts.mockImplementation(async ({ where }: { where: { metadataSource: string } }) => where.metadataSource === 'METRON' ? [{ volumeId: '9', verdict: 'MANGA', source: 'ADMIN' }] : []);
        const feed = [item('9', 'Metron', 'X #1', 'METRON'), item('9', 'Marvel'), item('0', 'Unknown')];
        expect((await showByMangaMode(feed)).map(i => `${i.metadataSource}:${i.volumeId}`)).toEqual(['COMICVINE:9', 'COMICVINE:0']);
    });

    it('keeps the feed as built when the library cannot be read', async () => {
        mode('HIDE_ALL');
        mocks.series.mockImplementation(async () => { throw new Error('db down'); });
        const feed = [item('1', 'Marvel')];
        expect(await showByMangaMode(feed)).toBe(feed);
    });
});

describe('a Settings save that changes the manga filter', () => {
    beforeEach(() => mocks.queueAdd.mockReset().mockResolvedValue({}));

    it('rebuilds Discover and For You', async () => {
        expect(await queueSyncsIfMangaFilterChanged({ discover_manga_filter_mode: 'SHOW_ALL' }, [['discover_manga_filter_mode', 'HIDE_ALL'], ['cv_api_key', 'x']])).toBe(true);
        expect(mocks.queueAdd.mock.calls.map(c => c[0])).toEqual(['DISCOVER_SYNC', 'FOR_YOU_SYNC']);
        expect(await queueSyncsIfMangaFilterChanged({}, [['western_publishers', 'marvel']])).toBe(true);
    });

    it('rebuilds nothing when the filter is unchanged or only other settings changed', async () => {
        expect(await queueSyncsIfMangaFilterChanged({ discover_manga_filter_mode: 'HIDE_ALL', manga_publishers: 'viz media' }, [['discover_manga_filter_mode', 'HIDE_ALL'], ['manga_publishers', 'viz media'], ['cv_api_key', 'x']])).toBe(false);
        expect(mocks.queueAdd).not.toHaveBeenCalled();
    });

    it('reads the filter as stored, and nothing when it cannot', async () => {
        mocks.settings.mockResolvedValue([{ key: 'discover_manga_filter_mode', value: 'HIDE_ALL' }]);
        expect(await mangaFilterSettings()).toEqual({ discover_manga_filter_mode: 'HIDE_ALL' });
        mocks.settings.mockImplementation(async () => { throw new Error('x'); });
        expect(await mangaFilterSettings()).toEqual({});
    });
});
