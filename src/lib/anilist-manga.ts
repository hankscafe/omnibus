// One AniList question - "is this title a manga, and from where?" - shared by the manga detector
// (manga-detector.ts) and the manga type fill (manga-type-fill.ts) since v1.4.12-beta.039. Twin of the
// engine's omnibus-engine/src/manga_detector.rs: both read omnibus-engine/tests/fixtures/manga_anilist_match.json.
//
// An AniList entry is a match only when:
//   - it isn't a light novel (format NOVEL);
//   - it comes from Japan, Korea, China or Taiwan (countryOfOrigin): a Western entry, or one with no
//     country, never makes a comic manga;
//   - its English or romaji title equals the asked title once both are normalised (case, accents, curly
//     quotes, punctuation, spacing, fullwidth letters, a trailing edition word such as "Deluxe Edition" or
//     "(3-in-1 Edition)", a trailing "(1999)"); its synonyms count only when the year is known, so a bare
//     "Monster" folder can't match some other work's alias;
//   - it started within 4 years of the asked year, when both are known (the rule before beta.039) - or,
//     for a publisher of both comics and manga (laterEditionOk, beta.051: Dark Horse, Titan...), any time
//     before it: a later English edition of an older manga (Dark Horse's Berserk, 2003, of 1989's).
//     An edition dated before the original never matches.
//
// AniList not answering (a timeout, a 5xx, a 429, no connection) is "unknown", never "not manga": the
// caller logs it and leaves the series as it was. A 429 pauses every AniList question, the engine's too,
// through the lookup_pause_anilist row (the download pauses' JSON shape, service-pause.ts). Questions are
// paced ANILIST_PACE_MS apart across the whole web app.
import { prisma } from './db';
import { Logger } from './logger';

export const ANILIST_URL = 'https://graphql.anilist.co';
export const ANILIST_QUERY = 'query ($search: String) { Page(page: 1, perPage: 10) { media(search: $search, type: MANGA) { id title { romaji english native } synonyms format countryOfOrigin startDate { year } } } }';
export const ANILIST_TIMEOUT_MS = 10_000;
export const ANILIST_PACE_MS = 2000;
export const MANGA_COUNTRIES: readonly string[] = ['JP', 'KR', 'CN', 'TW'];

export interface AniListMedia {
    id?: number | null;
    title?: { romaji?: string | null; english?: string | null; native?: string | null } | null;
    synonyms?: (string | null)[] | null;
    format?: string | null;
    countryOfOrigin?: string | null;
    startDate?: { year?: number | null } | null;
}

export interface AniListMatch {
    id: number | null;
    /** JP, KR, CN or TW. */
    country: string;
}

export type AniListLookup = { ok: true; match: AniListMatch | null } | { ok: false; status?: number; paused?: true };

// --- Titles ---------------------------------------------------------------------------------------------

const YEAR_TAIL = /\s*\([0-9]{4}\)\s*$/;
const EDITION_TAIL = /[\s:,–—-]*[([]?\s*\b(?:deluxe edition|omnibus edition|omnibus|vizbig edition|vizbig|collector['’]?s edition|complete edition|perfect edition|boxed set|box set|[0-9]+\s*-?\s*in\s*-?\s*[0-9]+(?:\s+edition)?)\s*[)\]]?\s*$/i;

/** The title without a trailing "(1999)" or edition word - what AniList is searched for. Never empty
 *  when the title wasn't: "Omnibus" stays "Omnibus". */
export function aniListSearchTitle(title: string): string {
    let s = title.trim();
    for (;;) {
        let changed = false;
        for (const tail of [YEAR_TAIL, EDITION_TAIL]) {
            const next = s.replace(tail, '').trim();
            if (next && next !== s) {
                s = next;
                changed = true;
            }
        }
        if (!changed) return s;
    }
}

/** A title as it is compared: no edition word, accents, quotes or punctuation; lower case; single spaces. */
export function normalizeMangaTitle(title: string): string {
    return aniListSearchTitle(title)
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/['’‘ʼ`"“”]/g, '')
        .replace(/×/g, ' x ')
        .replace(/&/g, ' and ')
        .replace(/[^\p{Alphabetic}\p{N}]+/gu, ' ')
        .trim();
}

/** The first entry that passes every rule above, or null. */
export interface AniListMatchOptions {
    /** beta.051: the asked title's publisher puts out both comics and manga, so its edition may be years later. */
    laterEditionOk?: boolean;
}

export function matchAniListMedia(media: AniListMedia[] | null | undefined, title: string, year: number, opts: AniListMatchOptions = {}): AniListMatch | null {
    const want = normalizeMangaTitle(title);
    if (!want) return null;
    for (const m of media ?? []) {
        if (!m || m.format === 'NOVEL') continue;
        const country = (m.countryOfOrigin ?? '').toUpperCase();
        if (!MANGA_COUNTRIES.includes(country)) continue;
        const names = [m.title?.english, m.title?.romaji, ...(year > 0 ? (m.synonyms ?? []) : [])];
        if (!names.some(n => typeof n === 'string' && normalizeMangaTitle(n) === want)) continue;
        const started = m.startDate?.year;
        if (year > 0 && started && Math.abs(year - started) > 4 && !(opts.laterEditionOk && year > started)) continue;
        return { id: typeof m.id === 'number' ? m.id : null, country };
    }
    return null;
}

// --- Pace -----------------------------------------------------------------------------------------------

/** The gap between two AniList questions from this process (tests set it to 0). */
export const aniListPace = { gapMs: ANILIST_PACE_MS };
let nextTurnAt = 0;

/** Waits for this caller's turn. The slot is taken before the wait, so callers queue in order. */
export async function aniListTurn(sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms))): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, nextTurnAt);
    nextTurnAt = at + aniListPace.gapMs;
    if (at > now) await sleep(at - now);
}

/** Forgets the queue (tests). */
export function resetAniListTurns(): void {
    nextTurnAt = 0;
}

// --- Pause after a 429 ----------------------------------------------------------------------------------

export const ANILIST_PAUSE_KEY = 'lookup_pause_anilist';
const MINUTE = 60_000;
export const ANILIST_PAUSE_CAP_MS = 15 * MINUTE;

export interface AniListPause {
    blockedUntil: number;
    reason: 'rate_limited';
    since: number;
    strikes: number;
    updatedAt: number;
}

/** AniList's Retry-After when it sent one, else a minute doubling with each 429 in a row; 1-15 minutes. */
export function aniListPauseWindowMs(strikes: number, retryAfterMs?: number | null): number {
    const doubling = MINUTE * 2 ** (Math.min(Math.max(strikes, 1), 16) - 1);
    const window = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : doubling;
    return Math.max(MINUTE, Math.min(window, ANILIST_PAUSE_CAP_MS));
}

/** A stored pause, or null when absent or corrupt; an end past the cap reads as the cap. */
export function parseAniListPause(raw: string | null | undefined, now: number = Date.now()): AniListPause | null {
    if (!raw) return null;
    try {
        const p = JSON.parse(raw);
        const blockedUntil = Number(p?.blockedUntil);
        if (!Number.isFinite(blockedUntil) || p?.reason !== 'rate_limited') return null;
        return {
            blockedUntil: Math.min(blockedUntil, now + ANILIST_PAUSE_CAP_MS),
            reason: 'rate_limited',
            since: Number(p.since) || 0,
            strikes: Math.max(1, Number(p.strikes) || 1),
            updatedAt: Number(p.updatedAt) || 0,
        };
    } catch {
        return null;
    }
}

/** The pause after one more 429. A 429 within the cap of the last pause's end counts as the next strike. */
export function nextAniListPause(prev: AniListPause | null, retryAfterMs: number | null | undefined, now: number): AniListPause {
    const recent = prev && now - prev.blockedUntil < ANILIST_PAUSE_CAP_MS ? prev : null;
    const strikes = recent ? recent.strikes + 1 : 1;
    const end = now + aniListPauseWindowMs(strikes, retryAfterMs);
    return {
        blockedUntil: Math.max(prev && prev.blockedUntil > now ? prev.blockedUntil : 0, end),
        reason: 'rate_limited',
        since: recent?.since || now,
        strikes,
        updatedAt: now,
    };
}

async function readAniListPause(now: number): Promise<AniListPause | null> {
    try {
        const row = await prisma.systemSetting.findUnique({ where: { key: ANILIST_PAUSE_KEY } });
        return parseAniListPause(row?.value, now);
    } catch {
        return null;
    }
}

async function armAniListPause(retryAfterMs: number | null, now: number = Date.now()): Promise<void> {
    try {
        const next = nextAniListPause(await readAniListPause(now), retryAfterMs, now);
        const value = JSON.stringify(next);
        await prisma.systemSetting.upsert({ where: { key: ANILIST_PAUSE_KEY }, update: { value }, create: { key: ANILIST_PAUSE_KEY, value } });
        Logger.log(`[Manga Engine] AniList is rate limiting us: its lookups pause for ${Math.round((next.blockedUntil - now) / 1000)}s (strike ${next.strikes}).`, 'warn');
    } catch {
        // best effort: the next 429 arms it
    }
}

function retryAfterMs(res: Response): number | null {
    const seconds = Number(res.headers?.get?.('retry-after'));
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

// --- The question ---------------------------------------------------------------------------------------

/** Asks AniList about `title` (started around `year`; 0 = unknown). Never throws. */
export async function askAniList(title: string, year: number, fetchImpl: typeof fetch = fetch, opts: AniListMatchOptions = {}): Promise<AniListLookup> {
    const search = aniListSearchTitle(title);
    if (!normalizeMangaTitle(search)) return { ok: true, match: null };
    const pause = await readAniListPause(Date.now());
    if (pause && pause.blockedUntil > Date.now()) return { ok: false, paused: true };
    await aniListTurn();
    let res: Response;
    try {
        res = await fetchImpl(ANILIST_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ query: ANILIST_QUERY, variables: { search } }),
            signal: AbortSignal.timeout(ANILIST_TIMEOUT_MS),
        });
    } catch {
        return { ok: false };
    }
    if (res.status === 429) {
        await armAniListPause(retryAfterMs(res));
        return { ok: false, status: 429 };
    }
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => null) as { data?: { Page?: { media?: AniListMedia[] } } } | null;
    if (!data) return { ok: false, status: res.status };
    return { ok: true, match: matchAniListMedia(data.data?.Page?.media, title, year, opts) };
}

/** "paused after a rate limit" / "HTTP 503" / "no connection": why AniList gave no answer. */
export function aniListSilence(answer: { status?: number; paused?: true }): string {
    if (answer.paused) return 'paused after a rate limit';
    return answer.status ? `HTTP ${answer.status}` : 'no connection';
}
