// Which way a manga-family series reads, and what its files' ComicInfo <Manga> says
// (Series.mangaType, beta.036). Series.isManga keeps meaning "route, name and search it as manga";
// the type only picks the reading direction. No type is today's behaviour everywhere - right-to-left -
// so nothing changes for a series until it has one. Twin of omnibus-engine/src/manga_type.rs (the
// <Manga> value).
//   MANGA   Japanese: right-to-left
//   MANHWA  Korean: left-to-right
//   MANHUA  Chinese: left-to-right
//   OEL     original English-language manga: left-to-right ("Yes", not "No": a "No" read back from a
//           file would drop the series' manga flag at a rescan)
// Who set it (Series.mangaTypeSource):
//   ADMIN      chosen in the series dialog - never replaced.
//   ANILIST    AniList's country of origin - asked once, replaced only by the admin.
//   MANGAUPDATES  the series' MangaUpdates link's type (beta.048) - kept up to date with it; under AniList's.
//   GENRE, PUBLISHER  free evidence (a Manhwa/Manhua/Webtoon genre, a Korean webtoon publisher) - kept
//              up to date with that evidence.
//   NOT_FOUND  AniList was asked and had no answer - never asked again; free evidence may still fill it.

export const MANGA_TYPES = ['MANGA', 'MANHWA', 'MANHUA', 'OEL'] as const;
export type MangaType = (typeof MANGA_TYPES)[number];
export type MangaTypeSource = 'ADMIN' | 'ANILIST' | 'MANGAUPDATES' | 'GENRE' | 'PUBLISHER' | 'NOT_FOUND';

export const MANGA_TYPE_LABELS: Record<MangaType, string> = {
    MANGA: 'Manga (right-to-left)',
    MANHWA: 'Manhwa (left-to-right)',
    MANHUA: 'Manhua (left-to-right)',
    OEL: 'OEL (left-to-right)',
};

type Stored = { isManga?: boolean | null; mangaType?: string | null; mangaTypeSource?: string | null };

export function isMangaType(v: unknown): v is MangaType {
    return typeof v === 'string' && (MANGA_TYPES as readonly string[]).includes(v);
}

/** Right-to-left for a manga with no type (today's default) or MANGA; left-to-right for the rest and
 *  for every comic. A value this version doesn't know reads as no type. */
export function mangaDirection(s: Stored): 'rtl' | 'ltr' {
    if (!s.isManga) return 'ltr';
    return isMangaType(s.mangaType) && s.mangaType !== 'MANGA' ? 'ltr' : 'rtl';
}

/** The ComicInfo <Manga> value (the engine writes it; manga_type.rs). */
export function comicInfoMangaValue(s: Stored): 'YesAndRightToLeft' | 'Yes' | 'No' {
    if (!s.isManga) return 'No';
    return mangaDirection(s) === 'rtl' ? 'YesAndRightToLeft' : 'Yes';
}

/** AniList's countryOfOrigin → a type; null for a country that names none. */
export function mangaTypeFromCountry(cc: string | null | undefined): MangaType | null {
    switch ((cc || '').toUpperCase()) {
        case 'JP': return 'MANGA';
        case 'KR': return 'MANHWA';
        case 'CN':
        case 'TW': return 'MANHUA';
        default: return null;
    }
}

// Korean webtoon publishers (lower case, matched as a part of the publisher's name). Manhwa and OEL both
// read left-to-right, so a webtoon platform's own English originals land on the right side too.
const KOREAN_PUBLISHERS = ['ize press', 'lezhin', 'tappytoon', 'webtoon', 'tapas', 'manta'];

function genreWords(genres: string | null | undefined): string[] {
    if (!genres) return [];
    try {
        const parsed = JSON.parse(genres);
        return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === 'string').map(g => g.trim().toLowerCase()) : [];
    } catch {
        return [];
    }
}

/** Free evidence: the series' genres (Metron genres / ComicVine concepts), then its publisher. */
export function mangaTypeFromEvidence(genres: string | null | undefined, publisher: string | null | undefined): { mangaType: MangaType; mangaTypeSource: 'GENRE' | 'PUBLISHER' } | null {
    const words = genreWords(genres);
    const korean = words.some(w => w === 'manhwa' || w === 'webtoon' || w === 'webtoons');
    const chinese = words.some(w => w === 'manhua');
    if (korean !== chinese) return { mangaType: korean ? 'MANHWA' : 'MANHUA', mangaTypeSource: 'GENRE' };
    const pub = (publisher || '').toLowerCase();
    if (pub && KOREAN_PUBLISHERS.some(p => pub.includes(p))) return { mangaType: 'MANHWA', mangaTypeSource: 'PUBLISHER' };
    return null;
}

// How firmly a type was set: the admin's choice over AniList's answer over free evidence over a NOT_FOUND.
const SOURCE_RANK: Record<string, number> = { ADMIN: 5, ANILIST: 4, MANGAUPDATES: 3, GENRE: 2, PUBLISHER: 2, NOT_FOUND: 1 };
const sourceRank = (s: string | null | undefined) => (s ? SOURCE_RANK[s] ?? 0 : 0);

/**
 * When the Smart Matcher merges a folder's row into the series' existing row (match-series), the type the
 * merged row keeps: the absorbed row's when it was set more firmly than the kept row's, else nothing to
 * change. Before beta.041 the absorbed row was deleted with its type - even one the admin picked.
 */
export function mergedMangaType(kept: Stored, absorbed: Stored | null | undefined): { mangaType: string | null; mangaTypeSource: string | null } | Record<string, never> {
    if (!absorbed || sourceRank(absorbed.mangaTypeSource) <= sourceRank(kept.mangaTypeSource)) return {};
    return { mangaType: absorbed.mangaType ?? null, mangaTypeSource: absorbed.mangaTypeSource ?? null };
}

const MU_TYPES: Record<string, MangaType> = { manga: 'MANGA', manhwa: 'MANHWA', manhua: 'MANHUA', oel: 'OEL' };

/** beta.048: the type a MangaUpdates link's record names ("Manhwa" → MANHWA), or null. */
export function mangaTypeFromMangaUpdates(type: string | null | undefined): MangaType | null {
    return MU_TYPES[(type || '').trim().toLowerCase()] ?? null;
}

/** The series dialog's starting choice: the admin's own type, or 'AUTO' for a detected or blank one. */
export function dialogMangaChoice(stored: Stored): string {
    return stored.mangaTypeSource === 'ADMIN' && isMangaType(stored.mangaType) ? stored.mangaType : 'AUTO';
}

/** What the dialog sends: nothing unless the choice changed, null for "Automatic" (hands the type back
 *  to the evidence and AniList). */
export function dialogMangaTypePayload(choice: string, stored: Stored): { mangaType?: string | null } {
    if (choice === dialogMangaChoice(stored)) return {};
    return { mangaType: choice === 'AUTO' ? null : choice };
}

/** "Automatic (...)" in the dialog: what is detected, or the default it reads with. */
export function automaticMangaLabel(stored: Stored): string {
    if (stored.mangaTypeSource === 'ADMIN') return 'Automatic (let AniList and the genres decide)';
    if (isMangaType(stored.mangaType)) return `Automatic (detected ${MANGA_TYPE_LABELS[stored.mangaType].replace(/ \(.*\)$/, '')})`;
    return 'Automatic (not detected: right-to-left)';
}
