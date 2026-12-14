import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ updateMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), upsert: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { mangaVerdict: { updateMany: mocks.updateMany, findUnique: mocks.findUnique, create: mocks.create, upsert: mocks.upsert } } }));

import { mangaVerdictKey, recordMangaVerdict, setAdminMangaVerdict } from '@/lib/manga-verdict';

// v1.4.12-beta.042: a provider volume's manga verdict is kept, under two rules: an admin's is never
// replaced, and a decided one never goes back to UNKNOWN.
describe('the key a verdict is kept under', () => {
    it('is a ComicVine or Metron volume id', () => {
        expect(mangaVerdictKey('COMICVINE', 4050)).toEqual({ metadataSource: 'COMICVINE', volumeId: '4050' });
        expect(mangaVerdictKey('metron', '77')).toEqual({ metadataSource: 'METRON', volumeId: '77' });
        expect(mangaVerdictKey(null, '12')).toEqual({ metadataSource: 'COMICVINE', volumeId: '12' });
    });

    it('is nothing for a title-level request, a placeholder, no id or another source', () => {
        for (const [source, id] of [['COMICVINE', '0'], ['COMICVINE', 0], ['COMICVINE', ''], ['COMICVINE', null], ['COMICVINE', 'unmatched_9f1'], ['ANILIST', '5'], ['MAL', '5'], ['LOCAL', '5']] as const) {
            expect(mangaVerdictKey(source, id)).toBeNull();
        }
    });
});

describe('keeping a verdict', () => {
    const key = { metadataSource: 'COMICVINE', volumeId: '4050' };

    beforeEach(() => {
        mocks.updateMany.mockResolvedValue({ count: 0 });
        mocks.findUnique.mockResolvedValue(null);
        mocks.create.mockResolvedValue({});
    });

    it('updates a row nothing protects, and only that', async () => {
        mocks.updateMany.mockResolvedValue({ count: 1 });
        await recordMangaVerdict(key, { verdict: 'MANGA', source: 'PUBLISHER', evidence: 'publisher "VIZ Media"' });
        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: { ...key, source: { not: 'ADMIN' } },
            data: expect.objectContaining({ verdict: 'MANGA', source: 'PUBLISHER', mangaType: null, evidence: 'publisher "VIZ Media"', checkedAt: expect.any(Date) }),
        });
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it('lets an UNKNOWN replace only another UNKNOWN', async () => {
        await recordMangaVerdict(key, { verdict: 'UNKNOWN', source: 'ANILIST', evidence: 'not on AniList' });
        expect(mocks.updateMany.mock.calls[0][0].where).toEqual({ ...key, source: { not: 'ADMIN' }, verdict: 'UNKNOWN' });
    });

    it('creates the row when there is none', async () => {
        await recordMangaVerdict(key, { verdict: 'MANGA', source: 'ANILIST', mangaType: 'MANHWA', evidence: 'AniList 105398 (KR)' });
        expect(mocks.findUnique).toHaveBeenCalledWith({ where: { metadataSource_volumeId: key }, select: { id: true } });
        expect(mocks.create).toHaveBeenCalledWith({ data: expect.objectContaining({ ...key, verdict: 'MANGA', source: 'ANILIST', mangaType: 'MANHWA' }) });
    });

    it("never replaces an admin's row, or a decided one with UNKNOWN", async () => {
        mocks.findUnique.mockResolvedValue({ id: 'v1' });
        await recordMangaVerdict(key, { verdict: 'COMIC', source: 'WESTERN' });
        await recordMangaVerdict(key, { verdict: 'UNKNOWN', source: 'ANILIST' });
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it("never writes an admin's verdict itself, and keeps nothing without a key", async () => {
        await recordMangaVerdict(key, { verdict: 'MANGA', source: 'ADMIN' });
        await recordMangaVerdict(null, { verdict: 'MANGA', source: 'PUBLISHER' });
        expect(mocks.updateMany).not.toHaveBeenCalled();
        expect(mocks.create).not.toHaveBeenCalled();
    });

    it('keeps the evidence short and never throws', async () => {
        await recordMangaVerdict(key, { verdict: 'COMIC', source: 'WESTERN', evidence: 'x'.repeat(500) });
        expect(mocks.create.mock.calls[0][0].data.evidence).toHaveLength(200);
        mocks.updateMany.mockImplementation(async () => { throw new Error('no such table'); });
        await expect(recordMangaVerdict(key, { verdict: 'COMIC', source: 'WESTERN' })).resolves.toBeUndefined();
    });
});

// beta.043: an admin's word is written as ADMIN over whatever is there.
describe("keeping an admin's verdict", () => {
    const key = { metadataSource: 'METRON', volumeId: '77' };
    beforeEach(() => { mocks.upsert.mockResolvedValue({}); });

    it('writes MANGA or COMIC as ADMIN, over anything', async () => {
        await setAdminMangaVerdict(key, true);
        expect(mocks.upsert).toHaveBeenCalledWith({
            where: { metadataSource_volumeId: key },
            update: expect.objectContaining({ verdict: 'MANGA', source: 'ADMIN', evidence: 'set by an admin' }),
            create: expect.objectContaining({ ...key, verdict: 'MANGA', source: 'ADMIN' }),
        });
        await setAdminMangaVerdict(key, false);
        expect(mocks.upsert.mock.calls.at(-1)?.[0].update).toMatchObject({ verdict: 'COMIC', source: 'ADMIN' });
    });

    it('does nothing without a key and never throws', async () => {
        await setAdminMangaVerdict(null, true);
        expect(mocks.upsert).not.toHaveBeenCalled();
        mocks.upsert.mockImplementation(async () => { throw new Error('no table'); });
        await expect(setAdminMangaVerdict(key, true)).resolves.toBeUndefined();
    });
});

