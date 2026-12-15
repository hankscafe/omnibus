import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    evenSample, mangaBakaPace, mangaUpdatesSlug, missingFields, parseCollections, parseLookup, pickEnglishEdition,
    probeSeries, resetMangaBakaTurns, summarizeProbe, summarizeWorks, type ProbeFinding,
} from '@/lib/mangabaka';

// v1.4.12-beta.053: the MangaBaka coverage check. The shapes below are MangaBaka's own replies (12-15), trimmed:
// Berserk (1692) has no editions recorded; Chainsaw Man (1677) has VIZ's box set, paperback and digital editions.

const lookupBerserk = { series: [{ id: 1692, title: 'Berserk', merged_with: null, canonical_url: 'https://mangabaka.org/1692' }], source_response: null };
const chainsawCollections = [
    { id: 'c-box', title: 'Chainsaw Man Box Set', language: { iso: 'en' }, publisher: { name: 'VIZ Media' }, edition: { name: 'Box Set Edition' }, medium: 'paperback', count_main: 1 },
    { id: 'c-digital', title: 'Chainsaw Man', language: { iso: 'en' }, publisher: { name: 'SHONEN JUMP' }, edition: { name: 'Standard Edition' }, medium: 'digital', count_main: 23 },
    { id: 'c-print', title: 'Chainsaw Man', language: { iso: 'en' }, publisher: { name: 'SHONEN JUMP' }, edition: { name: 'Standard Edition' }, medium: 'paperback', count_main: 23 },
    { id: 'c-ja', title: 'チェンソーマン', language: { iso: 'ja' }, publisher: { name: 'Shueisha' }, edition: { name: 'Standard Edition' }, medium: 'paperback', count_main: 23 },
];
const work = (n: number, extra: Record<string, unknown> = {}) => ({
    id: `w${n}`, sequence_string: String(n), sequence_numeric: n, release_date: '2020-10-06',
    identifiers: [{ id: `97819747099${n}`, name: 'isbn' }], images: [], ...extra,
});

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    ok: status >= 200 && status < 300, status, headers: new Headers(headers), json: async () => body,
}) as unknown as Response;

describe('MangaBaka: reading its replies', () => {
    it("turns MangaUpdates' numeric id into the slug MangaBaka looks up", () => {
        expect(mangaUpdatesSlug('51239621230')).toBe('njeqwry');
        expect(mangaUpdatesSlug('njeqwry')).toBeNull();
        expect(mangaUpdatesSlug(null)).toBeNull();
        expect(mangaUpdatesSlug('')).toBeNull();
    });

    it('reads the series a lookup answers with, an unmerged one first', () => {
        expect(parseLookup(lookupBerserk)).toEqual({ id: 1692, title: 'Berserk', url: 'https://mangabaka.org/1692' });
        expect(parseLookup({ series: [{ id: 5, merged_with: 9 }, { id: 9, merged_with: null }] })?.id).toBe(9);
        expect(parseLookup({ series: [{ id: 5, merged_with: 9 }] })).toEqual({ id: 5, title: null, url: 'https://mangabaka.org/5' });
        expect(parseLookup({ series: [] })).toBeNull();
        expect(parseLookup(null)).toBeNull();
        expect(parseLookup({ series: [{ id: 'x' }] })).toBeNull();
    });

    it('picks the English print standard edition with the most volumes', () => {
        const eds = parseCollections(chainsawCollections);
        expect(eds).toHaveLength(4);
        expect(eds[2]).toEqual({ id: 'c-print', title: 'Chainsaw Man', language: 'en', publisher: 'SHONEN JUMP', edition: 'Standard Edition', medium: 'paperback', volumes: 23 });
        expect(pickEnglishEdition(eds)?.id).toBe('c-print');
        expect(pickEnglishEdition(eds.filter(e => e.id !== 'c-print'))?.id).toBe('c-box'); // print before digital
        expect(pickEnglishEdition(eds.filter(e => e.medium === 'digital'))?.id).toBe('c-digital');
        expect(pickEnglishEdition(eds.filter(e => e.language === 'ja'))).toBeNull();
        const bigger = parseCollections([{ id: 'a', language: { iso: 'en' }, edition: { name: 'Standard Edition' }, medium: 'paperback', count_main: 5 }, { id: 'b', language: { iso: 'EN' }, edition: { name: 'Standard Edition' }, medium: 'paperback', count_main: 9 }]);
        expect(pickEnglishEdition(bigger)?.id).toBe('b');
    });

    it("counts an edition's dated volumes, ISBNs and covers", () => {
        const s = summarizeWorks([
            work(1),
            work(2, { release_date: 'soon', identifiers: [] }),
            work(3, { release_date: null, identifiers: [{ id: '', name: 'isbn' }, { id: 'x', name: 'asin' }], images: [{ image: { url_template: 'https://cdn/x/{width}.{format}' } }] }),
            work(4, { images: [{ image: { raw: { url: 'https://cdn/raw.jpg' } } }] }),
        ], 47);
        expect(s).toEqual({ total: 47, looked: 4, withDate: 2, withIsbn: 2, withCover: 2, first: { volume: '1', releaseDate: '2020-10-06', isbn: '978197470991' } });
        expect(summarizeWorks([], 0)).toEqual({ total: 0, looked: 0, withDate: 0, withIsbn: 0, withCover: 0, first: null });
        expect(summarizeWorks([{ sequence_numeric: 3 }], null).first).toEqual({ volume: '3', releaseDate: null, isbn: null });
    });

    it('names a field missing from every object of a reply, and nothing for an empty one', () => {
        expect(missingFields([{ id: 1, medium: 'x' }, { id: 2 }], ['id', 'medium', 'count_main'], 'collection')).toEqual(['collection.count_main']);
        expect(missingFields([], ['id'], 'collection')).toEqual([]);
        expect(missingFields(chainsawCollections, ['id', 'language', 'publisher', 'edition', 'medium', 'count_main'], 'collection')).toEqual([]);
    });

    it('spreads a big library through the check, the first series always in it', () => {
        const all = Array.from({ length: 100 }, (_, i) => i);
        const s = evenSample(all, 25);
        expect(s).toHaveLength(25);
        expect(s[0]).toBe(0);
        expect(s[1]).toBe(4);
        expect(s[24]).toBe(96);
        expect(evenSample([1, 2, 3], 25)).toEqual([1, 2, 3]);
    });
});

describe('MangaBaka: asking about a series', () => {
    const fetchMock = vi.fn();
    const series = { id: 's1', name: 'Chainsaw Man', mangaLinkId: '51239621230' };

    beforeEach(() => {
        fetchMock.mockReset();
        mangaBakaPace.gapMs = 0;
        resetMangaBakaTurns();
    });

    it('looks the series up by its MangaUpdates slug, then its editions, then the English edition\'s first volumes', async () => {
        fetchMock
            .mockResolvedValueOnce(reply(200, { status: 200, data: { series: [{ id: 1677, title: 'Chainsaw Man', merged_with: null }] } }))
            .mockResolvedValueOnce(reply(200, { status: 200, data: chainsawCollections, pagination: { count: 4 } }))
            .mockResolvedValueOnce(reply(200, { status: 200, data: [work(1), work(2)], pagination: { count: 23 } }));
        const f = await probeSeries(series, fetchMock as unknown as typeof fetch);
        expect(fetchMock.mock.calls.map(c => c[0])).toEqual([
            'https://api.mangabaka.org/v1/source/manga-updates/njeqwry',
            'https://api.mangabaka.org/v1/series/1677/collections',
            'https://api.mangabaka.org/v1/collections/c-print/works',
        ]);
        expect(fetchMock.mock.calls[0][1].headers['User-Agent']).toMatch(/^Omnibus/);
        expect(f).toMatchObject({ status: 'found', baka: { id: 1677 }, editions: 4, englishEditions: 3, english: { id: 'c-print' }, works: { total: 23, looked: 2, withDate: 2, withIsbn: 2 }, missing: [] });
    });

    it('asks for no volumes when there is no English edition', async () => {
        fetchMock
            .mockResolvedValueOnce(reply(200, { status: 200, data: lookupBerserk }))
            .mockResolvedValueOnce(reply(200, { status: 200, data: [], pagination: { count: 0 } }));
        const f = await probeSeries(series, fetchMock as unknown as typeof fetch);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(f).toMatchObject({ status: 'found', editions: 0, english: null, works: null });
    });

    it('says a series MangaBaka does not know is not on it', async () => {
        fetchMock.mockResolvedValueOnce(reply(404, { status: 404, message: 'Not Found', code: null }));
        expect(await probeSeries(series, fetchMock as unknown as typeof fetch)).toEqual({ seriesId: 's1', name: 'Chainsaw Man', status: 'not_found' });
        fetchMock.mockResolvedValueOnce(reply(200, { status: 200, data: { series: [] } }));
        expect((await probeSeries(series, fetchMock as unknown as typeof fetch)).status).toBe('not_found');
    });

    it('stops on a 429 for as long as MangaBaka asks, without asking again meanwhile', async () => {
        fetchMock.mockResolvedValueOnce(reply(429, { status: 429, message: 'Too Many Requests' }, { 'Retry-After': '10' }));
        expect(await probeSeries(series, fetchMock as unknown as typeof fetch)).toMatchObject({ status: 'paused', retryAfterS: 10 });
        const again = await probeSeries(series, fetchMock as unknown as typeof fetch);
        expect(again.status).toBe('paused');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('reports a server error or no answer, and a link it cannot look up, without asking', async () => {
        fetchMock.mockResolvedValueOnce(reply(500, {}));
        expect(await probeSeries(series, fetchMock as unknown as typeof fetch)).toMatchObject({ status: 'error', detail: 'MangaBaka answered 500' });
        fetchMock.mockRejectedValueOnce(new Error('offline'));
        expect(await probeSeries(series, fetchMock as unknown as typeof fetch)).toMatchObject({ status: 'error', detail: 'MangaBaka did not answer' });
        fetchMock.mockResolvedValueOnce(reply(200, { status: 200, data: { series: [{ id: 1677 }] } })).mockResolvedValueOnce(reply(503, {}));
        expect(await probeSeries(series, fetchMock as unknown as typeof fetch)).toMatchObject({ status: 'error', detail: 'MangaBaka answered 503' });
        fetchMock.mockReset();
        expect(await probeSeries({ ...series, mangaLinkId: 'njeqwry' }, fetchMock as unknown as typeof fetch)).toMatchObject({ status: 'error' });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reports the fields a reply lacked', async () => {
        fetchMock
            .mockResolvedValueOnce(reply(200, { status: 200, data: { series: [{ id: 1677 }] } }))
            .mockResolvedValueOnce(reply(200, { status: 200, data: [{ id: 'c1', language: { iso: 'en' }, publisher: {}, edition: {}, count_main: 3 }] }))
            .mockResolvedValueOnce(reply(200, { status: 200, data: [{ id: 'w1', identifiers: [], images: [], sequence_string: '1', sequence_numeric: 1 }] }));
        const f = await probeSeries(series, fetchMock as unknown as typeof fetch);
        expect(f.status === 'found' && f.missing).toEqual(['collection.medium', 'work.release_date']);
    });

    it('waits its turn between requests', async () => {
        mangaBakaPace.gapMs = 60;
        const at: number[] = [];
        fetchMock.mockImplementation(async () => { at.push(Date.now()); return reply(404, {}); });
        await probeSeries(series, fetchMock as unknown as typeof fetch);
        await probeSeries(series, fetchMock as unknown as typeof fetch);
        expect(at[1] - at[0]).toBeGreaterThanOrEqual(50);
    });
});

describe('MangaBaka: the check summed up', () => {
    it('counts the series by what MangaBaka had for them', () => {
        const ed = (medium: string) => ({ id: 'e', title: null, language: 'en', publisher: null, edition: null, medium, volumes: 3 });
        const works = (d: number, i: number, c: number) => ({ total: 3, looked: 3, withDate: d, withIsbn: i, withCover: c, first: null });
        const found = (english: ReturnType<typeof ed> | null, w: ReturnType<typeof works> | null, missing: string[] = []): ProbeFinding =>
            ({ seriesId: 'x', name: 'x', status: 'found', baka: { id: 1, title: null, url: '' }, editions: 1, english, englishEditions: english ? 1 : 0, works: w, missing });
        const s = summarizeProbe([
            found(ed('paperback'), works(3, 3, 0)),
            found(ed('digital'), works(0, 0, 3), ['work.release_date']),
            found(null, null),
            { seriesId: 'n', name: 'n', status: 'not_found' },
            { seriesId: 'e', name: 'e', status: 'error', detail: 'x' },
            { seriesId: 'p', name: 'p', status: 'paused', retryAfterS: 10 },
        ]);
        expect(s).toEqual({ checked: 5, found: 3, notFound: 1, failed: 1, withEnglish: 2, withPrint: 1, withDates: 1, withIsbns: 1, withCovers: 1, missing: ['work.release_date'] });
    });
});
