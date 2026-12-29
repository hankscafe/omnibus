// Undecided manga verdicts get decided (v1.4.12-beta.046): the MANGA_VERDICT_FILL job asks AniList, then
// MangaUpdates, about each provider volume whose kept verdict is UNKNOWN (manga-verdict.ts) - a title
// Discover or For You couldn't place (source DISCOVER), or one the detector couldn't when a request, a match
// or an import ran (AniList didn't answer, or didn't know it). Discover then hides or shows it by that answer.
//
//   1. AniList's rules (anilist-manga.ts): a Japanese / Korean / Chinese / Taiwanese manga by its title → MANGA
//      with its type;
//   2. else MangaUpdates' (manga-link.ts): exactly one manga / manhwa / manhua / OEL by that title, a later
//      English edition only with its English publisher → MANGA with its type;
//   3. else neither knows it → COMIC ("on neither AniList nor MangaUpdates"): Western comics from publishers on
//      no list end here. An admin's mark corrects a miss.
// With Settings → Discovery "Manga details from MangaUpdates" off, step 2 is skipped (beta.071): AniList decides.
// Only the verdict is kept (AniList's terms forbid storing its data). Never an admin's row, never a library
// series' flag (the existing library is reviewed by the admin, beta.047). The title, year and publisher come
// from the library series with that id, or the Discover / For You item that showed it; a volume found in
// neither is left for later.
//
// Paced by each service's own gate; either one not answering ends the run. Discover's titles are asked about
// only while a manga mode hides something, and at most DAILY_CAP lookups a day in all (decision 3).
import { prisma } from './db';
import { Logger } from './logger';
import { getErrorMessage } from './utils/error';
import { askAniList } from './anilist-manga';
import { getMangaUpdatesSeries, searchMangaUpdates } from './mangaupdates';
import { confirmLink, mangaMetadataEnabled, pickMangaUpdatesHit } from './manga-link';
import { mangaTypeFromCountry } from './manga-type';
import { recordMangaVerdict, type MangaVerdictInput } from './manga-verdict';
import { DEFAULT_MIXED_PUBLISHERS } from './utils/default-publishers';

export const VERDICT_FILL_PER_CHUNK = 10;
export const DAILY_CAP = 40;
export const DAY_KEY = 'manga_verdict_fill_day';

export interface VerdictFacts {
    name: string;
    year: number | null;
    publisher: string | null;
    /** beta.051: its publisher puts out both comics and manga (a later English edition may match AniList). */
    laterEditionOk?: boolean;
}

export interface VerdictFillDeps {
    aniList?: typeof askAniList;
    search?: typeof searchMangaUpdates;
    get?: typeof getMangaUpdatesSeries;
    today?: () => string;
}

const MU_TYPES: Record<string, string> = { manga: 'MANGA', manhwa: 'MANHWA', manhua: 'MANHUA', oel: 'OEL' };

/** A Discover item's name is "<volume> #<issue>" (discover.rs format_item): the volume's name. */
function volumeName(name: string): string {
    return name.replace(/\s+#\S*$/, '').trim() || name.trim();
}

/** Where a volume's title, year and publisher come from: the library series, else a Discover / For You item. */
async function factsByKey(keys: { metadataSource: string; volumeId: string }[]): Promise<Map<string, VerdictFacts>> {
    const out = new Map<string, VerdictFacts>();
    const bySource = new Map<string, string[]>();
    for (const k of keys) bySource.set(k.metadataSource, [...(bySource.get(k.metadataSource) ?? []), k.volumeId]);
    for (const [source, ids] of bySource) {
        const series = await prisma.series.findMany({ where: { metadataSource: source, metadataId: { in: ids } }, select: { metadataId: true, name: true, year: true, publisher: true } });
        for (const s of series) if (s.metadataId) out.set(`${source}:${s.metadataId}`, { name: s.name, year: s.year || null, publisher: s.publisher });
    }
    const caches = await prisma.systemSetting.findMany({ where: { key: { in: ['discover_cache_new', 'discover_cache_popular', 'discover_cache_for_you'] } } });
    for (const c of caches) {
        let items: unknown[] = [];
        try {
            const parsed = JSON.parse(c.value);
            items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
        } catch { /* a cache being rewritten: skip it */ }
        for (const raw of items) {
            const i = raw as { volumeId?: unknown; metadataSource?: string; name?: string; year?: unknown; startYear?: unknown; publisher?: string };
            const key = `${(i.metadataSource || 'COMICVINE').toUpperCase()}:${String(i.volumeId ?? '')}`;
            if (out.has(key) || !i.name) continue;
            const year = parseInt(String(i.startYear ?? i.year ?? ''), 10);
            out.set(key, { name: c.key === 'discover_cache_for_you' ? i.name : volumeName(i.name), year: Number.isFinite(year) && year > 1800 ? year : null, publisher: i.publisher || null });
        }
    }
    return out;
}

/** What AniList, then MangaUpdates (unless it is turned off), say about one volume - or null when either didn't
 *  answer (try later). */
export async function decideUnknown(facts: VerdictFacts, deps: VerdictFillDeps = {}, askMangaUpdates = true): Promise<MangaVerdictInput | null> {
    const aniList = await (deps.aniList ?? askAniList)(facts.name, facts.year ?? 0, fetch, { laterEditionOk: !!facts.laterEditionOk });
    if (!aniList.ok) return null;
    if (aniList.match) {
        return { verdict: 'MANGA', source: 'ANILIST', mangaType: mangaTypeFromCountry(aniList.match.country), evidence: `AniList${aniList.match.id ? ` ${aniList.match.id}` : ''} (${aniList.match.country})` };
    }
    if (!askMangaUpdates) return { verdict: 'COMIC', source: 'ANILIST', evidence: 'not on AniList (MangaUpdates is turned off)' };
    const found = await (deps.search ?? searchMangaUpdates)(facts.name);
    if (!found.ok) return null;
    const pick = pickMangaUpdatesHit(found.value, facts);
    if (pick) {
        const record = await (deps.get ?? getMangaUpdatesSeries)(pick.hit.id);
        if (!record.ok) return null;
        if (record.value && confirmLink(record.value, facts, pick)) {
            return { verdict: 'MANGA', source: 'MANGAUPDATES', mangaType: MU_TYPES[record.value.type.toLowerCase()] ?? null, evidence: `MangaUpdates ${record.value.id} (${record.value.type})` };
        }
    }
    return { verdict: 'COMIC', source: 'MANGAUPDATES', evidence: 'on neither AniList nor MangaUpdates' };
}

async function lookupsToday(today: string): Promise<number> {
    try {
        const row = await prisma.systemSetting.findUnique({ where: { key: DAY_KEY } });
        const p = row?.value ? JSON.parse(row.value) : null;
        return p?.day === today ? Number(p.count) || 0 : 0;
    } catch {
        return 0;
    }
}

async function countLookups(today: string, count: number): Promise<void> {
    const value = JSON.stringify({ day: today, count });
    await prisma.systemSetting.upsert({ where: { key: DAY_KEY }, update: { value }, create: { key: DAY_KEY, value } }).catch(() => undefined);
}

/** One chunk. True when undecided volumes still wait and today's cap allows more (the job queues itself). */
export async function runMangaVerdictFillChunk(deps: VerdictFillDeps = {}): Promise<boolean> {
    const today = (deps.today ?? (() => new Date().toISOString().slice(0, 10)))();
    let used = await lookupsToday(today);
    if (used >= DAILY_CAP) return false;

    const mode = (await prisma.systemSetting.findUnique({ where: { key: 'discover_manga_filter_mode' } }).catch(() => null))?.value || 'SHOW_ALL';
    const rows = await prisma.mangaVerdict.findMany({
        where: { verdict: 'UNKNOWN', NOT: { source: 'ADMIN' }, ...(mode === 'SHOW_ALL' ? { source: { not: 'DISCOVER' } } : {}) },
        select: { metadataSource: true, volumeId: true, source: true },
        orderBy: { checkedAt: 'asc' },
        take: 200,
    });
    if (rows.length === 0) return false;
    const facts = await factsByKey(rows);
    // beta.051: publishers of both comics and manga.
    const mixedRaw = (await prisma.systemSetting.findUnique({ where: { key: 'mixed_publishers' } }).catch(() => null))?.value || '';
    const mixedList = mixedRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const mixed = mixedList.length ? mixedList : DEFAULT_MIXED_PUBLISHERS;
    for (const f of facts.values()) {
        const p = (f.publisher || '').toLowerCase();
        f.laterEditionOk = !!p && mixed.some(m => p.includes(m));
    }

    const askMangaUpdates = await mangaMetadataEnabled();
    let decided = 0, asked = 0;
    for (const row of rows) {
        if (asked >= VERDICT_FILL_PER_CHUNK || used >= DAILY_CAP) break;
        const f = facts.get(`${row.metadataSource}:${row.volumeId}`);
        if (!f) {
            // Nothing to ask about yet (it left Discover, it isn't in the library): to the back of the queue.
            await recordMangaVerdict({ metadataSource: row.metadataSource, volumeId: row.volumeId }, { verdict: 'UNKNOWN', source: row.source as MangaVerdictInput['source'], evidence: 'no title to ask about yet' });
            continue;
        }
        asked++;
        used++;
        let answer: MangaVerdictInput | null;
        try {
            answer = await decideUnknown(f, deps, askMangaUpdates);
        } catch (e) {
            Logger.log(`[Manga Verdict] Couldn't decide ${f.name}: ${getErrorMessage(e)}`, 'warn');
            answer = null;
        }
        if (!answer) {
            await countLookups(today, used);
            Logger.log(`[Manga Verdict] AniList or MangaUpdates didn't answer; ${decided} decided, the rest wait.`, 'info');
            return false;
        }
        await recordMangaVerdict({ metadataSource: row.metadataSource, volumeId: row.volumeId }, answer);
        decided++;
    }
    await countLookups(today, used);
    if (decided) Logger.log(`[Manga Verdict] ${decided} undecided title${decided === 1 ? '' : 's'} decided (${used}/${DAILY_CAP} lookups today).`, 'info');
    return asked >= VERDICT_FILL_PER_CHUNK && used < DAILY_CAP;
}

/** Queues a chunk unless one is already waiting or running. Best effort: never throws. */
export async function queueMangaVerdictFill(delayMs = 0): Promise<void> {
    try {
        const { omnibusQueue } = await import('./queue');
        const { JOB_PRIORITY } = await import('./job-priority');
        const pending = await omnibusQueue.getJobs(['waiting', 'delayed', 'prioritized', 'active']);
        if (pending.some(j => j?.data?.type === 'MANGA_VERDICT_FILL')) return;
        await omnibusQueue.add('MANGA_VERDICT_FILL', { type: 'MANGA_VERDICT_FILL' }, {
            jobId: `MANGA_VERDICT_FILL_${Date.now()}`, priority: JOB_PRIORITY.BACKGROUND, delay: delayMs, removeOnComplete: true, removeOnFail: true,
        });
    } catch (e) {
        Logger.log(`[Manga Verdict] Could not queue the verdict fill: ${getErrorMessage(e)}`, 'warn');
    }
}
