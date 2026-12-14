// The stored manga verdict of a provider volume (MangaVerdict, v1.4.12-beta.042): what the manga detector
// decided, kept by (metadataSource, volumeId) so Discover, For You and the requests can read it later
// (beta.044) instead of guessing again, and so an undecided one can be asked about again (beta.046).
//
// Two rules on every write:
//   - an ADMIN row is never replaced by anything automatic (only an admin's own mark writes one);
//   - a decided row (MANGA / COMIC) never goes back to UNKNOWN: AniList not answering later says nothing new.
// Writes are best effort and never throw: a verdict that can't be stored is asked for again next time.
import { prisma } from './db';
import { Logger } from './logger';
import { getErrorMessage } from './utils/error';

export type MangaVerdictValue = 'MANGA' | 'COMIC' | 'UNKNOWN';
// DISCOVER: an UNKNOWN the engine's Discover / For You sync kept (beta.044), for the fill job to ask about.
export type MangaVerdictSource = 'ADMIN' | 'PUBLISHER' | 'CONCEPT' | 'WESTERN' | 'COMICINFO' | 'ANILIST' | 'MANGAUPDATES' | 'SERIES' | 'DISCOVER';

export interface MangaVerdictKey {
    metadataSource: string;
    volumeId: string;
}

export interface MangaVerdictInput {
    verdict: MangaVerdictValue;
    source: MangaVerdictSource;
    mangaType?: string | null;
    evidence?: string | null;
}

const KEYED_SOURCES = ['COMICVINE', 'METRON'];
const EVIDENCE_MAX = 200;

/** The key for a provider volume, or null when there is none to keep a verdict under: no id, the "0" of a
 *  title-level request, a placeholder (`unmatched_...`), or a source that isn't ComicVine or Metron. */
export function mangaVerdictKey(metadataSource: string | null | undefined, volumeId: string | number | null | undefined): MangaVerdictKey | null {
    const source = (metadataSource || 'COMICVINE').toUpperCase();
    const id = volumeId === null || volumeId === undefined ? '' : String(volumeId).trim();
    if (!KEYED_SOURCES.includes(source) || !id || id === '0' || id.startsWith('unmatched_')) return null;
    return { metadataSource: source, volumeId: id };
}

/** An admin said this volume is (or isn't) manga (the series dialog, the bulk action; Discover from beta.044):
 *  kept as ADMIN, over anything there. Never throws. */
export async function setAdminMangaVerdict(key: MangaVerdictKey | null | undefined, isManga: boolean, evidence = 'set by an admin'): Promise<void> {
    if (!key) return;
    const data = { verdict: isManga ? 'MANGA' : 'COMIC', source: 'ADMIN', mangaType: null, evidence, checkedAt: new Date() };
    try {
        await prisma.mangaVerdict.upsert({ where: { metadataSource_volumeId: key }, update: data, create: { ...key, ...data } });
    } catch (e) {
        Logger.log(`[Manga Verdict] Couldn't keep the admin's verdict for ${key.metadataSource} ${key.volumeId}: ${getErrorMessage(e)}`, 'warn');
    }
}

/** A decided verdict kept for `key` - an admin's, or MANGA / COMIC from any source - or null (none, an
 *  UNKNOWN, or the table can't be read). The request routes take it before asking the detector again. */
export async function keptMangaVerdict(key: MangaVerdictKey | null | undefined): Promise<{ isManga: boolean; source: string } | null> {
    if (!key) return null;
    try {
        const row = await prisma.mangaVerdict.findUnique({ where: { metadataSource_volumeId: key }, select: { verdict: true, source: true } });
        if (!row || (row.verdict !== 'MANGA' && row.verdict !== 'COMIC')) return null;
        return { isManga: row.verdict === 'MANGA', source: row.source };
    } catch {
        return null;
    }
}

/** Keeps a verdict for `key` under the two rules above. Never throws. */
export async function recordMangaVerdict(key: MangaVerdictKey | null | undefined, input: MangaVerdictInput): Promise<void> {
    if (!key || input.source === 'ADMIN') return;
    const data = {
        verdict: input.verdict,
        source: input.source,
        mangaType: input.mangaType ?? null,
        evidence: input.evidence ? input.evidence.slice(0, EVIDENCE_MAX) : null,
        checkedAt: new Date(),
    };
    try {
        const replaceable = input.verdict === 'UNKNOWN'
            ? { source: { not: 'ADMIN' }, verdict: 'UNKNOWN' }
            : { source: { not: 'ADMIN' } };
        const { count } = await prisma.mangaVerdict.updateMany({ where: { ...key, ...replaceable }, data });
        if (count > 0) return;
        const existing = await prisma.mangaVerdict.findUnique({ where: { metadataSource_volumeId: key }, select: { id: true } });
        if (existing) return; // an ADMIN row, or a decided one that UNKNOWN mustn't undo
        await prisma.mangaVerdict.create({ data: { ...key, ...data } });
    } catch (e) {
        // A race on the unique key (another write created it first) lands here too: that write stands.
        Logger.log(`[Manga Verdict] Couldn't keep the verdict for ${key.metadataSource} ${key.volumeId}: ${getErrorMessage(e)}`, 'debug');
    }
}
