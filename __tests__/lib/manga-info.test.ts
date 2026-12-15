import { describe, it, expect } from 'vitest';
import { alsoKnownAs, mangaInfoView, plainText } from '@/lib/manga-info';

// v1.4.12-beta.048: a series' MangaUpdates info is shown only for a manga series with a live link.
const INFO = JSON.stringify({
    v: 1, fetchedAt: 1, url: 'https://www.mangaupdates.com/series/pb8uwds/berserk', title: 'Berserk', associated: ['ベルセルク', 7, ''],
    type: 'Manga', year: 1989, status: '42 Volumes (Ongoing)', completed: false, licensed: true, genres: ['Action'], authors: ['MIURA Kentarou'],
    artists: ['MIURA Kentarou'], publishers: { original: ['Hakusensha'], english: [{ name: 'Dark Horse', notes: 'Deluxe' }, { name: '' }] }, cover: null,
    description: 'Guts...<br>',
});

describe('the MangaUpdates info shown for a series', () => {
    it('reads a manga series with a live link', () => {
        for (const by of ['AUTO', 'ADMIN']) {
            expect(mangaInfoView({ isManga: true, mangaLinkBy: by, mangaInfo: INFO })).toEqual({
                title: 'Berserk', url: 'https://www.mangaupdates.com/series/pb8uwds/berserk', associated: ['ベルセルク'], type: 'Manga', year: 1989,
                status: '42 Volumes (Ongoing)', completed: false, licensed: true, genres: ['Action'], authors: ['MIURA Kentarou'], artists: ['MIURA Kentarou'],
                originalPublishers: ['Hakusensha'], englishPublishers: [{ name: 'Dark Horse', notes: 'Deluxe' }], description: 'Guts...<br>',
            });
        }
    });

    it('never shows it for a comic, a link said to be none or not found, or a record it cannot read', () => {
        expect(mangaInfoView({ isManga: false, mangaLinkBy: 'AUTO', mangaInfo: INFO })).toBeNull();
        expect(mangaInfoView({ isManga: true, mangaLinkBy: 'NONE', mangaInfo: INFO })).toBeNull();
        expect(mangaInfoView({ isManga: true, mangaLinkBy: 'NOT_FOUND', mangaInfo: JSON.stringify({ v: 1, checkedAt: 1 }) })).toBeNull();
        expect(mangaInfoView({ isManga: true, mangaLinkBy: 'AUTO', mangaInfo: '{oops' })).toBeNull();
        expect(mangaInfoView({ isManga: true, mangaLinkBy: 'AUTO', mangaInfo: JSON.stringify({ v: 2, title: 'X' }) })).toBeNull();
        expect(mangaInfoView(null)).toBeNull();
    });

    it("links only to MangaUpdates' own site", () => {
        const evil = JSON.stringify({ ...JSON.parse(INFO), url: 'javascript:alert(1)' });
        expect(mangaInfoView({ isManga: true, mangaLinkBy: 'AUTO', mangaInfo: evil })?.url).toBeNull();
    });

    it('turns a synopsis into plain text', () => {
        expect(plainText('Guts<br/>is a &quot;mercenary&quot; &amp; <b>more</b>')).toBe('Guts\nis a "mercenary" & more');
        expect(plainText(null)).toBe('');
    });
});

// beta.049: the Smart Matcher offers a manga's other names to search ComicVine / Metron by.
describe('the names a manga is also known as', () => {
    const info = (title: string, associated: string[]) => JSON.stringify({ v: 1, title, associated, publishers: { original: [], english: [] } });

    it('lists its MangaUpdates title and alternate titles in Latin script, without its own name, at most 6', () => {
        const row = { name: 'Shingeki no Kyojin', isManga: true, mangaLinkBy: 'AUTO', mangaInfo: info('Shingeki no Kyojin', ['Attack on Titan', '進撃の巨人', 'L\'Attaque des Titans', 'attack on titan', 'АТАКА ТИТАНОВ']) };
        expect(alsoKnownAs(row)).toEqual(['Attack on Titan', "L'Attaque des Titans"]);
        const many = { name: 'X', isManga: true, mangaLinkBy: 'AUTO', mangaInfo: info('A', ['B', 'C', 'D', 'E', 'F', 'G', 'H']) };
        expect(alsoKnownAs(many)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    });

    it('lists nothing for a comic or a series with no live link', () => {
        expect(alsoKnownAs({ name: 'X', isManga: false, mangaLinkBy: 'AUTO', mangaInfo: info('A', ['B']) })).toEqual([]);
        expect(alsoKnownAs({ name: 'X', isManga: true, mangaLinkBy: 'NONE', mangaInfo: info('A', ['B']) })).toEqual([]);
    });
});

