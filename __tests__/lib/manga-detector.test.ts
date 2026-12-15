import { describe, it, expect, vi, beforeEach } from 'vitest';
import { detectManga } from '../../src/lib/manga-detector';
import { aniListPace, resetAniListTurns } from '../../src/lib/anilist-manga';
import { Logger } from '../../src/lib/logger';

const fetchMock = vi.fn();
global.fetch = fetchMock;

// 1. Hoist the mock function
const mocks = vi.hoisted(() => ({
    findManySettings: vi.fn(),
    recordMangaVerdict: vi.fn(),
}));
vi.mock('@/lib/manga-verdict', () => ({ recordMangaVerdict: mocks.recordMangaVerdict }));

// 2. Mock the Prisma database so it doesn't crash looking for a DATABASE_URL
vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { findMany: mocks.findManySettings }
    }
}));

describe('Logic: Manga Detector', () => {
    beforeEach(() => {
        // Return an empty array so the detector falls back to its default publisher lists
        mocks.findManySettings.mockResolvedValue([]);
    });

    it('should return true immediately if the publisher is explicitly a Manga publisher', async () => {
        const metadata = { publisher: { name: 'VIZ Media LLC' }, concepts: [] } as any;
        
        const result = await detectManga(metadata);
        
        expect(result).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled(); 
    });

    it('should return true if the publisher is generic, but ComicVine tags it with a Manga concept', async () => {
        const metadata = { 
            publisher: { name: 'Unknown' }, 
            concepts: [{ name: 'Superhero' }, { name: 'Manga' }] 
        } as any;
        
        const result = await detectManga(metadata);
        
        expect(result).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled(); 
    });

    it('should fallback to AniList API and return true if AniList confirms it', async () => {
        const metadata = { 
            name: 'Naruto', 
            publisher: { name: '' }, 
            year: 1999
        } as any;
        
        const mockResponseData = { 
            data: { 
                Page: { 
                    media: [
                        { 
                            title: { english: 'Naruto', romaji: 'Naruto' },
                            startDate: { year: 1999 },
                            format: 'MANGA',
                            countryOfOrigin: 'JP'
                        }
                    ] 
                } 
            } 
        };

        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => mockResponseData,
            text: async () => JSON.stringify(mockResponseData)
        });

        const result = await detectManga(metadata);
        
        expect(result).toBe(true);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('detects manga from provider genres (Metron genre / Series.genres) without network calls', async () => {
        const metadata = {
            name: 'Attack on Titan',
            publisher: { name: 'Unknown' },
            genres: ['Action', 'Manga']
        } as any;

        const result = await detectManga(metadata);

        expect(result).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not treat non-manga genres as a manga signal', async () => {
        // Western publisher bypass keeps this off AniList; genres alone must not flip it.
        const metadata = {
            name: 'Saga',
            publisher: { name: 'Image Comics' },
            genres: ['Science Fiction', 'Fantasy']
        } as any;

        const result = await detectManga(metadata);

        expect(result).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('should return false if publisher, concepts, and AniList all fail to detect Manga', async () => {
        const metadata = { 
            name: 'Batman',
            publisher: { name: 'DC Comics' }, 
            concepts: [{ name: 'Superhero' }] 
        } as any;
        
        fetchMock.mockResolvedValueOnce({
            ok: true,
            status: 200,
            json: async () => ({ data: { Page: { media: [] } } }),
            text: async () => JSON.stringify({ data: { Page: { media: [] } } })
        });

        const result = await detectManga(metadata);
        
        expect(result).toBe(false);
    });
});

// v1.4.12-beta.039: AniList's own rules (anilist-manga.ts) and its silence.
describe('Manga Detector: AniList', () => {
    const answer = (media: unknown[], status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => ({ data: { Page: { media } } }) });

    beforeEach(() => {
        fetchMock.mockReset();
        mocks.findManySettings.mockResolvedValue([]);
        aniListPace.gapMs = 0;
        resetAniListTurns();
    });

    it('a Western publisher never asks AniList, whatever the title', async () => {
        for (const publisher of ['Marvel Comics', 'DC Comics', 'Image Comics']) {
            expect(await detectManga({ name: 'Monster', publisher: { name: publisher }, year: 0 })).toBe(false);
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a light novel or a Western entry of the same name never makes a title manga', async () => {
        fetchMock.mockResolvedValueOnce(answer([{ title: { english: 'Saga', romaji: 'Saga' }, format: 'MANGA', countryOfOrigin: 'US', startDate: { year: 2012 } }]));
        expect(await detectManga({ name: 'Saga', publisher: { name: 'Other' }, year: 2012 })).toBe(false);
        fetchMock.mockResolvedValueOnce(answer([{ title: { english: 'Saga', romaji: 'Saga' }, format: 'NOVEL', countryOfOrigin: 'JP', startDate: { year: 2012 } }]));
        expect(await detectManga({ name: 'Saga', publisher: { name: 'Other' }, year: 2012 })).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('AniList not answering leaves the title a comic and says so, without throwing', async () => {
        const log = vi.spyOn(Logger, 'log');
        fetchMock.mockResolvedValueOnce(answer([], 503));
        expect(await detectManga({ name: 'Naruto', publisher: { name: '' }, year: 1999 })).toBe(false);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('AniList didn\'t answer for "Naruto" (HTTP 503): left as a comic for now.'), 'warn');
        fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
        expect(await detectManga({ name: 'Naruto', publisher: { name: '' }, year: 1999 })).toBe(false);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('(no connection)'), 'warn');
        log.mockRestore();
    });
});

// v1.4.12-beta.042: with a provider volume's key, the detector keeps what it decided and why - an UNKNOWN
// too, so a later beta can ask about it again. Without a key it keeps nothing.
describe('Manga Detector: the verdict it keeps', () => {
    const key = { metadataSource: 'COMICVINE', volumeId: '4050' };
    const answer = (media: unknown[], status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => ({ data: { Page: { media } } }) });
    const kept = () => mocks.recordMangaVerdict.mock.calls.at(-1);

    beforeEach(() => {
        fetchMock.mockReset();
        mocks.recordMangaVerdict.mockReset().mockResolvedValue(undefined);
        mocks.findManySettings.mockResolvedValue([]);
        aniListPace.gapMs = 0;
        resetAniListTurns();
    });

    it('keeps a manga publisher, a manga concept and a Western publisher with their reasons', async () => {
        expect(await detectManga({ name: 'X', publisher: { name: 'VIZ Media' }, verdictKey: key })).toBe(true);
        expect(kept()).toEqual([key, { verdict: 'MANGA', source: 'PUBLISHER', evidence: 'publisher "VIZ Media"' }]);
        expect(await detectManga({ name: 'X', publisher: { name: 'Unknown' }, concepts: [{ name: 'Manga' }], verdictKey: key })).toBe(true);
        expect(kept()?.[1]).toMatchObject({ verdict: 'MANGA', source: 'CONCEPT' });
        expect(await detectManga({ name: 'Batman', publisher: { name: 'DC Comics' }, verdictKey: key })).toBe(false);
        expect(kept()).toEqual([key, { verdict: 'COMIC', source: 'WESTERN', evidence: 'publisher "DC Comics"' }]);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("keeps AniList's answer with its type", async () => {
        fetchMock.mockResolvedValueOnce(answer([{ id: 105398, title: { english: 'Solo Leveling', romaji: 'Na Honjaman Level Up' }, format: 'MANGA', countryOfOrigin: 'KR', startDate: { year: 2018 } }]));
        expect(await detectManga({ name: 'Solo Leveling', publisher: { name: 'Other' }, year: 2021, verdictKey: key })).toBe(true);
        expect(kept()).toEqual([key, { verdict: 'MANGA', source: 'ANILIST', mangaType: 'MANHWA', evidence: 'AniList 105398 (KR)' }]);
    });

    it('keeps an UNKNOWN when AniList knew nothing or did not answer - still filed as a comic', async () => {
        fetchMock.mockResolvedValueOnce(answer([]));
        expect(await detectManga({ name: 'Saga', publisher: { name: 'Other' }, year: 2012, verdictKey: key })).toBe(false);
        expect(kept()).toEqual([key, { verdict: 'UNKNOWN', source: 'ANILIST', evidence: 'not on AniList' }]);
        fetchMock.mockResolvedValueOnce(answer([], 503));
        expect(await detectManga({ name: 'Saga', publisher: { name: 'Other' }, year: 2012, verdictKey: key })).toBe(false);
        expect(kept()).toEqual([key, { verdict: 'UNKNOWN', source: 'ANILIST', evidence: "AniList didn't answer (HTTP 503)" }]);
    });

    it('keeps nothing without a key', async () => {
        await detectManga({ name: 'X', publisher: { name: 'VIZ Media' } });
        await detectManga({ name: 'X', publisher: { name: 'VIZ Media' }, verdictKey: null });
        expect(mocks.recordMangaVerdict).not.toHaveBeenCalled();
    });
});

// v1.4.12-beta.051: for a publisher of both comics and manga, AniList may match a later English edition.
describe('Manga Detector: a publisher of both comics and manga', () => {
    const berserk = { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: { Page: { media: [{ id: 30002, title: { english: 'Berserk', romaji: 'Berserk' }, format: 'MANGA', countryOfOrigin: 'JP', startDate: { year: 1989 } }] } } }) };

    beforeEach(() => {
        fetchMock.mockReset();
        mocks.findManySettings.mockResolvedValue([]);
        mocks.recordMangaVerdict.mockReset().mockResolvedValue(undefined);
        aniListPace.gapMs = 0;
        resetAniListTurns();
    });

    it("takes Dark Horse's 2003 Berserk as the 1989 manga", async () => {
        fetchMock.mockResolvedValueOnce(berserk);
        expect(await detectManga({ name: 'Berserk', publisher: { name: 'Dark Horse Comics' }, year: 2003 })).toBe(true);
    });

    it('but not for a publisher on no list', async () => {
        fetchMock.mockResolvedValueOnce(berserk);
        expect(await detectManga({ name: 'Berserk', publisher: { name: 'Small Press' }, year: 2003 })).toBe(false);
    });
});

