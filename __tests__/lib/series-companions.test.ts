// #286: the companions Standardize carries with a series' issues, and the cover URL that follows them.
import { describe, it, expect, vi } from 'vitest';
import path from 'path';

const readdirSync = vi.hoisted(() => vi.fn());
vi.mock('fs-extra', () => ({ default: { readdirSync }, readdirSync }));

import { movedCoverUrl, seriesCompanions } from '@/lib/series-companions';

const OLD = path.join('/data/comics', 'Unknown', 'Batman (2099)');
const NEW = path.join('/data/comics', 'DC Comics', 'Batman (2016)');
const url = (file: string, tail = '') => `/api/library/cover?path=${encodeURIComponent(file)}${tail}`;

describe('seriesCompanions', () => {
    it("lists series.json and the cover names Omnibus writes, whatever their case, and nothing of the user's", () => {
        readdirSync.mockReturnValueOnce(['Batman 1.cbz', 'Cover.JPG', 'series.json', 'notes.txt', 'folder.png', 'scan.jpg']);
        expect(seriesCompanions(OLD)).toEqual(['Cover.JPG', 'folder.png', 'series.json']);
    });

    it('has none for a folder that cannot be read', () => {
        readdirSync.mockImplementationOnce(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); });
        expect(seriesCompanions(OLD)).toEqual([]);
    });
});

describe('movedCoverUrl', () => {
    it('names the moved cover in the new folder, keeping what came after the path', () => {
        expect(movedCoverUrl(url(path.join(OLD, 'cover.jpg'), '&v=3'), OLD, NEW, ['cover.jpg', 'series.json']))
            .toBe(url(path.join(NEW, 'cover.jpg'), '&v=3'));
    });

    it("leaves a provider's cover URL alone", () => {
        expect(movedCoverUrl('https://comicvine.example/cover.jpg', OLD, NEW, ['cover.jpg'])).toBeNull();
        expect(movedCoverUrl(null, OLD, NEW, ['cover.jpg'])).toBeNull();
    });

    it('leaves a cover in another folder alone, even one with the same name', () => {
        expect(movedCoverUrl(url(path.join('/data/comics', 'Elsewhere', 'cover.jpg')), OLD, NEW, ['cover.jpg'])).toBeNull();
    });

    it("leaves the URL alone when its cover stayed (the new folder already had one)", () => {
        expect(movedCoverUrl(url(path.join(OLD, 'cover.jpg')), OLD, NEW, ['series.json'])).toBeNull();
    });
});
