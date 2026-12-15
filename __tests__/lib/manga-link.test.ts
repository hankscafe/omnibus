import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn(), setting: vi.fn() }));
vi.mock('@/lib/db', () => ({
    prisma: { series: { findMany: mocks.findMany, updateMany: mocks.updateMany }, systemSetting: { findUnique: mocks.setting } },
}));

import {
    MANGA_LINK_PER_CHUNK, NOT_FOUND_RETRY_MS, REFRESH_AFTER_MS, confirmLink, infoTime, mergedMangaLink, pickMangaUpdatesHit,
    runMangaLinkChunk, samePublisher,
} from '@/lib/manga-link';
import type { MuSearchHit, MuSeries } from '@/lib/mangaupdates';

// v1.4.12-beta.045: each manga series' MangaUpdates link - only manga, only one exact match, the admin's
// link and "none" never replaced, refreshed monthly.
const hit = (over: Partial<MuSearchHit> = {}): MuSearchHit => ({ id: '1', title: 'Berserk', hitTitle: 'Berserk', type: 'Manga', year: 1989, ...over });
const record = (over: Partial<MuSeries> = {}): MuSeries => ({
    id: '1', url: 'https://www.mangaupdates.com/series/x/berserk', title: 'Berserk', associated: [], type: 'Manga', year: 1989, status: null, completed: null,
    licensed: null, genres: [], authors: [], artists: [], publishers: { original: [], english: [{ name: 'Dark Horse', notes: null }] }, cover: null, description: null, ...over,
});

describe('picking the MangaUpdates series', () => {
    const berserk = { name: 'Berserk', year: 1990, publisher: 'Dark Horse Comics' };

    it('takes the one manga-family series with the same name, by its title or the name the search matched', () => {
        expect(pickMangaUpdatesHit([hit()], berserk)?.hit.id).toBe('1');
        expect(pickMangaUpdatesHit([hit({ title: 'Shingeki no Kyojin', hitTitle: 'Attack on Titan' })], { name: 'Attack on Titan', year: 2012, publisher: null })?.hit.title).toBe('Shingeki no Kyojin');
        expect(pickMangaUpdatesHit([hit({ title: 'Kōkaku Kidōtai' })], { name: 'Kokaku Kidotai', year: 1990, publisher: null })).not.toBeNull();
        for (const type of ['Manhwa', 'Manhua', 'OEL']) expect(pickMangaUpdatesHit([hit({ type })], berserk)).not.toBeNull();
    });

    it('never takes a novel, an artbook or a doujinshi, another title, or one of several', () => {
        for (const type of ['Novel', 'Artbook', 'Doujinshi', 'Drama CD', '']) expect(pickMangaUpdatesHit([hit({ type })], berserk)).toBeNull();
        expect(pickMangaUpdatesHit([hit({ title: 'Berserk: The Prototype', hitTitle: 'Berserk Prototype' })], berserk)).toBeNull();
        expect(pickMangaUpdatesHit([hit({ id: '1' }), hit({ id: '2' })], berserk)).toBeNull();
        expect(pickMangaUpdatesHit([hit(), hit()], berserk)?.hit.id).toBe('1');
        expect(pickMangaUpdatesHit([hit()], { name: '!!!', year: 1990, publisher: null })).toBeNull();
    });

    it("takes a later English edition only with its English publisher, and never one listed as starting years after", () => {
        const darkHorse = { name: 'Berserk', year: 2003, publisher: 'Dark Horse Comics' };
        const pick = pickMangaUpdatesHit([hit()], darkHorse)!;
        expect(pick.needsEnglishPublisher).toBe(true);
        expect(confirmLink(record(), darkHorse, pick)).toBe(true);
        expect(confirmLink(record({ publishers: { original: [], english: [{ name: 'VIZ Media', notes: null }] } }), darkHorse, pick)).toBe(false);
        expect(pickMangaUpdatesHit([hit({ year: 2010 })], { name: 'Berserk', year: 2003, publisher: null })).toBeNull();
        expect(pickMangaUpdatesHit([hit()], { name: 'Berserk', year: 1991, publisher: null })?.needsEnglishPublisher).toBe(false);
        expect(pickMangaUpdatesHit([hit()], { name: 'Berserk', year: null, publisher: null })?.needsEnglishPublisher).toBe(false);
        expect(confirmLink(record({ type: 'Novel' }), berserk, { hit: hit(), needsEnglishPublisher: false })).toBe(false);
    });

    it('tells a publisher by its first real word', () => {
        expect(samePublisher('Kodansha USA', 'Kodansha Comics')).toBe(true);
        expect(samePublisher('VIZ Media LLC', 'VIZ Media')).toBe(true);
        expect(samePublisher('Dark Horse Comics', 'Dark Horse Manga')).toBe(true);
        expect(samePublisher('Yen Press', 'Kodansha')).toBe(false);
        expect(samePublisher('', 'Kodansha')).toBe(false);
        expect(samePublisher('Comics', 'Comics')).toBe(false);
    });
});

describe('the MangaUpdates link job', () => {
    const NOW = 1_800_000_000_000;
    const row = (over: Record<string, unknown> = {}) => ({ id: 's1', name: 'Berserk', year: 1990, publisher: 'Dark Horse Comics', mangaLinkBy: null, mangaLinkId: null, mangaInfo: null, ...over });
    const deps = (search: unknown = { ok: true, value: [hit()] }, get: unknown = { ok: true, value: record() }) => ({
        search: vi.fn(async () => search) as never, get: vi.fn(async () => get) as never, now: () => NOW,
    });
    const writes = () => mocks.updateMany.mock.calls.map(c => c[0]);

    beforeEach(() => {
        mocks.findMany.mockReset().mockResolvedValue([]);
        mocks.updateMany.mockReset().mockResolvedValue({ count: 1 });
        mocks.setting.mockReset().mockResolvedValue(null);
    });

    it("reads only manga series, never one whose link the admin said is 'none'", async () => {
        await runMangaLinkChunk(deps());
        const where = mocks.findMany.mock.calls[0][0].where;
        expect(where.isManga).toBe(true);
        expect(where.OR).toEqual([{ mangaLinkBy: null }, { mangaLinkBy: { in: ['NOT_FOUND', 'AUTO', 'ADMIN'] } }]);
    });

    it('links the one match, writing only if no one changed the link meanwhile', async () => {
        mocks.findMany.mockResolvedValue([row()]);
        const d = deps();
        expect(await runMangaLinkChunk(d)).toBe(false);
        expect(d.search).toHaveBeenCalledWith('Berserk');
        expect(d.get).toHaveBeenCalledWith('1');
        const w = writes()[0];
        expect(w.where).toEqual({ id: 's1', mangaLinkBy: null });
        expect(w.data).toMatchObject({ mangaLinkSource: 'MANGAUPDATES', mangaLinkId: '1', mangaLinkBy: 'AUTO' });
        expect(JSON.parse(w.data.mangaInfo)).toMatchObject({ v: 1, fetchedAt: NOW, title: 'Berserk' });
    });

    it('records NOT_FOUND for no single match, and asks again only after 90 days', async () => {
        mocks.findMany.mockResolvedValue([row()]);
        await runMangaLinkChunk(deps({ ok: true, value: [hit({ id: '1' }), hit({ id: '2' })] }));
        expect(writes()[0].data).toEqual({ mangaLinkBy: 'NOT_FOUND', mangaInfo: JSON.stringify({ v: 1, checkedAt: NOW }) });

        mocks.updateMany.mockClear();
        const fresh = deps();
        mocks.findMany.mockResolvedValue([row({ mangaLinkBy: 'NOT_FOUND', mangaInfo: JSON.stringify({ v: 1, checkedAt: NOW - NOT_FOUND_RETRY_MS + 1 }) })]);
        await runMangaLinkChunk(fresh);
        expect(fresh.search).not.toHaveBeenCalled();
        mocks.findMany.mockResolvedValue([row({ mangaLinkBy: 'NOT_FOUND', mangaInfo: JSON.stringify({ v: 1, checkedAt: NOW - NOT_FOUND_RETRY_MS }) })]);
        await runMangaLinkChunk(fresh);
        expect(fresh.search).toHaveBeenCalledTimes(1);
    });

    it('refreshes a link after 30 days without searching again, and never replaces the admin\'s', async () => {
        const old = JSON.stringify({ v: 1, fetchedAt: NOW - REFRESH_AFTER_MS });
        mocks.findMany.mockResolvedValue([row({ mangaLinkBy: 'ADMIN', mangaLinkId: '77', mangaInfo: old }), row({ id: 's2', mangaLinkBy: 'AUTO', mangaLinkId: '1', mangaInfo: JSON.stringify({ v: 1, fetchedAt: NOW - 1000 }) })]);
        const d = deps();
        await runMangaLinkChunk(d);
        expect(d.search).not.toHaveBeenCalled();
        expect(d.get).toHaveBeenCalledTimes(1);
        expect(d.get).toHaveBeenCalledWith('77');
        expect(writes()).toHaveLength(1);
        expect(Object.keys(writes()[0].data)).toEqual(['mangaInfo']);
        expect(writes()[0].where).toEqual({ id: 's1', mangaLinkBy: 'ADMIN' });
    });

    it('forgets an automatic link MangaUpdates no longer has, but keeps an admin\'s', async () => {
        const old = JSON.stringify({ v: 1, fetchedAt: 0 });
        mocks.findMany.mockResolvedValue([row({ mangaLinkBy: 'AUTO', mangaLinkId: '1', mangaInfo: old }), row({ id: 's2', mangaLinkBy: 'ADMIN', mangaLinkId: '2', mangaInfo: old })]);
        await runMangaLinkChunk(deps(undefined, { ok: true, value: null }));
        expect(writes()[0].data).toEqual({ mangaLinkSource: null, mangaLinkId: null, mangaLinkBy: null, mangaInfo: null });
        expect(writes()[1].data).toEqual({ mangaInfo: JSON.stringify({ v: 1, checkedAt: NOW, gone: true }) });
    });

    it('does a chunk at a time and ends the run when MangaUpdates does not answer', async () => {
        mocks.findMany.mockResolvedValue(Array.from({ length: MANGA_LINK_PER_CHUNK + 3 }, (_, i) => row({ id: `s${i}` })));
        expect(await runMangaLinkChunk(deps())).toBe(true);
        expect(writes()).toHaveLength(MANGA_LINK_PER_CHUNK);

        mocks.updateMany.mockClear();
        expect(await runMangaLinkChunk(deps({ ok: false, paused: true }))).toBe(false);
        expect(writes()).toHaveLength(0);
        expect(await runMangaLinkChunk(deps(undefined, { ok: false, status: 503 }))).toBe(false);
        expect(writes()).toHaveLength(0);
    });

    it('does nothing while Settings has MangaUpdates off', async () => {
        mocks.setting.mockResolvedValue({ value: 'false' });
        mocks.findMany.mockResolvedValue([row()]);
        const d = deps();
        expect(await runMangaLinkChunk(d)).toBe(false);
        expect(mocks.findMany).not.toHaveBeenCalled();
        expect(d.search).not.toHaveBeenCalled();
    });

    it("reads an info's time from fetchedAt or checkedAt", () => {
        expect(infoTime(JSON.stringify({ fetchedAt: 5 }))).toBe(5);
        expect(infoTime(JSON.stringify({ checkedAt: 7 }))).toBe(7);
        expect(infoTime('{oops')).toBe(0);
        expect(infoTime(null)).toBe(0);
    });
});

describe('the link a Smart Matcher merge keeps', () => {
    const link = (by: string | null, id = 'x') => ({ mangaLinkSource: by ? 'MANGAUPDATES' : null, mangaLinkId: by ? id : null, mangaLinkBy: by, mangaInfo: by ? '{}' : null });
    it("carries the absorbed row's link when it was set more firmly", () => {
        expect(mergedMangaLink(link(null), link('AUTO', 'a'))).toEqual(link('AUTO', 'a'));
        expect(mergedMangaLink(link('AUTO'), link('ADMIN', 'b'))).toEqual(link('ADMIN', 'b'));
        expect(mergedMangaLink(link('NOT_FOUND'), link('NONE'))).toMatchObject({ mangaLinkBy: 'NONE' });
    });
    it("keeps the kept row's link otherwise", () => {
        expect(mergedMangaLink(link('ADMIN'), link('AUTO'))).toEqual({});
        expect(mergedMangaLink(link('AUTO'), link('AUTO', 'other'))).toEqual({});
        expect(mergedMangaLink(link('AUTO'), null)).toEqual({});
    });
});
