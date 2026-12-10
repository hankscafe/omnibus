import { describe, it, expect } from 'vitest';
import {
    automaticMangaLabel, comicInfoMangaValue, dialogMangaChoice, dialogMangaTypePayload, isMangaType,
    mangaDirection, mangaTypeFromCountry, mangaTypeFromEvidence,
} from '@/lib/manga-type';

// beta.036: Series.mangaType picks a manga series' reading direction. isManga still decides whether a
// series is manga at all; no type is today's behaviour - right-to-left - everywhere.
describe('manga type', () => {
    it('reads a manga with no type right-to-left as before, and only manhwa, manhua and OEL left-to-right', () => {
        expect(mangaDirection({ isManga: true, mangaType: null })).toBe('rtl');
        expect(mangaDirection({ isManga: true })).toBe('rtl');
        expect(mangaDirection({ isManga: true, mangaType: 'MANGA' })).toBe('rtl');
        expect(mangaDirection({ isManga: true, mangaType: 'WEBTOON' })).toBe('rtl'); // unknown = no type
        expect(mangaDirection({ isManga: true, mangaType: 'MANHWA' })).toBe('ltr');
        expect(mangaDirection({ isManga: true, mangaType: 'MANHUA' })).toBe('ltr');
        expect(mangaDirection({ isManga: true, mangaType: 'OEL' })).toBe('ltr');
        // A comic is left-to-right whatever type it kept from when it was flagged.
        expect(mangaDirection({ isManga: false, mangaType: 'MANGA' })).toBe('ltr');
        expect(mangaDirection({ isManga: false, mangaType: null })).toBe('ltr');
    });

    it("writes the engine's <Manga> values: YesAndRightToLeft as before, Yes for the left-to-right types (never No)", () => {
        expect(comicInfoMangaValue({ isManga: false })).toBe('No');
        expect(comicInfoMangaValue({ isManga: true, mangaType: null })).toBe('YesAndRightToLeft');
        expect(comicInfoMangaValue({ isManga: true, mangaType: 'MANGA' })).toBe('YesAndRightToLeft');
        expect(comicInfoMangaValue({ isManga: true, mangaType: 'MANHWA' })).toBe('Yes');
        expect(comicInfoMangaValue({ isManga: true, mangaType: 'OEL' })).toBe('Yes');
    });

    it("maps AniList's country of origin, and nothing for a country that names no type", () => {
        expect(mangaTypeFromCountry('JP')).toBe('MANGA');
        expect(mangaTypeFromCountry('kr')).toBe('MANHWA');
        expect(mangaTypeFromCountry('CN')).toBe('MANHUA');
        expect(mangaTypeFromCountry('TW')).toBe('MANHUA');
        expect(mangaTypeFromCountry('US')).toBeNull();
        expect(mangaTypeFromCountry(null)).toBeNull();
        expect(mangaTypeFromCountry('')).toBeNull();
    });

    it('takes a Manhwa, Webtoon or Manhua genre, then a Korean webtoon publisher, and nothing from a plain manga', () => {
        expect(mangaTypeFromEvidence('["Action","Manhwa"]', null)).toEqual({ mangaType: 'MANHWA', mangaTypeSource: 'GENRE' });
        expect(mangaTypeFromEvidence('["webtoon"]', 'Yen Press')).toEqual({ mangaType: 'MANHWA', mangaTypeSource: 'GENRE' });
        expect(mangaTypeFromEvidence('["Manhua"]', 'Ize Press')).toEqual({ mangaType: 'MANHUA', mangaTypeSource: 'GENRE' });
        expect(mangaTypeFromEvidence('["Shonen"]', 'Ize Press')).toEqual({ mangaType: 'MANHWA', mangaTypeSource: 'PUBLISHER' });
        expect(mangaTypeFromEvidence(null, 'LINE Webtoon')).toEqual({ mangaType: 'MANHWA', mangaTypeSource: 'PUBLISHER' });
        expect(mangaTypeFromEvidence('["Shonen","Manga"]', 'VIZ Media')).toBeNull();
        expect(mangaTypeFromEvidence(null, null)).toBeNull();
        expect(mangaTypeFromEvidence('not json', 'Kodansha')).toBeNull();
        // Both Korean and Chinese genres: no answer from the genres; the publisher may still give one.
        expect(mangaTypeFromEvidence('["Manhwa","Manhua"]', 'Seven Seas')).toBeNull();
        expect(mangaTypeFromEvidence('["Manhwa","Manhua"]', 'Tappytoon')).toEqual({ mangaType: 'MANHWA', mangaTypeSource: 'PUBLISHER' });
    });

    it("starts the dialog on the admin's own type, else Automatic, and sends a type only when the choice changed", () => {
        expect(isMangaType('OEL')).toBe(true);
        expect(isMangaType('WEBTOON')).toBe(false);
        const admin = { mangaType: 'MANHWA', mangaTypeSource: 'ADMIN' };
        const detected = { mangaType: 'MANHWA', mangaTypeSource: 'ANILIST' };
        const blank = { mangaType: null, mangaTypeSource: null };
        expect(dialogMangaChoice(admin)).toBe('MANHWA');
        expect(dialogMangaChoice(detected)).toBe('AUTO');
        expect(dialogMangaChoice(blank)).toBe('AUTO');

        // A save made for something else leaves the type alone.
        expect(dialogMangaTypePayload('AUTO', detected)).toEqual({});
        expect(dialogMangaTypePayload('MANHWA', admin)).toEqual({});
        // Choosing the detected type makes it the admin's; Automatic hands it back.
        expect(dialogMangaTypePayload('MANHWA', detected)).toEqual({ mangaType: 'MANHWA' });
        expect(dialogMangaTypePayload('AUTO', admin)).toEqual({ mangaType: null });
        expect(dialogMangaTypePayload('OEL', blank)).toEqual({ mangaType: 'OEL' });

        expect(automaticMangaLabel(detected)).toBe('Automatic (detected Manhwa)');
        expect(automaticMangaLabel(blank)).toBe('Automatic (not detected: right-to-left)');
        expect(automaticMangaLabel(admin)).toBe('Automatic (let AniList and the genres decide)');
    });
});
