// The one manga classifier (v1.4.12-beta.044) Discover's New Releases and Popular, For You and the request
// routes share - twin of omnibus-engine/src/manga_verdict.rs, both held to
// omnibus-engine/tests/fixtures/manga_verdict_parity.json. Pure: the caller gathers the facts.
//
// Tiers, first that speaks wins:
//   1. the admin's word (an ADMIN verdict for the volume, or the library series' ADMIN flag) - either way;
//   2. a library series with this id flagged manga: library knowledge can hide, only an admin un-hides;
//   3. a publisher on the manga list;
//   4. a manga concept (ComicVine) or genre (Metron), accents ignored ("Shōnen");
//   5. a publisher on the Western list: a comic;
//   6. a kept verdict from AniList, MangaUpdates or a file's ComicInfo;
//   7. unknown - shown on Discover until it is decided (Adam 12-11: no hiding of unknowns).
// Concepts keep their place before the Western list, as before beta.044, so nothing Discover showed or
// hid by them changes.
import { DEFAULT_MANGA_PUBLISHERS, DEFAULT_WESTERN_PUBLISHERS } from './utils/default-publishers';

export const MANGA_CONCEPTS = ['manga', 'shonen', 'seinen', 'shojo', 'josei', 'manhwa', 'manhua', 'webtoon', 'tankobon', 'doujinshi'];

export type ClassifiedVerdict = 'MANGA' | 'COMIC' | 'UNKNOWN';

export interface MangaFacts {
    admin?: 'MANGA' | 'COMIC' | null;
    libraryManga?: boolean;
    publisher?: string | null;
    concepts?: (string | null | undefined)[] | null;
    stored?: { verdict: string; source: string } | null;
    mangaPublishers?: string[];
    westernPublishers?: string[];
}

export interface Classified {
    verdict: ClassifiedVerdict;
    source: string; // ADMIN | SERIES | PUBLISHER | CONCEPT | WESTERN | the kept verdict's source | NONE
}

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').trim().toLowerCase();

export function classifyManga(f: MangaFacts): Classified {
    if (f.admin === 'MANGA' || f.admin === 'COMIC') return { verdict: f.admin, source: 'ADMIN' };
    if (f.libraryManga) return { verdict: 'MANGA', source: 'SERIES' };
    const publisher = fold(f.publisher || '');
    const manga = f.mangaPublishers ?? DEFAULT_MANGA_PUBLISHERS;
    if (publisher && manga.some(p => p && publisher.includes(p))) return { verdict: 'MANGA', source: 'PUBLISHER' };
    if ((f.concepts ?? []).some(c => typeof c === 'string' && MANGA_CONCEPTS.includes(fold(c)))) return { verdict: 'MANGA', source: 'CONCEPT' };
    const western = f.westernPublishers ?? DEFAULT_WESTERN_PUBLISHERS;
    if (publisher && western.some(p => p && publisher.includes(p))) return { verdict: 'COMIC', source: 'WESTERN' };
    if (f.stored && (f.stored.verdict === 'MANGA' || f.stored.verdict === 'COMIC')) return { verdict: f.stored.verdict, source: f.stored.source };
    return { verdict: 'UNKNOWN', source: 'NONE' };
}

export type MangaMode = 'SHOW_ALL' | 'HIDE_ALL' | 'ALLOWED_ONLY' | string;

/** Whether Discover shows an item of this verdict under the admin's manga mode (Settings → Discovery). */
export function mangaModeShows(mode: MangaMode, verdict: ClassifiedVerdict, publisher: string | null | undefined, name: string | null | undefined, allowed: string[]): boolean {
    if (verdict !== 'MANGA') return true;
    if (mode === 'HIDE_ALL') return false;
    if (mode === 'ALLOWED_ONLY') {
        const pub = (publisher || '').trim().toLowerCase();
        const title = (name || '').trim().toLowerCase();
        return allowed.length > 0 && allowed.some(a => a && (pub.includes(a) || title.includes(a)));
    }
    return true;
}
