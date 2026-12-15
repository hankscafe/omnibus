import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), upsert: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { systemSetting: { findUnique: mocks.findUnique, upsert: mocks.upsert } } }));

import {
    MANGAUPDATES_PAUSE_KEY, MANGAUPDATES_TIMEOUT_MS, getMangaUpdatesSeries, mangaUpdatesPace, parseSearch, parseSeries,
    resetMangaUpdatesTurns, searchMangaUpdates,
} from '@/lib/mangaupdates';
import { isRuntimeSettingKey } from '@/lib/runtime-setting-keys';

// v1.4.12-beta.045: the MangaUpdates client - keyless, paced, paused on a 429 or 5xx, tolerant of shapes it
// doesn't know.
const SEARCH = { total_hits: 2, results: [
    { record: { series_id: 55099564912, title: 'Berserk', type: 'Manga', year: '1989' }, hit_title: 'Berserk' },
    { record: { series_id: 12, title: 'Berserk: The Prototype', type: 'Manga', year: '1988' }, hit_title: 'Berserk Prototype' },
    { record: { title: 'No id' } },
] };
const SERIES = {
    series_id: 55099564912, title: 'Berserk', url: 'https://www.mangaupdates.com/series/pb8uwds/berserk',
    associated: [{ title: 'ベルセルク' }, { title: 'Berserk (Deluxe)' }, {}],
    type: 'Manga', year: '1989', status: '42 Volumes (Ongoing)', completed: false, licensed: true,
    genres: [{ genre: 'Action' }, { genre: 'Seinen' }],
    authors: [{ name: 'MIURA Kentarou', type: 'Author' }, { name: 'MIURA Kentarou', type: 'Artist' }, { name: 'Studio Gaga', type: 'Artist' }],
    publishers: [{ publisher_name: 'Hakusensha', type: 'Original' }, { publisher_name: 'Dark Horse', type: 'English', notes: 'Deluxe Edition' }],
    image: { url: { original: 'https://cdn.mangaupdates.com/image/i1.jpg', thumb: 'x' } },
    description: 'Guts, a former mercenary...<br>',
};

describe('reading MangaUpdates replies', () => {
    it('reads a search: ids as text (they outgrow 32 bits), the name that matched, the type and year', () => {
        expect(parseSearch(SEARCH)).toEqual([
            { id: '55099564912', title: 'Berserk', hitTitle: 'Berserk', type: 'Manga', year: 1989 },
            { id: '12', title: 'Berserk: The Prototype', hitTitle: 'Berserk Prototype', type: 'Manga', year: 1988 },
        ]);
    });

    it('reads a series record: alternate titles, people by role, publishers by kind, the cover', () => {
        expect(parseSeries(SERIES)).toEqual({
            id: '55099564912', url: 'https://www.mangaupdates.com/series/pb8uwds/berserk', title: 'Berserk',
            associated: ['ベルセルク', 'Berserk (Deluxe)'], type: 'Manga', year: 1989, status: '42 Volumes (Ongoing)', completed: false, licensed: true,
            genres: ['Action', 'Seinen'], authors: ['MIURA Kentarou'], artists: ['MIURA Kentarou', 'Studio Gaga'],
            publishers: { original: ['Hakusensha'], english: [{ name: 'Dark Horse', notes: 'Deluxe Edition' }] },
            cover: 'https://cdn.mangaupdates.com/image/i1.jpg', description: 'Guts, a former mercenary...<br>',
        });
    });

    it('calls a shape it does not know no answer', () => {
        expect(parseSearch({ hits: [] })).toBeNull();
        expect(parseSearch(null)).toBeNull();
        expect(parseSeries({ id: 1 })).toBeNull();
        expect(parseSeries('<html>')).toBeNull();
    });
});

describe('asking MangaUpdates', () => {
    const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
        vi.fn(async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

    beforeEach(() => {
        mangaUpdatesPace.gapMs = 0;
        resetMangaUpdatesTurns();
        mocks.findUnique.mockResolvedValue(null);
        mocks.upsert.mockReset().mockResolvedValue({});
    });
    afterEach(() => {
        vi.useRealTimers();
        mangaUpdatesPace.gapMs = 0;
        resetMangaUpdatesTurns();
    });

    it('searches by POST with the title and 10 results, and reads a series by GET', async () => {
        const f = reply(SEARCH);
        expect(await searchMangaUpdates('Berserk', f)).toMatchObject({ ok: true, value: [{ id: '55099564912' }, { id: '12' }] });
        const [url, init] = f.mock.calls[0];
        expect(url).toBe('https://api.mangaupdates.com/v1/series/search');
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body)).toEqual({ search: 'Berserk', perpage: 10 });

        const g = reply(SERIES);
        expect(await getMangaUpdatesSeries('55099564912', g)).toMatchObject({ ok: true, value: { id: '55099564912', title: 'Berserk' } });
        expect(g.mock.calls[0][0]).toBe('https://api.mangaupdates.com/v1/series/55099564912');
    });

    it('answers "no such series" for a 404 or an id that is not one, asking nothing for the latter', async () => {
        expect(await getMangaUpdatesSeries('1', reply({ reason: 'not found' }, 404))).toEqual({ ok: true, value: null });
        const f = reply(SERIES);
        expect(await getMangaUpdatesSeries('../etc', f)).toEqual({ ok: true, value: null });
        expect(f).not.toHaveBeenCalled();
    });

    it('pauses every lookup on a 429 or a 5xx, and asks nothing while paused', async () => {
        expect(await searchMangaUpdates('Berserk', reply({}, 429, { 'Retry-After': '120' }))).toEqual({ ok: false, status: 429 });
        const pause = JSON.parse(mocks.upsert.mock.calls[0][0].create.value);
        expect(mocks.upsert.mock.calls[0][0].where).toEqual({ key: MANGAUPDATES_PAUSE_KEY });
        expect(pause.blockedUntil - pause.updatedAt).toBe(120_000);
        expect(await getMangaUpdatesSeries('1', reply({}, 503))).toEqual({ ok: false, status: 503 });
        expect(mocks.upsert).toHaveBeenCalledTimes(2);

        mocks.findUnique.mockResolvedValue({ value: JSON.stringify({ blockedUntil: Date.now() + 60_000, reason: 'rate_limited', strikes: 1 }) });
        const f = reply(SEARCH);
        expect(await searchMangaUpdates('Berserk', f)).toEqual({ ok: false, paused: true });
        expect(f).not.toHaveBeenCalled();
        expect(isRuntimeSettingKey(MANGAUPDATES_PAUSE_KEY)).toBe(true);
    });

    it('calls no connection or a garbled reply no answer, pausing nothing; gives up after 10 seconds', async () => {
        const down = vi.fn(async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
        expect(await searchMangaUpdates('Berserk', down)).toEqual({ ok: false });
        expect(await searchMangaUpdates('Berserk', vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch)).toEqual({ ok: false, status: 200 });
        expect(mocks.upsert).not.toHaveBeenCalled();
        const timeout = vi.spyOn(AbortSignal, 'timeout');
        await searchMangaUpdates('Berserk', reply(SEARCH));
        expect(timeout).toHaveBeenCalledWith(MANGAUPDATES_TIMEOUT_MS);
        timeout.mockRestore();
    });

    it('spaces calls a second apart', async () => {
        vi.useFakeTimers();
        mangaUpdatesPace.gapMs = 1000;
        resetMangaUpdatesTurns();
        const f = reply(SEARCH);
        const a = searchMangaUpdates('A', f);
        const b = searchMangaUpdates('B', f);
        await vi.advanceTimersByTimeAsync(0);
        expect(f).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(999);
        expect(f).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(f).toHaveBeenCalledTimes(2);
        await Promise.all([a, b]);
    });
});
