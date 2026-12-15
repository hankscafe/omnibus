import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), upsert: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { systemSetting: { findUnique: mocks.findUnique, upsert: mocks.upsert } } }));
vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));

import {
    ANILIST_PAUSE_CAP_MS, ANILIST_PAUSE_KEY, ANILIST_TIMEOUT_MS, aniListPace, aniListPauseWindowMs, aniListSearchTitle, askAniList,
    matchAniListMedia, nextAniListPause, normalizeMangaTitle, parseAniListPause, resetAniListTurns, type AniListMedia,
} from '@/lib/anilist-manga';
import { isRuntimeSettingKey } from '@/lib/runtime-setting-keys';

// v1.4.12-beta.039: one AniList question for "is this a manga?", shared by the detector and the type
// fill, with the engine's twin held to the same table.
type Case = { why: string; title: string; year: number; media: AniListMedia[]; country: string | null; laterEditionOk?: boolean };
const table: { normalize: [string, string][]; search: [string, string][]; cases: Case[] } = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'omnibus-engine', 'tests', 'fixtures', 'manga_anilist_match.json'), 'utf8'),
);
const MINUTE = 60_000;

describe('the shared AniList table (the engine reads it too)', () => {
    it.each(table.normalize)('normalises %j to %j', (input, want) => {
        expect(normalizeMangaTitle(input)).toBe(want);
    });

    it.each(table.search)('searches AniList for %j as %j', (input, want) => {
        expect(aniListSearchTitle(input)).toBe(want);
    });

    it('has enough cases', () => {
        expect(table.cases.length).toBeGreaterThanOrEqual(15);
    });

    it.each(table.cases.map(c => [c.why, c] as const))('%s', (_why, c) => {
        expect(matchAniListMedia(c.media, c.title, c.year, { laterEditionOk: c.laterEditionOk })?.country ?? null).toBe(c.country);
    });
});

describe('asking AniList', () => {
    const reply = (media: unknown[], status = 200, headers: Record<string, string> = {}) =>
        vi.fn(async () => new Response(JSON.stringify({ data: { Page: { media } } }), { status, headers })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const naruto = { id: 30011, title: { english: 'Naruto', romaji: 'NARUTO' }, synonyms: [], format: 'MANGA', countryOfOrigin: 'JP', startDate: { year: 1999 } };

    beforeEach(() => {
        aniListPace.gapMs = 0;
        resetAniListTurns();
        mocks.findUnique.mockReset().mockResolvedValue(null);
        mocks.upsert.mockReset().mockResolvedValue({});
    });
    afterEach(() => {
        vi.useRealTimers();
        aniListPace.gapMs = 0;
        resetAniListTurns();
    });

    it('finds a Japanese, Korean, Chinese or Taiwanese manga and asks for what the rules need', async () => {
        const f = reply([naruto]);
        expect(await askAniList('Naruto', 1999, f)).toEqual({ ok: true, match: { id: 30011, country: 'JP' } });
        const [url, init] = f.mock.calls[0];
        expect(url).toBe('https://graphql.anilist.co');
        const body = JSON.parse(init.body);
        for (const field of ['synonyms', 'format', 'countryOfOrigin', 'startDate', 'perPage: 10']) expect(body.query).toContain(field);
        expect(body.variables).toEqual({ search: 'Naruto' });
    });

    it('searches without the edition word and the year, and matches on the full rules', async () => {
        const f = reply([{ ...naruto, title: { english: 'Berserk', romaji: 'Berserk' }, startDate: { year: 1989 } }]);
        expect(await askAniList('Berserk Deluxe Edition (2019)', 1990, f)).toEqual({ ok: true, match: { id: 30011, country: 'JP' } });
        expect(JSON.parse(f.mock.calls[0][1].body).variables).toEqual({ search: 'Berserk' });
    });

    it('never asks about a title of punctuation only', async () => {
        const f = reply([naruto]);
        expect(await askAniList('!!!', 2020, f)).toEqual({ ok: true, match: null });
        expect(f).not.toHaveBeenCalled();
    });

    it('gives up after 10 seconds', async () => {
        const timeout = vi.spyOn(AbortSignal, 'timeout');
        await askAniList('Naruto', 1999, reply([naruto]));
        expect(timeout).toHaveBeenCalledWith(ANILIST_TIMEOUT_MS);
        expect(ANILIST_TIMEOUT_MS).toBe(10_000);
        timeout.mockRestore();
    });

    it('calls a 429 unknown and pauses every AniList lookup for its Retry-After', async () => {
        const before = Date.now();
        expect(await askAniList('Naruto', 1999, reply([], 429, { 'Retry-After': '90' }))).toEqual({ ok: false, status: 429 });
        expect(mocks.upsert).toHaveBeenCalledTimes(1);
        const { where, create } = mocks.upsert.mock.calls[0][0];
        expect(where).toEqual({ key: ANILIST_PAUSE_KEY });
        const pause = JSON.parse(create.value);
        expect(pause).toMatchObject({ reason: 'rate_limited', strikes: 1 });
        expect(pause.blockedUntil).toBeGreaterThanOrEqual(before + 90_000);
        expect(pause.blockedUntil).toBeLessThanOrEqual(Date.now() + 90_000);
    });

    it('never asks while paused, and asks again once the pause is over', async () => {
        const f = reply([naruto]);
        mocks.findUnique.mockResolvedValue({ key: ANILIST_PAUSE_KEY, value: JSON.stringify({ blockedUntil: Date.now() + 5 * MINUTE, reason: 'rate_limited', since: 1, strikes: 1, updatedAt: 1 }) });
        expect(await askAniList('Naruto', 1999, f)).toEqual({ ok: false, paused: true });
        expect(f).not.toHaveBeenCalled();
        expect(mocks.findUnique).toHaveBeenCalledWith({ where: { key: ANILIST_PAUSE_KEY } });

        mocks.findUnique.mockResolvedValue({ key: ANILIST_PAUSE_KEY, value: JSON.stringify({ blockedUntil: Date.now() - 1000, reason: 'rate_limited', since: 1, strikes: 1, updatedAt: 1 }) });
        expect(await askAniList('Naruto', 1999, f)).toEqual({ ok: true, match: { id: 30011, country: 'JP' } });
    });

    it('calls a server error, a garbled reply or no connection unknown, and pauses nothing', async () => {
        expect(await askAniList('Naruto', 1999, reply([], 503))).toEqual({ ok: false, status: 503 });
        const garbled = vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
        expect(await askAniList('Naruto', 1999, garbled)).toEqual({ ok: false, status: 200 });
        const down = vi.fn(async () => { throw new Error('ECONNRESET'); }) as unknown as typeof fetch;
        expect(await askAniList('Naruto', 1999, down)).toEqual({ ok: false });
        expect(mocks.upsert).not.toHaveBeenCalled();
    });

    it('a pause that cannot be read is no pause', async () => {
        mocks.findUnique.mockRejectedValue(new Error('no such table'));
        expect(await askAniList('Naruto', 1999, reply([naruto]))).toEqual({ ok: true, match: { id: 30011, country: 'JP' } });
    });

    it('spaces lookups 2 seconds apart, in the order they were asked', async () => {
        vi.useFakeTimers();
        aniListPace.gapMs = 2000;
        resetAniListTurns();
        const f = reply([naruto]);
        const first = askAniList('Naruto', 1999, f);
        const second = askAniList('Naruto', 1999, f);
        await vi.advanceTimersByTimeAsync(0);
        expect(f).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1999);
        expect(f).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(f).toHaveBeenCalledTimes(2);
        await Promise.all([first, second]);
    });
});

describe("AniList's pause", () => {
    const now = 1_000_000_000_000;

    it('lasts the Retry-After, or a minute doubling with each 429 in a row, within 1-15 minutes', () => {
        expect(aniListPauseWindowMs(1)).toBe(MINUTE);
        expect(aniListPauseWindowMs(2)).toBe(2 * MINUTE);
        expect(aniListPauseWindowMs(4)).toBe(8 * MINUTE);
        expect(aniListPauseWindowMs(5)).toBe(ANILIST_PAUSE_CAP_MS);
        expect(aniListPauseWindowMs(99)).toBe(ANILIST_PAUSE_CAP_MS);
        expect(aniListPauseWindowMs(1, 90_000)).toBe(90_000);
        expect(aniListPauseWindowMs(1, 5_000)).toBe(MINUTE);
        expect(aniListPauseWindowMs(1, 10 * ANILIST_PAUSE_CAP_MS)).toBe(ANILIST_PAUSE_CAP_MS);
        expect(ANILIST_PAUSE_CAP_MS).toBe(15 * MINUTE);
    });

    it('counts a 429 soon after the last pause as the next strike, and a late one as a new run', () => {
        const first = nextAniListPause(null, null, now);
        expect(first).toEqual({ blockedUntil: now + MINUTE, reason: 'rate_limited', since: now, strikes: 1, updatedAt: now });
        const second = nextAniListPause(first, null, now + 2 * MINUTE);
        expect(second).toMatchObject({ strikes: 2, since: now, blockedUntil: now + 4 * MINUTE });
        const later = second.blockedUntil + ANILIST_PAUSE_CAP_MS;
        expect(nextAniListPause(second, null, later - 1).strikes).toBe(3);
        expect(nextAniListPause(second, null, later)).toMatchObject({ strikes: 1, since: later });
        const long = nextAniListPause(null, 10 * MINUTE, now);
        expect(nextAniListPause(long, 60_000, now + 1000)).toMatchObject({ blockedUntil: now + 10 * MINUTE, strikes: 2 });
    });

    it('reads a missing, corrupt or foreign row as no pause, and an end past the cap as the cap', () => {
        expect(parseAniListPause(null, now)).toBeNull();
        expect(parseAniListPause('{oops', now)).toBeNull();
        expect(parseAniListPause(JSON.stringify({ blockedUntil: 1, reason: 'quota' }), now)).toBeNull();
        const far = JSON.stringify({ blockedUntil: now + 50 * ANILIST_PAUSE_CAP_MS, reason: 'rate_limited', since: now, strikes: 2, updatedAt: now });
        expect(parseAniListPause(far, now)?.blockedUntil).toBe(now + ANILIST_PAUSE_CAP_MS);
    });

    it('is a row the Settings page never writes back', () => {
        expect(isRuntimeSettingKey(ANILIST_PAUSE_KEY)).toBe(true);
    });
});
