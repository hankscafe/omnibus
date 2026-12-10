// beta.035: a throttled or blocked download service is paused (one SystemSetting row per service), not
// retried straight back into the throttle. The engine twin (service_pause.rs) writes the same JSON.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    rows: new Map<string, string>(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: { systemSetting: { findMany: mocks.findMany, findUnique: mocks.findUnique, upsert: mocks.upsert, deleteMany: mocks.deleteMany } },
}));

import {
    armServicePause, clearServicePauseIfArmedBefore, readServicePauses, parsePause, pauseWindowMs, pauseCapMs,
    serviceOfUrl, serviceOfHoster, servicesOfCandidate, untilNextMidnightMs, isPaused, aboutUntil,
} from '@/lib/service-pause';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date('2026-12-10T14:30:00').getTime();

beforeEach(() => {
    mocks.rows.clear();
    mocks.findMany.mockReset().mockImplementation(async ({ where }: any) =>
        where.key.in.filter((k: string) => mocks.rows.has(k)).map((k: string) => ({ key: k, value: mocks.rows.get(k) })));
    mocks.findUnique.mockReset().mockImplementation(async ({ where }: any) =>
        mocks.rows.has(where.key) ? { key: where.key, value: mocks.rows.get(where.key) } : null);
    mocks.upsert.mockReset().mockImplementation(async ({ where, update }: any) => { mocks.rows.set(where.key, update.value); });
    mocks.deleteMany.mockReset().mockImplementation(async ({ where }: any) => {
        if (mocks.rows.get(where.key) !== where.value) return { count: 0 };
        mocks.rows.delete(where.key);
        return { count: 1 };
    });
});

const stored = (service: string) => JSON.parse(mocks.rows.get(`download_pause_${service}`)!);

describe('the pause windows', () => {
    it('GetComics: Retry-After when sent, else 5 min doubling to an hour; Cloudflare 15 min doubling to 2 h', () => {
        expect(pauseWindowMs('getcomics', 'rate_limited', 1, null, NOW)).toBe(5 * MIN);
        expect(pauseWindowMs('getcomics', 'rate_limited', 2, null, NOW)).toBe(10 * MIN);
        expect(pauseWindowMs('getcomics', 'rate_limited', 5, null, NOW)).toBe(HOUR);
        expect(pauseWindowMs('getcomics', 'rate_limited', 1, 2 * MIN, NOW)).toBe(2 * MIN);
        expect(pauseWindowMs('getcomics', 'cloudflare', 1, null, NOW)).toBe(15 * MIN);
        expect(pauseWindowMs('getcomics', 'cloudflare', 3, null, NOW)).toBe(HOUR);
        expect(pauseWindowMs('getcomics', 'cloudflare', 9, null, NOW)).toBe(2 * HOUR);
    });

    it("PixelDrain: until the next local midnight; Mega: the seconds it says are left, else an hour, at most 6", () => {
        expect(untilNextMidnightMs(NOW)).toBe(9.5 * HOUR);
        expect(pauseWindowMs('pixeldrain', 'quota', 1, null, NOW)).toBe(9.5 * HOUR);
        expect(pauseWindowMs('mega', 'quota', 1, 1234 * 1000, NOW)).toBe(1234 * 1000);
        expect(pauseWindowMs('mega', 'quota', 1, null, NOW)).toBe(HOUR);
        expect(pauseWindowMs('mega', 'quota', 1, 99 * HOUR, NOW)).toBe(6 * HOUR);
        expect(pauseWindowMs('getcomics', 'rate_limited', 1, 1000, NOW)).toBe(MIN);
    });
});

describe('arm', () => {
    it('counts strikes and keeps the later end', async () => {
        const first = await armServicePause('getcomics', 'rate_limited', null, NOW);
        expect(first).toEqual({ blockedUntil: NOW + 5 * MIN, reason: 'rate_limited', since: NOW, strikes: 1, updatedAt: NOW });
        const second = await armServicePause('getcomics', 'rate_limited', null, NOW + MIN);
        expect(second).toMatchObject({ blockedUntil: NOW + 11 * MIN, strikes: 2, since: NOW, updatedAt: NOW + MIN });
        // A short Retry-After never shortens the pause that's running.
        const third = await armServicePause('getcomics', 'rate_limited', MIN, NOW + 2 * MIN);
        expect(third!.blockedUntil).toBe(NOW + 11 * MIN);
        expect(stored('getcomics').strikes).toBe(3);
    });

    it('keeps each service on its own row', async () => {
        await armServicePause('pixeldrain', 'quota', null, NOW);
        await armServicePause('getcomics', 'cloudflare', null, NOW);
        expect(stored('pixeldrain').reason).toBe('quota');
        expect(stored('getcomics').reason).toBe('cloudflare');
        const pauses = await readServicePauses(NOW + MIN);
        expect(Object.keys(pauses).sort()).toEqual(['getcomics', 'pixeldrain']);
        expect(await readServicePauses(NOW + 10 * HOUR)).toEqual({});
    });

    it('is best effort: a database error arms nothing and throws nothing', async () => {
        mocks.findUnique.mockRejectedValueOnce(new Error('locked'));
        await expect(armServicePause('getcomics', 'rate_limited', null, NOW)).resolves.toBeNull();
    });
});

describe('read', () => {
    it('a corrupt row is not paused; an end past the cap reads as the cap', async () => {
        expect(parsePause('getcomics', '{nope', NOW)).toBeNull();
        expect(parsePause('getcomics', JSON.stringify({ blockedUntil: NOW + MIN, reason: 'nap' }), NOW)).toBeNull();
        expect(parsePause('getcomics', JSON.stringify({ blockedUntil: 'soon', reason: 'quota' }), NOW)).toBeNull();
        const far = parsePause('getcomics', JSON.stringify({ blockedUntil: NOW + 50 * HOUR, reason: 'rate_limited', since: NOW, strikes: 2, updatedAt: NOW }), NOW);
        expect(far!.blockedUntil).toBe(NOW + pauseCapMs('getcomics', 'rate_limited'));
        mocks.rows.set('download_pause_mega', 'garbage');
        expect(await readServicePauses(NOW)).toEqual({});
        expect(isPaused(null, NOW)).toBe(false);
    });

    it('a failed read is "nothing paused"', async () => {
        mocks.findMany.mockRejectedValueOnce(new Error('locked'));
        expect(await readServicePauses(NOW)).toEqual({});
    });
});

describe('clear', () => {
    it('only a success that started after the last arm ends the pause', async () => {
        await armServicePause('pixeldrain', 'quota', null, NOW);
        expect(await clearServicePauseIfArmedBefore('pixeldrain', NOW - 1)).toBe(false);
        expect(mocks.rows.has('download_pause_pixeldrain')).toBe(true);
        expect(await clearServicePauseIfArmedBefore('pixeldrain', NOW)).toBe(true);
        expect(mocks.rows.has('download_pause_pixeldrain')).toBe(false);
        expect(await clearServicePauseIfArmedBefore('pixeldrain', NOW)).toBe(false);
    });

    it('loses quietly to an arm that lands meanwhile (compare-and-swap)', async () => {
        await armServicePause('mega', 'quota', null, NOW);
        mocks.findUnique.mockImplementationOnce(async ({ where }: any) => {
            const row = { key: where.key, value: mocks.rows.get(where.key) };
            mocks.rows.set(where.key, JSON.stringify({ ...stored('mega'), strikes: 2 })); // the arm lands
            return row;
        });
        expect(await clearServicePauseIfArmedBefore('mega', NOW + MIN)).toBe(false);
        expect(stored('mega').strikes).toBe(2);
    });
});

describe('which service a link needs', () => {
    it('GetComics, PixelDrain and Mega by host; the CDN is never paused', () => {
        expect(serviceOfUrl('https://getcomics.org/dls/abc')).toBe('getcomics');
        expect(serviceOfUrl('https://www.getcomics.org/dls/abc')).toBe('getcomics');
        expect(serviceOfUrl('https://comicfiles.ru/x.cbz')).toBeNull();
        expect(serviceOfUrl('https://pixeldrain.com/u/x')).toBe('pixeldrain');
        expect(serviceOfUrl('https://mega.nz/file/x')).toBe('mega');
        expect(serviceOfUrl('https://notgetcomics.org/x')).toBeNull();
        expect(serviceOfUrl('not a url')).toBeNull();
        expect(serviceOfHoster('getcomics_main')).toBe('getcomics');
        expect(serviceOfHoster('getcomics_direct')).toBeNull();
        expect(serviceOfHoster('mediafire')).toBeNull();
    });

    it('a mirror behind GetComics\' /dls/ redirect needs GetComics too', () => {
        expect(servicesOfCandidate('https://getcomics.org/dls/pd', 'pixeldrain').sort()).toEqual(['getcomics', 'pixeldrain']);
        expect(servicesOfCandidate('https://comicfiles.ru/x.cbz', 'getcomics_direct')).toEqual([]);
        expect(servicesOfCandidate('https://www.mediafire.com/x', 'mediafire')).toEqual([]);
    });

    it('says how long is left in words', () => {
        expect(aboutUntil(NOW + 25 * MIN, NOW)).toBe('in about 25 minutes');
        expect(aboutUntil(NOW + 30 * 1000, NOW)).toBe('in about 1 minute');
        expect(aboutUntil(NOW + 9.5 * HOUR, NOW)).toBe('in about 10 hours');
    });
});
