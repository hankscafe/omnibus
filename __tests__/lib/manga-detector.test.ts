import { describe, it, expect, vi, beforeEach } from 'vitest';
import { detectManga } from '../../src/lib/manga-detector';
import { aniListPace, resetAniListTurns } from '../../src/lib/anilist-manga';
import { Logger } from '../../src/lib/logger';

const fetchMock = vi.fn();
global.fetch = fetchMock;

// 1. Hoist the mock function
const mocks = vi.hoisted(() => ({
    findManySettings: vi.fn()
}));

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
