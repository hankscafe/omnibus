// Discover's manga filter at READ time (v1.4.12-beta.044). The engine's sync already left out what the
// manga mode hides (discover.rs, with the shared classifier); this asks again each time a page of New
// Releases, Popular or For You is read, with what is known NOW - an admin's "manga / not manga" mark, a
// library series flagged manga, a verdict kept since the sync - so a mark applies at once, not at the
// next sync. Under SHOW_ALL nothing is read and every feed is returned exactly as cached.
import { prisma } from './db';
import { classifyManga, mangaModeShows, type MangaFacts } from './manga-classify';
import { DEFAULT_MANGA_PUBLISHERS, DEFAULT_WESTERN_PUBLISHERS } from './utils/default-publishers';
import { Logger } from './logger';
import { getErrorMessage } from './utils/error';

export interface FeedItem {
    volumeId?: string | number | null;
    cvId?: string | number | null;
    metadataSource?: string | null;
    publisher?: string | null;
    name?: string | null;
    title?: string | null;
}

const MODE_KEYS = ['discover_manga_filter_mode', 'discover_manga_allowed_publishers', 'manga_publishers', 'western_publishers', 'mixed_publishers'];

const list = (raw: string | undefined, fallback: string[]) => {
    if (!raw) return fallback;
    const items = raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    return items.length ? items : fallback;
};

/** The items of a cached feed that the admin's manga mode shows now. Never throws: a failed read keeps
 *  the feed as the sync built it. */
export async function showByMangaMode<T extends FeedItem>(items: T[]): Promise<T[]> {
    if (items.length === 0) return items;
    try {
        const rows = await prisma.systemSetting.findMany({ where: { key: { in: MODE_KEYS } } });
        const config = Object.fromEntries(rows.map(r => [r.key, r.value]));
        const mode = config.discover_manga_filter_mode || 'SHOW_ALL';
        if (mode === 'SHOW_ALL') return items;
        const allowed = list(config.discover_manga_allowed_publishers, []);
        const mangaPublishers = list(config.manga_publishers, DEFAULT_MANGA_PUBLISHERS);
        const westernPublishers = list(config.western_publishers, DEFAULT_WESTERN_PUBLISHERS);

        const key = (i: T) => ({ source: (i.metadataSource || 'COMICVINE').toUpperCase(), id: String(i.volumeId ?? i.cvId ?? '') });
        const bySource = new Map<string, Set<string>>();
        for (const i of items) {
            const k = key(i);
            if (!k.id || k.id === '0') continue;
            if (!bySource.has(k.source)) bySource.set(k.source, new Set());
            bySource.get(k.source)!.add(k.id);
        }
        const series = new Map<string, { isManga: boolean; isMangaSource: string | null }>();
        const verdicts = new Map<string, { verdict: string; source: string }>();
        for (const [source, ids] of bySource) {
            const [s, v] = await Promise.all([
                prisma.series.findMany({ where: { metadataSource: source, metadataId: { in: [...ids] } }, select: { metadataId: true, isManga: true, isMangaSource: true } }),
                prisma.mangaVerdict.findMany({ where: { metadataSource: source, volumeId: { in: [...ids] } }, select: { volumeId: true, verdict: true, source: true } }),
            ]);
            for (const r of s) if (r.metadataId) series.set(`${source}:${r.metadataId}`, { isManga: r.isManga, isMangaSource: r.isMangaSource });
            for (const r of v) verdicts.set(`${source}:${r.volumeId}`, { verdict: r.verdict, source: r.source });
        }

        return items.filter(i => {
            const k = key(i);
            const s = series.get(`${k.source}:${k.id}`);
            const v = verdicts.get(`${k.source}:${k.id}`);
            const facts: MangaFacts = {
                admin: v?.source === 'ADMIN' ? (v.verdict as 'MANGA' | 'COMIC') : s?.isMangaSource === 'ADMIN' ? (s.isManga ? 'MANGA' : 'COMIC') : null,
                libraryManga: !!s?.isManga,
                publisher: i.publisher ?? '',
                stored: v && v.source !== 'ADMIN' ? v : null,
                mangaPublishers,
                westernPublishers,
            };
            return mangaModeShows(mode, classifyManga(facts).verdict, i.publisher, i.name ?? i.title, allowed);
        });
    } catch (e) {
        Logger.log(`[Discover] Couldn't check the feed against the manga mode: ${getErrorMessage(e)}`, 'warn');
        return items;
    }
}

/** A Settings save that changed the manga mode or a publisher list rebuilds Discover and For You, so the
 *  change shows without waiting for the next scheduled sync. Best effort, never throws. */
export async function queueSyncsIfMangaFilterChanged(before: Record<string, string | undefined>, saved: Array<[string, string]>): Promise<boolean> {
    const changed = saved.some(([k, v]) => MODE_KEYS.includes(k) && (before[k] ?? '') !== v);
    if (!changed) return false;
    try {
        const { omnibusQueue } = await import('./queue');
        for (const job of ['DISCOVER_SYNC', 'FOR_YOU_SYNC']) {
            await omnibusQueue.add(job, { type: job }, { jobId: `${job}_${Date.now()}` });
        }
        Logger.log('[Discover] The manga filter changed: Discover and For You are being rebuilt.', 'info');
    } catch (e) {
        Logger.log(`[Discover] Couldn't queue the Discover rebuild: ${getErrorMessage(e)}`, 'warn');
    }
    return true;
}

/** The manga filter's settings as stored (a Settings save compares them). Never throws: {} on a failed read. */
export async function mangaFilterSettings(): Promise<Record<string, string | undefined>> {
    try {
        const rows = await prisma.systemSetting.findMany({ where: { key: { in: MODE_KEYS } } });
        return Object.fromEntries(rows.map(r => [r.key, r.value]));
    } catch {
        return {};
    }
}
