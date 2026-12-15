// What a manga series' MangaUpdates link says, for showing (v1.4.12-beta.048). Shown only for a manga series
// with a live link (AUTO or ADMIN; manga-link.ts) and a record of this version - never for a comic, even one
// with a stray link left from when it was manga. ComicVine / Metron stay the source: the series page, Komga
// and the files use these only where their own fields are blank (read-time fallbacks; nothing is written).
import type { MangaInfoV1 } from './manga-link';

export interface MangaInfoView {
    title: string;
    url: string | null;
    associated: string[];
    type: string;
    year: number | null;
    status: string | null;
    completed: boolean | null;
    licensed: boolean | null;
    genres: string[];
    authors: string[];
    artists: string[];
    originalPublishers: string[];
    englishPublishers: { name: string; notes: string | null }[];
    description: string | null;
}

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.trim() !== '') : []);

export function mangaInfoView(row: { isManga?: boolean | null; mangaLinkBy?: string | null; mangaInfo?: string | null } | null | undefined): MangaInfoView | null {
    if (!row?.isManga || (row.mangaLinkBy !== 'AUTO' && row.mangaLinkBy !== 'ADMIN') || !row.mangaInfo) return null;
    let info: Partial<MangaInfoV1>;
    try {
        info = JSON.parse(row.mangaInfo);
    } catch {
        return null;
    }
    if (info?.v !== 1 || typeof info.title !== 'string' || !info.title) return null;
    const english = Array.isArray(info.publishers?.english)
        ? info.publishers.english.filter(p => p && typeof p.name === 'string' && p.name).map(p => ({ name: p.name, notes: typeof p.notes === 'string' ? p.notes : null }))
        : [];
    return {
        title: info.title,
        url: typeof info.url === 'string' && info.url.startsWith('https://www.mangaupdates.com/') ? info.url : null,
        associated: strings(info.associated),
        type: typeof info.type === 'string' ? info.type : '',
        year: typeof info.year === 'number' ? info.year : null,
        status: typeof info.status === 'string' ? info.status : null,
        completed: typeof info.completed === 'boolean' ? info.completed : null,
        licensed: typeof info.licensed === 'boolean' ? info.licensed : null,
        genres: strings(info.genres),
        authors: strings(info.authors),
        artists: strings(info.artists),
        originalPublishers: strings(info.publishers?.original),
        englishPublishers: english,
        description: typeof info.description === 'string' && info.description.trim() ? info.description : null,
    };
}

/** beta.049: other names a manga series is known by (its MangaUpdates title and alternate titles), in Latin
 *  script - what ComicVine and Metron search by - without its own name, at most 6. The Smart Matcher offers
 *  them to search by. */
export function alsoKnownAs(row: Parameters<typeof mangaInfoView>[0] & { name?: string | null }): string[] {
    const info = mangaInfoView(row);
    if (!info) return [];
    const seen = new Set([(row?.name || '').trim().toLowerCase()]);
    const out: string[] = [];
    for (const name of [info.title, ...info.associated]) {
        const n = name.trim();
        if (!n || !/^[\p{Script=Latin}\p{N}\p{P}\p{S}\s]+$/u.test(n) || !/\p{Script=Latin}/u.test(n)) continue;
        if (seen.has(n.toLowerCase())) continue;
        seen.add(n.toLowerCase());
        out.push(n);
        if (out.length === 6) break;
    }
    return out;
}

/** Plain text of MangaUpdates' synopsis (for Komga's summary). */
export function plainText(html: string | null | undefined): string {
    return (html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}
