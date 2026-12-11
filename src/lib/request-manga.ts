// Whether a REQUEST is for manga, and whether manga may be requested at all (v1.4.12-beta.040).
//
// A request has no manga flag of its own: it is read from its series (Series.isManga), found by the
// request's provider and volume id. A request with no series is manga when it came from an AniList or
// MyAnimeList list import: those rows are created with metadataSource 'ANILIST' / 'MAL' (and volumeId
// "0") so every later step - the import, a retry, a re-search, a grab from Interactive Search - still
// knows. Every place that reads a request's metadataSource skips volumeId "0" or finds nothing with it
// (audited 2026-12-11); none writes it onto a Series.
//
// manga_requests_enabled (Settings → Filters, default on: no row = on) is checked by every door that
// creates a request: the request route, the manual / Interactive Search route and both list imports.
import { prisma } from '@/lib/db';

export const LIST_IMPORT_SOURCES: readonly string[] = ['ANILIST', 'MAL'];

/** A request created by an AniList or MyAnimeList list import. */
export function isListImportSource(source: string | null | undefined): boolean {
    return LIST_IMPORT_SOURCES.includes((source || '').toUpperCase());
}

/** The request's manga verdict: its series' flag when it has one, else whether a manga list made it. */
export function requestIsManga(req: { metadataSource?: string | null }, series: { isManga?: boolean | null } | null | undefined): boolean {
    if (series) return !!series.isManga;
    return isListImportSource(req.metadataSource);
}

export const MANGA_REQUESTS_DISABLED = 'Manga requests are disabled by the administrator (Settings → Filters).';

/** False only when an admin switched manga requests off. A row that can't be read counts as on. */
export async function mangaRequestsEnabled(): Promise<boolean> {
    try {
        const row = await prisma.systemSetting.findUnique({ where: { key: 'manga_requests_enabled' } });
        return row?.value !== 'false';
    } catch {
        return true;
    }
}

/** The series part of a request's name: "Naruto #700" → "Naruto", "Naruto Vol. 3 (2003)" → "Naruto". */
export function seriesNameOfRequest(name: string | null | undefined): string {
    const raw = (name || '').trim();
    const cut = raw
        .replace(/\s*\((?:19|20)\d{2}\)\s*$/, '')
        .replace(/\s+(?:#|issue\s*#?|vol(?:ume)?\.?\s*|v(?=\d)|ch(?:apter)?\.?\s*)-?\d+(?:\.\d+)?\b.*$/i, '')
        .trim();
    return cut || raw;
}
