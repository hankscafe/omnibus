import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { series: { findMany: mocks.findMany, updateMany: mocks.updateMany } } }));
vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));

import { aniListCountry, ANILIST_GAP_MS, ANILIST_PER_CHUNK, runMangaTypeFillChunk, type AniListAnswer } from '@/lib/manga-type-fill';
import { aniListPace } from '@/lib/anilist-manga';

// beta.039: the shared AniList question paces itself 2 s apart; these tests ask back to back.
aniListPace.gapMs = 0;

// beta.036: Series.mangaType is filled for manga series with no work for the admin - the genres and
// publisher first, then AniList's country of origin, once per series - a chunk at a time.
const row = (over: Record<string, unknown> = {}) => ({
    id: 's1', name: 'Solo Leveling', year: 2021, publisher: 'Yen Press', genres: null, mangaType: null, mangaTypeSource: null, ...over,
});
const written = () => mocks.updateMany.mock.calls.map(c => c[0]);

describe('manga type fill', () => {
    beforeEach(() => {
        mocks.findMany.mockReset();
        mocks.updateMany.mockReset().mockResolvedValue({ count: 1 });
    });

    it("reads only manga series that are blank or filled from evidence - never the admin's choice or AniList's answer", async () => {
        mocks.findMany.mockResolvedValue([]);
        await runMangaTypeFillChunk({ aniList: vi.fn() });
        const where = mocks.findMany.mock.calls[0][0].where;
        expect(where.isManga).toBe(true);
        expect(where.OR).toEqual([{ mangaTypeSource: null }, { mangaTypeSource: { in: ['NOT_FOUND', 'MANGAUPDATES', 'GENRE', 'PUBLISHER'] } }]);
    });

    it('takes the genres without asking AniList, and writes only when the value or its source changes', async () => {
        const aniList = vi.fn();
        mocks.findMany.mockResolvedValue([
            row({ id: 'a', genres: '["Manhwa"]' }),
            row({ id: 'b', genres: '["Manhua"]', mangaType: 'MANHUA', mangaTypeSource: 'GENRE' }),
            row({ id: 'c', genres: '["Manhua"]', mangaType: 'MANHWA', mangaTypeSource: 'NOT_FOUND' }),
        ]);

        expect(await runMangaTypeFillChunk({ aniList })).toBe(false);

        expect(aniList).not.toHaveBeenCalled();
        expect(written()).toEqual([
            { where: { id: 'a', mangaTypeSource: null }, data: { mangaType: 'MANHWA', mangaTypeSource: 'GENRE' } },
            { where: { id: 'c', mangaTypeSource: 'NOT_FOUND' }, data: { mangaType: 'MANHUA', mangaTypeSource: 'GENRE' } },
        ]);
    });

    it("asks AniList once for a blank series: its country is the type, a miss is NOT_FOUND - and a NOT_FOUND isn't asked again", async () => {
        const answers: Record<string, AniListAnswer> = {
            'Solo Leveling': { ok: true, country: 'KR' },
            Berserk: { ok: true, country: 'JP' },
            'Some Western Book': { ok: true, country: null },
        };
        const aniList = vi.fn(async (title: string) => answers[title]);
        mocks.findMany.mockResolvedValue([
            row({ id: 'a' }),
            row({ id: 'b', name: 'Berserk', year: 1989 }),
            row({ id: 'c', name: 'Some Western Book' }),
            row({ id: 'd', name: 'Asked Before', mangaTypeSource: 'NOT_FOUND' }),
        ]);

        await runMangaTypeFillChunk({ aniList, sleep: async () => {} });

        expect(aniList.mock.calls).toEqual([['Solo Leveling', 2021], ['Berserk', 1989], ['Some Western Book', 2021]]);
        expect(written()).toEqual([
            { where: { id: 'a', mangaTypeSource: null }, data: { mangaType: 'MANHWA', mangaTypeSource: 'ANILIST' } },
            { where: { id: 'b', mangaTypeSource: null }, data: { mangaType: 'MANGA', mangaTypeSource: 'ANILIST' } },
            { where: { id: 'c', mangaTypeSource: null }, data: { mangaType: null, mangaTypeSource: 'NOT_FOUND' } },
        ]);
    });

    it(`asks at most ${ANILIST_PER_CHUNK} a chunk, ${ANILIST_GAP_MS / 1000} s apart, and says when more are waiting`, async () => {
        const sleep = vi.fn(async () => {});
        const aniList = vi.fn(async () => ({ ok: true as const, country: 'JP' }));
        mocks.findMany.mockResolvedValue(Array.from({ length: ANILIST_PER_CHUNK + 2 }, (_, i) => row({ id: `s${i}`, name: `Title ${i}` })));

        expect(await runMangaTypeFillChunk({ aniList, sleep })).toBe(true);
        expect(aniList).toHaveBeenCalledTimes(ANILIST_PER_CHUNK);
        expect(sleep).toHaveBeenCalledTimes(ANILIST_PER_CHUNK - 1);
        expect(sleep).toHaveBeenCalledWith(ANILIST_GAP_MS);

        mocks.findMany.mockResolvedValue([row({ id: 'x' }), row({ id: 'y' })]);
        expect(await runMangaTypeFillChunk({ aniList, sleep })).toBe(false);
    });

    it("stops when AniList doesn't answer, writing nothing for that series, so it is asked again next time", async () => {
        const aniList = vi.fn()
            .mockResolvedValueOnce({ ok: true, country: 'JP' })
            .mockResolvedValueOnce({ ok: false, status: 429 })
            .mockResolvedValue({ ok: true, country: 'JP' });
        mocks.findMany.mockResolvedValue([row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c' })]);

        expect(await runMangaTypeFillChunk({ aniList, sleep: async () => {} })).toBe(false);
        expect(aniList).toHaveBeenCalledTimes(2);
        expect(written().map(w => w.where.id)).toEqual(['a']);

        aniList.mockReset().mockRejectedValue(new Error('socket hang up'));
        mocks.updateMany.mockClear();
        expect(await runMangaTypeFillChunk({ aniList, sleep: async () => {} })).toBe(false);
        expect(mocks.updateMany).not.toHaveBeenCalled();
    });
});

describe("AniList's country of origin", () => {
    const reply = (media: unknown[], status = 200) => vi.fn(async () => new Response(JSON.stringify({ data: { Page: { media } } }), { status })) as unknown as typeof fetch;
    const manhwa = { title: { english: 'Solo Leveling', romaji: 'Na Honjaman Level Up' }, startDate: { year: 2018 }, format: 'MANGA', countryOfOrigin: 'KR' };

    it('answers the country of an exact title match, by English or romaji name, started within 4 years', async () => {
        expect(await aniListCountry('Solo Leveling', 2021, reply([manhwa]))).toEqual({ ok: true, country: 'KR' });
        expect(await aniListCountry('na honjaman level up', 0, reply([manhwa]))).toEqual({ ok: true, country: 'KR' });
        expect(await aniListCountry('Solo Leveling', 2023, reply([manhwa]))).toEqual({ ok: true, country: null });
        expect(await aniListCountry('Solo', 2021, reply([manhwa]))).toEqual({ ok: true, country: null });
    });

    it('never takes a light novel of the same name', async () => {
        const novel = { ...manhwa, format: 'NOVEL', countryOfOrigin: 'JP' };
        expect(await aniListCountry('Solo Leveling', 2021, reply([novel]))).toEqual({ ok: true, country: null });
        expect(await aniListCountry('Solo Leveling', 2021, reply([novel, manhwa]))).toEqual({ ok: true, country: 'KR' });
    });

    it("tells AniList not answering apart from no match, and asks for the country", async () => {
        expect(await aniListCountry('Solo Leveling', 2021, reply([], 429))).toEqual({ ok: false, status: 429 });
        const down = vi.fn(async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
        expect(await aniListCountry('Solo Leveling', 2021, down)).toEqual({ ok: false });

        const f = reply([manhwa]);
        await aniListCountry('Solo Leveling', 2021, f);
        const body = JSON.parse((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
        expect(body.query).toContain('countryOfOrigin');
        expect(body.variables).toEqual({ search: 'Solo Leveling' });
    });
});

// beta.048: the series' MangaUpdates link's type comes before the genres and the publisher, and is kept up
// to date with the link - never over AniList's answer or the admin's choice (neither is read at all).
describe('the manga type from MangaUpdates', () => {
    const linked = (type: string, by = 'AUTO') => ({ mangaLinkBy: by, mangaInfo: JSON.stringify({ v: 1, title: 'Tower of God', type, publishers: { original: [], english: [] } }) });

    beforeEach(() => {
        mocks.findMany.mockReset();
        mocks.updateMany.mockReset().mockResolvedValue({ count: 1 });
    });

    it("takes the link's type over a genre's, without asking AniList", async () => {
        const aniList = vi.fn();
        mocks.findMany.mockResolvedValue([row({ id: 'a', genres: '["Manhua"]', mangaType: 'MANHUA', mangaTypeSource: 'GENRE', ...linked('Manhwa') })]);
        await runMangaTypeFillChunk({ aniList });
        expect(written()).toEqual([{ where: { id: 'a', mangaTypeSource: 'GENRE' }, data: { mangaType: 'MANHWA', mangaTypeSource: 'MANGAUPDATES' } }]);
        expect(aniList).not.toHaveBeenCalled();
        expect(mocks.findMany.mock.calls[0][0].select).toMatchObject({ mangaLinkBy: true, mangaInfo: true });
    });

    it("follows the link's type when it changes, and ignores a link that isn't live", async () => {
        mocks.findMany.mockResolvedValue([
            row({ id: 'a', mangaType: 'MANHWA', mangaTypeSource: 'MANGAUPDATES', ...linked('OEL') }),
            row({ id: 'b', genres: '["Manhwa"]', ...linked('Manga', 'NONE') }),
        ]);
        await runMangaTypeFillChunk({ aniList: vi.fn() });
        expect(written()).toEqual([
            { where: { id: 'a', mangaTypeSource: 'MANGAUPDATES' }, data: { mangaType: 'OEL', mangaTypeSource: 'MANGAUPDATES' } },
            { where: { id: 'b', mangaTypeSource: null }, data: { mangaType: 'MANHWA', mangaTypeSource: 'GENRE' } },
        ]);
    });
});

