import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock('@/lib/db', () => ({ prisma: { systemSetting: { findUnique: mocks.findUnique } } }));

import { isListImportSource, mangaRequestsEnabled, requestIsManga, seriesNameOfRequest } from '@/lib/request-manga';

// v1.4.12-beta.040: a request's manga verdict and the manga-requests switch, shared by every request door.
describe("a request's manga verdict", () => {
    it("is its series' flag whenever it has a series - a comic series stays a comic whatever made the request", () => {
        expect(requestIsManga({ metadataSource: 'COMICVINE' }, { isManga: true })).toBe(true);
        expect(requestIsManga({ metadataSource: 'COMICVINE' }, { isManga: false })).toBe(false);
        expect(requestIsManga({ metadataSource: 'ANILIST' }, { isManga: false })).toBe(false);
    });

    it('is manga with no series only for an AniList or MyAnimeList list import', () => {
        expect(requestIsManga({ metadataSource: 'ANILIST' }, null)).toBe(true);
        expect(requestIsManga({ metadataSource: 'MAL' }, undefined)).toBe(true);
        expect(requestIsManga({ metadataSource: 'mal' }, null)).toBe(true);
        expect(requestIsManga({ metadataSource: 'COMICVINE' }, null)).toBe(false);
        expect(requestIsManga({ metadataSource: 'METRON' }, null)).toBe(false);
        expect(requestIsManga({ metadataSource: null }, null)).toBe(false);
        expect(requestIsManga({}, null)).toBe(false);
        expect(isListImportSource('ANILIST')).toBe(true);
        expect(isListImportSource('COMICVINE')).toBe(false);
        expect(isListImportSource(undefined)).toBe(false);
    });
});

describe('the manga-requests switch', () => {
    beforeEach(() => { mocks.findUnique.mockResolvedValue(null); });

    it('is on unless an admin switched it off', async () => {
        mocks.findUnique.mockResolvedValue(null);
        expect(await mangaRequestsEnabled()).toBe(true);
        mocks.findUnique.mockResolvedValue({ key: 'manga_requests_enabled', value: 'true' });
        expect(await mangaRequestsEnabled()).toBe(true);
        mocks.findUnique.mockResolvedValue({ key: 'manga_requests_enabled', value: 'false' });
        expect(await mangaRequestsEnabled()).toBe(false);
        expect(mocks.findUnique).toHaveBeenCalledWith({ where: { key: 'manga_requests_enabled' } });
    });

    it('counts a row that cannot be read as on', async () => {
        mocks.findUnique.mockImplementation(async () => { throw new Error('no table'); });
        expect(await mangaRequestsEnabled()).toBe(true);
    });
});

describe("a request's series name", () => {
    it.each([
        ['Naruto #700', 'Naruto'],
        ['Naruto Vol. 3 (2003)', 'Naruto'],
        ['Berserk v03', 'Berserk'],
        ['One Piece Volume 12', 'One Piece'],
        ['Chainsaw Man Chapter 97', 'Chainsaw Man'],
        ['X-Men v2 #5', 'X-Men'],
        ['Spider-Man 2099 #1', 'Spider-Man 2099'],
        ['Akira (1988)', 'Akira'],
        ['Saga', 'Saga'],
        ['#1', '#1'],
        ['', ''],
    ])('%j is %j', (name, want) => {
        expect(seriesNameOfRequest(name)).toBe(want);
    });
});
