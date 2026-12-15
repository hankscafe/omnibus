// Fills Series.mangaType for manga series (beta.036, manga-type.ts), with no work for the admin:
//   1. free evidence - the series' genres, then its publisher - from the database, every run;
//   2. AniList's country of origin, once per series: a miss is NOT_FOUND and is never asked again.
// It runs in chunks (the MANGA_TYPE_FILL job, queue.ts): at most ANILIST_PER_CHUNK AniList questions,
// ANILIST_GAP_MS apart, then the job queues itself again - the worker runs one job at a time, so one
// long run would hold every search up behind it. AniList not answering ends the run; the next library
// scan or start-up carries on. A row is written only if its source is still the one read
// (compare-and-swap), so a type the admin picks meanwhile is never overwritten. The admin's choice
// (ADMIN) and AniList's answer (ANILIST) are never read at all.
import { prisma } from './db';
import { Logger } from './logger';
import { getErrorMessage } from './utils/error';
import { mangaTypeFromCountry, mangaTypeFromEvidence, mangaTypeFromMangaUpdates } from './manga-type';
import { mangaInfoView } from './manga-info';
import { askAniList } from './anilist-manga';

export const ANILIST_PER_CHUNK = 10;
export const ANILIST_GAP_MS = 2000;
/** Sources free evidence may write over (null: never set). */
export const REFILLABLE_SOURCES = ['NOT_FOUND', 'MANGAUPDATES', 'GENRE', 'PUBLISHER'];

type Row = { id: string; name: string; year: number; publisher: string | null; genres: string | null; mangaType: string | null; mangaTypeSource: string | null; mangaLinkBy?: string | null; mangaInfo?: string | null };

export type AniListAnswer = { ok: true; country: string | null } | { ok: false; status?: number };

/**
 * AniList's country of origin for `title` - the detector's own question and rules since beta.039
 * (anilist-manga.ts: never a light novel, only JP/KR/CN/TW, a normalised title, within 4 years).
 * { ok: true, country: null } is "asked, no such manga"; { ok: false } is "AniList didn't answer" (or
 * its lookups are paused after a rate limit).
 */
export async function aniListCountry(title: string, year: number, fetchImpl: typeof fetch = fetch): Promise<AniListAnswer> {
    const answer = await askAniList(title, year, fetchImpl);
    if (answer.ok) return { ok: true, country: answer.match?.country ?? null };
    return answer.status === undefined ? { ok: false } : { ok: false, status: answer.status };
}

async function writeIfUnchanged(row: Row, data: { mangaType: string | null; mangaTypeSource: string }): Promise<boolean> {
    const written = await prisma.series.updateMany({ where: { id: row.id, mangaTypeSource: row.mangaTypeSource }, data });
    return written.count > 0;
}

export interface FillDeps {
    aniList?: (title: string, year: number) => Promise<AniListAnswer>;
    sleep?: (ms: number) => Promise<void>;
}

/** One chunk. True when series are still waiting for AniList (the job queues itself again). */
export async function runMangaTypeFillChunk(deps: FillDeps = {}): Promise<boolean> {
    const ask = deps.aniList ?? ((title: string, year: number) => aniListCountry(title, year));
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    const rows: Row[] = await prisma.series.findMany({
        where: { isManga: true, OR: [{ mangaTypeSource: null }, { mangaTypeSource: { in: REFILLABLE_SOURCES } }] },
        select: { id: true, name: true, year: true, publisher: true, genres: true, mangaType: true, mangaTypeSource: true, mangaLinkBy: true, mangaInfo: true },
        orderBy: { id: 'asc' },
    });

    let fromEvidence = 0;
    const toAsk: Row[] = [];
    for (const row of rows) {
        // beta.048: the MangaUpdates link's type first (it knows OEL and manhwa from webtoon platforms), then
        // the genres and the publisher.
        const linked = mangaTypeFromMangaUpdates(mangaInfoView({ isManga: true, mangaLinkBy: row.mangaLinkBy, mangaInfo: row.mangaInfo })?.type);
        const evidence = linked ? { mangaType: linked, mangaTypeSource: 'MANGAUPDATES' as const } : mangaTypeFromEvidence(row.genres, row.publisher);
        if (evidence) {
            if ((evidence.mangaType !== row.mangaType || evidence.mangaTypeSource !== row.mangaTypeSource) && await writeIfUnchanged(row, evidence)) fromEvidence++;
            continue;
        }
        if (row.mangaTypeSource === null) toAsk.push(row);
    }

    let found = 0, notFound = 0, asked = 0;
    const summary = () => {
        if (fromEvidence || asked) Logger.log(`[Manga Type] ${fromEvidence} from genres or publisher, ${found} from AniList, ${notFound} not on AniList; ${toAsk.length - asked} still to ask.`, 'info');
    };
    for (const row of toAsk.slice(0, ANILIST_PER_CHUNK)) {
        if (asked > 0) await sleep(ANILIST_GAP_MS);
        let answer: AniListAnswer;
        try {
            answer = await ask(row.name, row.year);
        } catch (e) {
            answer = { ok: false };
            Logger.log(`[Manga Type] AniList lookup failed for ${row.name}: ${getErrorMessage(e)}`, 'debug');
        }
        if (!answer.ok) {
            Logger.log(`[Manga Type] AniList didn't answer (${answer.status ?? 'no connection'}); the rest wait for the next library scan.`, 'warn');
            summary();
            return false;
        }
        asked++;
        const mangaType = mangaTypeFromCountry(answer.country);
        if (await writeIfUnchanged(row, { mangaType, mangaTypeSource: mangaType ? 'ANILIST' : 'NOT_FOUND' })) {
            if (mangaType) found++; else notFound++;
        }
    }
    summary();
    return toAsk.length > asked;
}

/** Queues a fill unless one is already waiting or running. Best effort: never throws. */
export async function queueMangaTypeFill(delayMs = 0): Promise<void> {
    try {
        const { omnibusQueue } = await import('./queue');
        const { JOB_PRIORITY } = await import('./job-priority');
        const pending = await omnibusQueue.getJobs(['waiting', 'delayed', 'prioritized', 'active']);
        if (pending.some(j => j?.data?.type === 'MANGA_TYPE_FILL')) return;
        await omnibusQueue.add('MANGA_TYPE_FILL', { type: 'MANGA_TYPE_FILL' }, {
            jobId: `MANGA_TYPE_FILL_${Date.now()}`, priority: JOB_PRIORITY.BACKGROUND, delay: delayMs, removeOnComplete: true, removeOnFail: true,
        });
    } catch (e) {
        Logger.log(`[Manga Type] Could not queue the manga type fill: ${getErrorMessage(e)}`, 'warn');
    }
}
