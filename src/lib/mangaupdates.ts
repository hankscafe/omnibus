// MangaUpdates (Baka-Updates) API v1 - the manga series link (v1.4.12-beta.045) and, from beta.046, a second
// opinion on whether a title is manga at all. Keyless public endpoints. Their terms: "You will credit
// MangaUpdates when using data provided by this API", "employ caching mechanisms", "reasonable spacing
// between requests" - so: every call goes through one gate MANGAUPDATES_PACE_MS apart, a 429 or a 5xx
// pauses every MangaUpdates call (lookup_pause_mangaupdates, the AniList pause's shape), series details are
// kept in the series' own mangaInfo and refreshed monthly, and the series page credits MangaUpdates.
//
// Parsing is tolerant: a reply of a shape this version doesn't know is "no answer", never a throw.
import { prisma } from './db';
import { Logger } from './logger';

export const MANGAUPDATES_API = 'https://api.mangaupdates.com/v1';
export const MANGAUPDATES_PACE_MS = 1000;
export const MANGAUPDATES_TIMEOUT_MS = 10_000;
export const MANGAUPDATES_PAUSE_KEY = 'lookup_pause_mangaupdates';
const MINUTE = 60_000;
export const MANGAUPDATES_PAUSE_CAP_MS = 30 * MINUTE;

export interface MuSearchHit {
    id: string;
    title: string;
    /** The name the search matched - the title or one of its associated names. */
    hitTitle: string;
    type: string;
    year: number | null;
}

export interface MuSeries {
    id: string;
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
    publishers: { original: string[]; english: { name: string; notes: string | null }[] };
    cover: string | null;
    /** MangaUpdates' synopsis, as it sends it (HTML-ish); sanitised wherever it is shown. */
    description: string | null;
}

export type MuAnswer<T> = { ok: true; value: T } | { ok: false; status?: number; paused?: true };

// --- pace and pause (anilist-manga.ts's pattern) ----------------------------------------------------------

export const mangaUpdatesPace = { gapMs: MANGAUPDATES_PACE_MS };
let nextTurnAt = 0;
async function turn(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, nextTurnAt);
    nextTurnAt = at + mangaUpdatesPace.gapMs;
    if (at > now) await new Promise(r => setTimeout(r, at - now));
}
export function resetMangaUpdatesTurns(): void { nextTurnAt = 0; }

interface Pause { blockedUntil: number; reason: 'rate_limited'; since: number; strikes: number; updatedAt: number }

export function mangaUpdatesPauseWindowMs(strikes: number, retryAfterMs?: number | null): number {
    const doubling = MINUTE * 2 ** (Math.min(Math.max(strikes, 1), 16) - 1);
    const w = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : doubling;
    return Math.max(MINUTE, Math.min(w, MANGAUPDATES_PAUSE_CAP_MS));
}

function parsePause(raw: string | null | undefined, now: number): Pause | null {
    if (!raw) return null;
    try {
        const p = JSON.parse(raw);
        const blockedUntil = Number(p?.blockedUntil);
        if (!Number.isFinite(blockedUntil) || p?.reason !== 'rate_limited') return null;
        return { blockedUntil: Math.min(blockedUntil, now + MANGAUPDATES_PAUSE_CAP_MS), reason: 'rate_limited', since: Number(p.since) || 0, strikes: Math.max(1, Number(p.strikes) || 1), updatedAt: Number(p.updatedAt) || 0 };
    } catch {
        return null;
    }
}

async function readPause(now: number): Promise<Pause | null> {
    try {
        return parsePause((await prisma.systemSetting.findUnique({ where: { key: MANGAUPDATES_PAUSE_KEY } }))?.value, now);
    } catch {
        return null;
    }
}

async function armPause(retryAfterMs: number | null): Promise<void> {
    const now = Date.now();
    try {
        const prev = await readPause(now);
        const recent = prev && now - prev.blockedUntil < MANGAUPDATES_PAUSE_CAP_MS ? prev : null;
        const strikes = recent ? recent.strikes + 1 : 1;
        const next: Pause = {
            blockedUntil: Math.max(prev && prev.blockedUntil > now ? prev.blockedUntil : 0, now + mangaUpdatesPauseWindowMs(strikes, retryAfterMs)),
            reason: 'rate_limited', since: recent?.since || now, strikes, updatedAt: now,
        };
        const value = JSON.stringify(next);
        await prisma.systemSetting.upsert({ where: { key: MANGAUPDATES_PAUSE_KEY }, update: { value }, create: { key: MANGAUPDATES_PAUSE_KEY, value } });
        Logger.log(`[MangaUpdates] It isn't answering (or rate limits us): its lookups pause for ${Math.round((next.blockedUntil - now) / 1000)}s (strike ${next.strikes}).`, 'warn');
    } catch {
        // best effort
    }
}

/** One call: paced, paused, timed out; a 429 or a 5xx arms the pause. Never throws. */
async function call(path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<MuAnswer<unknown>> {
    const pause = await readPause(Date.now());
    if (pause && pause.blockedUntil > Date.now()) return { ok: false, paused: true };
    await turn();
    let res: Response;
    try {
        res = await fetchImpl(`${MANGAUPDATES_API}${path}`, {
            ...init,
            headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'Omnibus (self-hosted comic and manga manager)' },
            signal: AbortSignal.timeout(MANGAUPDATES_TIMEOUT_MS),
        });
    } catch {
        return { ok: false };
    }
    if (res.status === 429 || res.status >= 500) {
        const seconds = Number(res.headers?.get?.('retry-after'));
        await armPause(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null);
        return { ok: false, status: res.status };
    }
    if (res.status === 404) return { ok: true, value: null };
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => undefined);
    return data === undefined ? { ok: false, status: res.status } : { ok: true, value: data };
}

// --- shapes -------------------------------------------------------------------------------------------------

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const year = (v: unknown) => {
    const n = parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) && n > 1800 ? n : null;
};
const idOf = (v: unknown) => (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)) ? String(v) : '');

export function parseSearch(data: unknown): MuSearchHit[] | null {
    const results = (data as { results?: unknown })?.results;
    if (!Array.isArray(results)) return null;
    const hits: MuSearchHit[] = [];
    for (const r of results) {
        const rec = (r as { record?: Record<string, unknown> })?.record;
        const id = idOf(rec?.series_id);
        const title = str(rec?.title);
        if (!id || !title) continue;
        hits.push({ id, title, hitTitle: str((r as { hit_title?: unknown }).hit_title) || title, type: str(rec?.type), year: year(rec?.year) });
    }
    return hits;
}

export function parseSeries(data: unknown): MuSeries | null {
    const d = data as Record<string, unknown> | null;
    const id = idOf(d?.series_id);
    const title = str(d?.title);
    if (!d || !id || !title) return null;
    const list = <T,>(v: unknown, pick: (x: Record<string, unknown>) => T | null): T[] =>
        Array.isArray(v) ? v.map(x => (x && typeof x === 'object' ? pick(x as Record<string, unknown>) : null)).filter((x): x is T => x !== null) : [];
    const people = list(d.authors, a => (str(a.name) ? { name: str(a.name), type: str(a.type).toLowerCase() } : null));
    const publishers = list(d.publishers, p => (str(p.publisher_name) ? { name: str(p.publisher_name), type: str(p.type).toLowerCase(), notes: str(p.notes) || null } : null));
    const image = (d.image as { url?: { original?: unknown } } | undefined)?.url?.original;
    return {
        id,
        url: str(d.url) || null,
        title,
        associated: list(d.associated, a => str(a.title) || null),
        type: str(d.type),
        year: year(d.year),
        status: str(d.status) || null,
        completed: typeof d.completed === 'boolean' ? d.completed : null,
        licensed: typeof d.licensed === 'boolean' ? d.licensed : null,
        genres: list(d.genres, g => str(g.genre) || null),
        authors: people.filter(p => p.type !== 'artist').map(p => p.name),
        artists: people.filter(p => p.type === 'artist').map(p => p.name),
        publishers: {
            original: publishers.filter(p => p.type === 'original').map(p => p.name),
            english: publishers.filter(p => p.type === 'english').map(p => ({ name: p.name, notes: p.notes })),
        },
        cover: str(image) || null,
        description: str(d.description) || null,
    };
}

// --- the two questions --------------------------------------------------------------------------------------

/** Series whose title or an associated name matched `title`. Never throws. */
export async function searchMangaUpdates(title: string, fetchImpl: typeof fetch = fetch): Promise<MuAnswer<MuSearchHit[]>> {
    const answer = await call('/series/search', { method: 'POST', body: JSON.stringify({ search: title, perpage: 10 }) }, fetchImpl);
    if (!answer.ok) return answer;
    const hits = parseSearch(answer.value);
    return hits ? { ok: true, value: hits } : { ok: false };
}

/** One series' record, or null when MangaUpdates has none by that id. Never throws. */
export async function getMangaUpdatesSeries(id: string, fetchImpl: typeof fetch = fetch): Promise<MuAnswer<MuSeries | null>> {
    if (!/^\d+$/.test(id)) return { ok: true, value: null };
    const answer = await call(`/series/${id}`, { method: 'GET' }, fetchImpl);
    if (!answer.ok) return answer;
    if (answer.value === null) return { ok: true, value: null };
    const series = parseSeries(answer.value);
    return series ? { ok: true, value: series } : { ok: false };
}
