// "Manga check" (v1.4.12-beta.047): the series in the library whose manga flag disagrees with what Omnibus
// knows about them now - the publisher lists, their genres, a verdict kept for their volume (AniList,
// MangaUpdates, a file's ComicInfo, an admin's mark on Discover), their MangaUpdates link. Nothing changes
// without the admin's click (Adam 12-11): "Apply" saves the series like the series dialog (library move,
// files' ComicInfo, the flag becomes the admin's); "Keep" makes the current flag the admin's, so it is never
// listed again. A flag the admin already set is never listed.
//
// Read-only: one query for the series, one per provider for the verdicts. The classifier is the one Discover
// uses (manga-classify.ts), without the series' own flag among its facts - that flag is what is checked.
import { prisma } from './db';
import { classifyManga, type Classified } from './manga-classify';
import { DEFAULT_MANGA_PUBLISHERS, DEFAULT_WESTERN_PUBLISHERS } from './utils/default-publishers';
import { LINK_TYPES } from './manga-link';

export interface MangaCheckRow {
    id: string;
    name: string;
    year: number;
    publisher: string | null;
    folderPath: string;
    isManga: boolean;
    /** What the evidence says it is. */
    suggestManga: boolean;
    reason: string;
}

const list = (raw: string | undefined, fallback: string[]) => {
    const items = (raw || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    return items.length ? items : fallback;
};

function genresOf(raw: string | null): string[] {
    try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === 'string') : [];
    } catch {
        return [];
    }
}

function linkSaysManga(by: string | null, info: string | null): { type: string } | null {
    if (by !== 'AUTO' && by !== 'ADMIN') return null;
    try {
        const type = String(JSON.parse(info || '{}')?.type || '');
        return LINK_TYPES.includes(type.toLowerCase()) ? { type } : null;
    } catch {
        return null;
    }
}

function reasonFor(c: Classified, publisher: string | null, evidence: string | null): string {
    switch (c.source) {
        case 'ADMIN': return 'marked on Discover by an admin';
        case 'PUBLISHER': return `its publisher "${publisher}" is on the manga list`;
        case 'CONCEPT': return 'its genres include a manga genre';
        case 'WESTERN': return `its publisher "${publisher}" is on the Western list`;
        default: return evidence ? `${c.source === 'MANGAUPDATES' ? 'MangaUpdates' : c.source === 'ANILIST' ? 'AniList' : c.source}: ${evidence}` : c.source;
    }
}

/** The library's disagreements, manga first then comics, by name. */
export async function findMangaDisagreements(): Promise<MangaCheckRow[]> {
    const settings = await prisma.systemSetting.findMany({ where: { key: { in: ['manga_publishers', 'western_publishers'] } } });
    const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
    const mangaPublishers = list(config.manga_publishers, DEFAULT_MANGA_PUBLISHERS);
    const westernPublishers = list(config.western_publishers, DEFAULT_WESTERN_PUBLISHERS);

    const series = await prisma.series.findMany({
        where: { OR: [{ isMangaSource: null }, { isMangaSource: { not: 'ADMIN' } }], folderPath: { not: '' } },
        select: { id: true, name: true, year: true, publisher: true, folderPath: true, isManga: true, genres: true, metadataSource: true, metadataId: true, mangaLinkBy: true, mangaInfo: true },
    });
    const verdicts = new Map<string, { verdict: string; source: string; evidence: string | null }>();
    const bySource = new Map<string, string[]>();
    for (const s of series) if (s.metadataId) bySource.set(s.metadataSource, [...(bySource.get(s.metadataSource) ?? []), s.metadataId]);
    for (const [source, ids] of bySource) {
        for (let i = 0; i < ids.length; i += 500) {
            const rows = await prisma.mangaVerdict.findMany({ where: { metadataSource: source, volumeId: { in: ids.slice(i, i + 500) } }, select: { volumeId: true, verdict: true, source: true, evidence: true } });
            for (const r of rows) verdicts.set(`${source}:${r.volumeId}`, r);
        }
    }

    const out: MangaCheckRow[] = [];
    for (const s of series) {
        const v = s.metadataId ? verdicts.get(`${s.metadataSource}:${s.metadataId}`) : undefined;
        const link = linkSaysManga(s.mangaLinkBy, s.mangaInfo);
        const stored = v && v.source !== 'ADMIN' && v.verdict !== 'UNKNOWN' ? v : link ? { verdict: 'MANGA', source: 'MANGAUPDATES', evidence: `linked as ${link.type}` } : null;
        const c = classifyManga({
            admin: v?.source === 'ADMIN' ? (v.verdict as 'MANGA' | 'COMIC') : null,
            publisher: s.publisher,
            concepts: genresOf(s.genres),
            stored,
            mangaPublishers,
            westernPublishers,
        });
        if (c.verdict === 'UNKNOWN') continue;
        const suggestManga = c.verdict === 'MANGA';
        if (suggestManga === s.isManga) continue;
        out.push({
            id: s.id, name: s.name, year: s.year, publisher: s.publisher, folderPath: s.folderPath, isManga: s.isManga, suggestManga,
            reason: reasonFor(c, s.publisher, c.source === 'ADMIN' ? null : (stored?.evidence ?? v?.evidence ?? null)),
        });
    }
    return out.sort((a, b) => Number(b.suggestManga) - Number(a.suggestManga) || a.name.localeCompare(b.name));
}
