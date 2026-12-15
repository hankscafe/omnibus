// Each manga series' MangaUpdates link (v1.4.12-beta.045): the series' entry on MangaUpdates and what it
// says - alternate titles, its type, status, people, English publishers, genres, cover - kept in the series'
// own columns (mangaLinkSource / mangaLinkId / mangaLinkBy / mangaInfo). Supplementary only: ComicVine and
// Metron stay the source of record, none of their columns is written from it, and nothing reads it yet
// (beta.048 shows it on the series page, beta.049 writes it into files).
//
// The MANGA_META_FILL job (queue.ts) runs it a chunk at a time, like the manga type fill:
//   - only manga series (isManga), never a comic;
//   - a series with no link is looked up once: one search, then the single match's record. It links only
//     when exactly one MangaUpdates series passes every rule (manga-family type, the same title or an
//     alternate one, the year - a later English edition only with its English publisher matching); none or
//     several is NOT_FOUND, asked again after 90 days;
//   - a linked series' record is read again after 30 days (their terms ask for caching);
//   - the admin's link (ADMIN) is refreshed but never replaced; NONE is never looked up;
//   - every write is a compare-and-swap on mangaLinkBy, so an admin's pick meanwhile wins;
//   - MangaUpdates not answering, or paused, ends the run: the next library scan carries on;
//   - Settings → Discovery "Manga details from MangaUpdates" off (manga_metadata_enabled = false) stops it.
import { prisma } from './db';
import { Logger } from './logger';
import { getErrorMessage } from './utils/error';
import { normalizeMangaTitle } from './anilist-manga';
import { getMangaUpdatesSeries, searchMangaUpdates, type MuSearchHit, type MuSeries } from './mangaupdates';

export const MANGA_LINK_PER_CHUNK = 10;
export const LINK_TYPES = ['manga', 'manhwa', 'manhua', 'oel'];
const DAY = 24 * 60 * 60 * 1000;
export const NOT_FOUND_RETRY_MS = 90 * DAY;
export const REFRESH_AFTER_MS = 30 * DAY;

export interface LinkSeries {
    name: string;
    year: number | null;
    publisher: string | null;
}

// --- matching (pure) ----------------------------------------------------------------------------------------

const isLinkType = (type: string) => LINK_TYPES.includes(type.trim().toLowerCase());

/** The words of a publisher's name, without punctuation or company words. */
function publisherWords(name: string | null | undefined): string[] {
    return (name || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').split(/\s+/)
        .filter(w => w && !['llc', 'inc', 'ltd', 'co', 'the', 'publishing', 'comics', 'books', 'press', 'media', 'usa', 'us', 'entertainment'].includes(w));
}

/** The same publisher: their first significant words agree ("Kodansha USA" / "Kodansha Comics",
 *  "VIZ Media LLC" / "VIZ Media", "Dark Horse Comics" / "Dark Horse Manga"). */
export function samePublisher(a: string | null | undefined, b: string | null | undefined): boolean {
    const [x] = publisherWords(a);
    const [y] = publisherWords(b);
    return !!x && x === y;
}

export type Pick = { hit: MuSearchHit; needsEnglishPublisher: boolean };

/**
 * The single search hit that can be this series, or null (none, or more than one). A hit passes when it is a
 * manga, manhwa, manhua or OEL; its title or the name the search matched equals the series' name once both
 * are normalised (anilist-manga.ts); and its year is within 4 of the series', or earlier - an English edition
 * of an older work - which its record must then back with an English publisher (confirmLink).
 */
export function pickMangaUpdatesHit(hits: MuSearchHit[], series: LinkSeries): Pick | null {
    const want = normalizeMangaTitle(series.name);
    if (!want) return null;
    const passing: Pick[] = [];
    for (const hit of hits) {
        if (!isLinkType(hit.type)) continue;
        if (normalizeMangaTitle(hit.title) !== want && normalizeMangaTitle(hit.hitTitle) !== want) continue;
        let needsEnglishPublisher = false;
        if (series.year && hit.year) {
            const later = series.year - hit.year;
            if (later < -4) continue; // listed as starting well after the series: another work
            needsEnglishPublisher = later > 4;
        }
        if (!passing.some(p => p.hit.id === hit.id)) passing.push({ hit, needsEnglishPublisher });
    }
    return passing.length === 1 ? passing[0] : null;
}

/** The record backs the pick: still a manga-family type, and an English publisher matching the series' when
 *  the years needed it. */
export function confirmLink(record: MuSeries, series: LinkSeries, pick: Pick): boolean {
    if (!isLinkType(record.type)) return false;
    if (!pick.needsEnglishPublisher) return true;
    return record.publishers.english.some(p => samePublisher(p.name, series.publisher));
}

export interface MangaInfoV1 {
    v: 1;
    fetchedAt: number;
    url: string | null;
    title: string;
    associated: string[];
    type: string;
    year: number | null;
    status: string | null;
    completed: boolean | null;
    licensed: boolean | null;
    genres: string[];
    authors: string[];
    artists: string[];
    publishers: MuSeries['publishers'];
    cover: string | null;
    /** beta.048: MangaUpdates' synopsis (the series page and Komga fall back to it). */
    description?: string | null;
}

export function mangaInfoOf(record: MuSeries, now: number): MangaInfoV1 {
    return {
        v: 1, fetchedAt: now, url: record.url, title: record.title, associated: record.associated, type: record.type, year: record.year,
        status: record.status, completed: record.completed, licensed: record.licensed, genres: record.genres,
        authors: record.authors, artists: record.artists, publishers: record.publishers, cover: record.cover,
        description: record.description,
    };
}

/** When the series' info was last fetched or checked (ms), from its JSON; 0 when unknown. */
export function infoTime(raw: string | null | undefined): number {
    if (!raw) return 0;
    try {
        const info = JSON.parse(raw);
        return Number(info?.fetchedAt ?? info?.checkedAt) || 0;
    } catch {
        return 0;
    }
}

// How firmly a link was set: an admin's pick or "none" over the fill job's match over a NOT_FOUND.
const LINK_RANK: Record<string, number> = { ADMIN: 3, NONE: 3, AUTO: 2, NOT_FOUND: 1 };
type LinkCols = { mangaLinkSource?: string | null; mangaLinkId?: string | null; mangaLinkBy?: string | null; mangaInfo?: string | null };

/** When the Smart Matcher merges a folder's row into the series' row, the link the merged row keeps: the
 *  absorbed row's when it was set more firmly, else nothing to change (manga-type.ts mergedMangaType's rule). */
export function mergedMangaLink(kept: LinkCols, absorbed: LinkCols | null | undefined): LinkCols {
    const rank = (by: string | null | undefined) => (by ? LINK_RANK[by] ?? 0 : 0);
    if (!absorbed || rank(absorbed.mangaLinkBy) <= rank(kept.mangaLinkBy)) return {};
    return { mangaLinkSource: absorbed.mangaLinkSource ?? null, mangaLinkId: absorbed.mangaLinkId ?? null, mangaLinkBy: absorbed.mangaLinkBy ?? null, mangaInfo: absorbed.mangaInfo ?? null };
}

// --- the job ------------------------------------------------------------------------------------------------

type Row = { id: string; name: string; year: number; publisher: string | null; mangaLinkBy: string | null; mangaLinkId: string | null; mangaInfo: string | null };

export interface LinkDeps {
    search?: typeof searchMangaUpdates;
    get?: typeof getMangaUpdatesSeries;
    now?: () => number;
}

async function writeIfUnchanged(row: Row, data: Record<string, string | null>): Promise<boolean> {
    const { count } = await prisma.series.updateMany({ where: { id: row.id, mangaLinkBy: row.mangaLinkBy }, data });
    return count > 0;
}

/** Whether Settings has MangaUpdates on (the default). */
export async function mangaMetadataEnabled(): Promise<boolean> {
    try {
        return (await prisma.systemSetting.findUnique({ where: { key: 'manga_metadata_enabled' } }))?.value !== 'false';
    } catch {
        return true;
    }
}

/** One chunk. True when manga series still wait for MangaUpdates (the job queues itself again). */
export async function runMangaLinkChunk(deps: LinkDeps = {}): Promise<boolean> {
    if (!(await mangaMetadataEnabled())) return false;
    const search = deps.search ?? searchMangaUpdates;
    const get = deps.get ?? getMangaUpdatesSeries;
    const now = (deps.now ?? Date.now)();

    const rows: Row[] = await prisma.series.findMany({
        where: { isManga: true, OR: [{ mangaLinkBy: null }, { mangaLinkBy: { in: ['NOT_FOUND', 'AUTO', 'ADMIN'] } }] },
        select: { id: true, name: true, year: true, publisher: true, mangaLinkBy: true, mangaLinkId: true, mangaInfo: true },
        orderBy: { id: 'asc' },
    });
    const due = rows.filter(r =>
        r.mangaLinkBy === null
        || (r.mangaLinkBy === 'NOT_FOUND' && now - infoTime(r.mangaInfo) >= NOT_FOUND_RETRY_MS)
        || ((r.mangaLinkBy === 'AUTO' || r.mangaLinkBy === 'ADMIN') && now - infoTime(r.mangaInfo) >= REFRESH_AFTER_MS));

    let linked = 0, notFound = 0, refreshed = 0, done = 0;
    const summary = () => {
        if (done) Logger.log(`[MangaUpdates] ${linked} linked, ${notFound} not found, ${refreshed} refreshed; ${due.length - done} still to do.`, 'info');
    };
    for (const row of due.slice(0, MANGA_LINK_PER_CHUNK)) {
        try {
            const series = { name: row.name, year: row.year || null, publisher: row.publisher };
            if ((row.mangaLinkBy === 'AUTO' || row.mangaLinkBy === 'ADMIN') && row.mangaLinkId) {
                const answer = await get(row.mangaLinkId);
                if (!answer.ok) { summary(); return false; }
                if (answer.value) {
                    if (await writeIfUnchanged(row, { mangaInfo: JSON.stringify(mangaInfoOf(answer.value, now)) })) refreshed++;
                } else if (row.mangaLinkBy === 'AUTO') {
                    // Gone from MangaUpdates: looked up afresh next time.
                    await writeIfUnchanged(row, { mangaLinkSource: null, mangaLinkId: null, mangaLinkBy: null, mangaInfo: null });
                } else {
                    await writeIfUnchanged(row, { mangaInfo: JSON.stringify({ v: 1, checkedAt: now, gone: true }) });
                }
                done++;
                continue;
            }
            const found = await search(row.name);
            if (!found.ok) { summary(); return false; }
            const pick = pickMangaUpdatesHit(found.value, series);
            let record: MuSeries | null = null;
            if (pick) {
                const answer = await get(pick.hit.id);
                if (!answer.ok) { summary(); return false; }
                record = answer.value && confirmLink(answer.value, series, pick) ? answer.value : null;
            }
            if (record) {
                if (await writeIfUnchanged(row, { mangaLinkSource: 'MANGAUPDATES', mangaLinkId: record.id, mangaLinkBy: 'AUTO', mangaInfo: JSON.stringify(mangaInfoOf(record, now)) })) linked++;
            } else if (await writeIfUnchanged(row, { mangaLinkBy: 'NOT_FOUND', mangaInfo: JSON.stringify({ v: 1, checkedAt: now }) })) {
                notFound++;
            }
            done++;
        } catch (e) {
            Logger.log(`[MangaUpdates] Couldn't look up ${row.name}: ${getErrorMessage(e)}`, 'warn');
            summary();
            return false;
        }
    }
    summary();
    return due.length > done;
}

/** Queues a MangaUpdates chunk unless one is already waiting or running. Best effort: never throws. */
export async function queueMangaLinkFill(delayMs = 0): Promise<void> {
    try {
        const { omnibusQueue } = await import('./queue');
        const { JOB_PRIORITY } = await import('./job-priority');
        const pending = await omnibusQueue.getJobs(['waiting', 'delayed', 'prioritized', 'active']);
        if (pending.some(j => j?.data?.type === 'MANGA_META_FILL')) return;
        await omnibusQueue.add('MANGA_META_FILL', { type: 'MANGA_META_FILL' }, {
            jobId: `MANGA_META_FILL_${Date.now()}`, priority: JOB_PRIORITY.BACKGROUND, delay: delayMs, removeOnComplete: true, removeOnFail: true,
        });
    } catch (e) {
        Logger.log(`[MangaUpdates] Could not queue the MangaUpdates lookups: ${getErrorMessage(e)}`, 'warn');
    }
}
