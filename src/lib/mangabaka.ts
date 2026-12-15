// MangaBaka coverage check (v1.4.12-beta.053): what MangaBaka (mangabaka.org) knows of a manga series - its
// English editions ("collections") and whether their volumes ("works") carry release dates, ISBNs and covers.
// Read-only and admin-started (Settings → Discovery): nothing here is stored. It is the measurement a later
// volume-data import is built from, so it also reports any field it expected and didn't find.
//
// MangaBaka's terms (mangabaka.org/developers): free for open-source use, credit MangaBaka, no bulk harvesting,
// stay inside the rate limits (180 requests a minute, 429 with Retry-After). Omnibus asks once every 2 seconds,
// only about series in the library, and stops on a 429 for as long as MangaBaka asks.
import { Logger } from './logger';
import type { BakaEdition, BakaSeries, Base, ProbeFinding, WorksSummary } from './mangabaka-report';

export { summarizeProbe } from './mangabaka-report';
export type { BakaEdition, BakaSeries, ProbeFinding, ProbeSummary, WorksSummary } from './mangabaka-report';

export const MANGABAKA_API = 'https://api.mangabaka.org/v1';
export const MANGABAKA_SITE = 'https://mangabaka.org';
export const MANGABAKA_PACE_MS = 2000;
export const MANGABAKA_TIMEOUT_MS = 10_000;
/** The most series one check asks about. */
export const MANGABAKA_PROBE_LIMIT = 25;
const USER_AGENT = 'Omnibus (self-hosted comic and manga manager)';

export const mangaBakaPace = { gapMs: MANGABAKA_PACE_MS };
let nextTurnAt = 0;
let pausedUntil = 0;
async function turn(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, nextTurnAt);
    nextTurnAt = at + mangaBakaPace.gapMs;
    if (at > now) await new Promise(r => setTimeout(r, at - now));
}
export function resetMangaBakaTurns(): void { nextTurnAt = 0; pausedUntil = 0; }

type Answer = { ok: true; data: unknown; count: number | null } | { ok: false; status?: number; retryAfterS?: number };

async function call(path: string, fetchImpl: typeof fetch): Promise<Answer> {
    const now = Date.now();
    if (now < pausedUntil) return { ok: false, status: 429, retryAfterS: Math.ceil((pausedUntil - now) / 1000) };
    await turn();
    let res: Response;
    try {
        res = await fetchImpl(`${MANGABAKA_API}${path}`, {
            headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
            signal: AbortSignal.timeout(MANGABAKA_TIMEOUT_MS),
        });
    } catch {
        return { ok: false };
    }
    if (res.status === 429) {
        const s = Number(res.headers?.get?.('retry-after'));
        const wait = Number.isFinite(s) && s > 0 ? Math.min(s, 3600) : 10;
        pausedUntil = Date.now() + wait * 1000;
        Logger.log(`[MangaBaka] Asked to slow down: waiting ${wait} s`, 'warn');
        return { ok: false, status: 429, retryAfterS: wait };
    }
    if (!res.ok) return { ok: false, status: res.status };
    const body = await res.json().catch(() => null) as { data?: unknown; pagination?: { count?: unknown } } | null;
    if (!body || typeof body !== 'object' || !('data' in body)) return { ok: false, status: res.status };
    const count = Number(body.pagination?.count);
    return { ok: true, data: body.data, count: body.pagination && Number.isFinite(count) ? count : null };
}

/** MangaUpdates' numeric series id as the base-36 slug MangaBaka (and MangaUpdates' own pages) use. */
export function mangaUpdatesSlug(id: string | null | undefined): string | null {
    if (!id || !/^\d{1,20}$/.test(id)) return null;
    return BigInt(id).toString(36);
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The MangaBaka series a source lookup answers with (`data.series[]`), an unmerged one first. */
export function parseLookup(data: unknown): BakaSeries | null {
    const all = arr(obj(data)?.series).map(obj).filter((s): s is Record<string, unknown> => !!s && Number.isInteger(s.id) && (s.id as number) > 0);
    const s = all.find(x => x.merged_with == null) ?? all[0];
    if (!s) return null;
    const id = s.id as number;
    return { id, title: str(s.title), url: str(s.canonical_url) ?? `${MANGABAKA_SITE}/${id}` };
}

export function parseCollections(data: unknown): BakaEdition[] {
    return arr(data).map(obj).filter((c): c is Record<string, unknown> => !!c && !!str(c.id)).map(c => ({
        id: str(c.id) as string,
        title: str(c.title),
        language: str(obj(c.language)?.iso)?.toLowerCase() ?? null,
        publisher: str(obj(c.publisher)?.name),
        edition: str(obj(c.edition)?.name),
        medium: str(c.medium)?.toLowerCase() ?? null,
        volumes: Number.isInteger(c.count_main) ? c.count_main as number : null,
    }));
}

/** The English edition a volume import would follow: print before digital, the standard edition before a box set
 *  or omnibus, then the one with the most volumes. */
export function pickEnglishEdition(editions: BakaEdition[]): BakaEdition | null {
    const english = editions.filter(e => e.language === 'en');
    if (!english.length) return null;
    const rank = (e: BakaEdition) => [e.medium === 'digital' ? 1 : 0, /standard/i.test(e.edition ?? '') ? 0 : 1, -(e.volumes ?? 0)];
    return [...english].sort((a, b) => {
        const ra = rank(a), rb = rank(b);
        for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
        return 0;
    })[0];
}

const isbnOf = (w: Record<string, unknown>) => arr(w.identifiers).map(obj).find(i => i?.name === 'isbn' && str(i.id))?.id as string | undefined;
const dateOf = (w: Record<string, unknown>) => (typeof w.release_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(w.release_date) ? w.release_date : null);
const hasCover = (w: Record<string, unknown>) => arr(w.images).map(obj).some(i => !!str(obj(i?.image)?.url_template) || !!str(obj(obj(i?.image)?.raw)?.url));

export function summarizeWorks(data: unknown, total: number | null): WorksSummary {
    const works = arr(data).map(obj).filter((w): w is Record<string, unknown> => !!w);
    const w0 = works[0];
    return {
        total,
        looked: works.length,
        withDate: works.filter(w => dateOf(w)).length,
        withIsbn: works.filter(w => isbnOf(w)).length,
        withCover: works.filter(hasCover).length,
        first: w0 ? { volume: str(w0.sequence_string) ?? (Number.isFinite(w0.sequence_numeric) ? String(w0.sequence_numeric) : null), releaseDate: dateOf(w0), isbn: isbnOf(w0) ?? null } : null,
    };
}

/** The fields a volume import would read. One missing from every object of a reply means MangaBaka's shape
 *  changed (its /v1 is stable, but the check says so rather than assume). */
export const COLLECTION_FIELDS = ['id', 'language', 'publisher', 'edition', 'medium', 'count_main'];
export const WORK_FIELDS = ['release_date', 'identifiers', 'images', 'sequence_string', 'sequence_numeric'];
export function missingFields(objects: unknown, fields: string[], prefix: string): string[] {
    const rows = arr(objects).map(obj).filter((o): o is Record<string, unknown> => !!o);
    if (!rows.length) return [];
    return fields.filter(f => rows.every(r => !(f in r))).map(f => `${prefix}.${f}`);
}

function failed(base: Base, a: Extract<Answer, { ok: false }>): ProbeFinding {
    if (a.status === 429) return { ...base, status: 'paused', retryAfterS: a.retryAfterS ?? 10 };
    return { ...base, status: 'error', detail: a.status ? `MangaBaka answered ${a.status}` : 'MangaBaka did not answer' };
}

/** Asks MangaBaka about one series by its MangaUpdates link: at most three requests (the lookup, its editions,
 *  the first page of its English edition's volumes). */
export async function probeSeries(series: { id: string; name: string; mangaLinkId: string | null }, fetchImpl: typeof fetch = fetch): Promise<ProbeFinding> {
    const base = { seriesId: series.id, name: series.name };
    const slug = mangaUpdatesSlug(series.mangaLinkId);
    if (!slug) return { ...base, status: 'error', detail: 'its MangaUpdates id is not one MangaBaka can look up' };

    const lookup = await call(`/source/manga-updates/${slug}`, fetchImpl);
    if (!lookup.ok) return lookup.status === 404 ? { ...base, status: 'not_found' } : failed(base, lookup);
    const baka = parseLookup(lookup.data);
    if (!baka) return { ...base, status: 'not_found' };

    const cols = await call(`/series/${baka.id}/collections`, fetchImpl);
    if (!cols.ok) return failed(base, cols);
    const editions = parseCollections(cols.data);
    const english = pickEnglishEdition(editions);
    const missing = missingFields(cols.data, COLLECTION_FIELDS, 'collection');

    let works: WorksSummary | null = null;
    if (english) {
        const w = await call(`/collections/${encodeURIComponent(english.id)}/works`, fetchImpl);
        if (!w.ok) return failed(base, w);
        works = summarizeWorks(w.data, w.count);
        missing.push(...missingFields(w.data, WORK_FIELDS, 'work'));
    }
    return { ...base, status: 'found', baka, editions: editions.length, english, englishEditions: editions.filter(e => e.language === 'en').length, works, missing };
}

/** Up to n items spread evenly through the list (the first always among them), so a big library's check isn't
 *  only its A's. */
export function evenSample<T>(items: T[], n: number): T[] {
    if (items.length <= n) return items;
    return Array.from({ length: n }, (_, i) => items[Math.floor((i * items.length) / n)]);
}
