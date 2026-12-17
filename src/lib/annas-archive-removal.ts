// src/lib/annas-archive-removal.ts
//
// v1.4.12-beta.059: Anna's Archive was removed - the site was taken down and isn't coming back. What an
// install kept for it is cleared at start-up (db-init.ts). Each step finds nothing to do on later starts:
//  - its entry in the saved automation search order (search_source_priority) and any legacy one in the
//    hoster order (hoster_priority) - an order left with nothing in it is deleted, so the default applies;
//  - its settings (annas_archive_*) and its saved API key (its HosterAccount row);
//  - a request held for a manual download on an Anna's Archive link is searched again, so GetComics and
//    Prowlarr get a try: its Download Manually link pointed at a site that's gone.
import { prisma } from '@/lib/db';
import { Logger } from '@/lib/logger';
import { requeueWithNextRelease } from '@/lib/requeue';
import { getErrorMessage } from '@/lib/utils/error';

const ANNAS_ARCHIVE = 'annas_archive';

/** The note a request searched again by the clean-up carries until the search writes its own. */
export const ANNAS_ARCHIVE_REMOVED_NOTE = "Anna's Archive was removed in v1.4.12 (the site was taken down), so this request is searched again with your other sources.";

/**
 * A saved order (a JSON array of names, or of `{ source | hoster, enabled }`) without Anna's Archive.
 * null when it has no Anna's Archive entry, or can't be read - then it is left alone.
 */
export function withoutAnnasArchive(value: string | null | undefined, field: 'source' | 'hoster'): string | null {
    if (!value) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return null; }
    if (!Array.isArray(parsed)) return null;
    const isAnnas = (entry: unknown) => entry === ANNAS_ARCHIVE
        || (typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>)[field] === ANNAS_ARCHIVE);
    if (!parsed.some(isAnnas)) return null;
    return JSON.stringify(parsed.filter(entry => !isAnnas(entry)));
}

/** An Anna's Archive link: on any of its domains (they rotated), or its /md5/ page on a mirror of its own. */
export function isAnnasArchiveLink(url: string | null | undefined): boolean {
    if (!url) return false;
    return /annas-archive\./i.test(url) || /\/md5\/[a-f0-9]{32}/i.test(url);
}

/** The saved orders, settings and API key. Says in the log what it cleared, and nothing when there was nothing. */
export async function clearAnnasArchiveLeftovers(): Promise<string[]> {
    const cleared: string[] = [];
    for (const [key, field] of [['search_source_priority', 'source'], ['hoster_priority', 'hoster']] as const) {
        const row = await prisma.systemSetting.findUnique({ where: { key } });
        const next = withoutAnnasArchive(row?.value, field);
        if (next === null) continue;
        if (next === '[]') await prisma.systemSetting.delete({ where: { key } });
        else await prisma.systemSetting.update({ where: { key }, data: { value: next } });
        cleared.push(`its place in ${key === 'search_source_priority' ? 'the search order' : 'the hoster order'}`);
    }
    const settings = await prisma.systemSetting.deleteMany({ where: { key: { startsWith: ANNAS_ARCHIVE } } });
    if (settings.count > 0) cleared.push(`${settings.count} setting${settings.count === 1 ? '' : 's'}`);
    const keys = await prisma.hosterAccount.deleteMany({ where: { hoster: ANNAS_ARCHIVE } });
    if (keys.count > 0) cleared.push('its saved API key');
    if (cleared.length > 0) {
        Logger.log(`[DB Init] Anna's Archive was removed in v1.4.12; cleared ${cleared.join(', ')}.`, 'success');
    }
    return cleared;
}

/**
 * Requests held for a manual download on an Anna's Archive link, searched again in an admin's name (a fresh
 * start, as Retry is). The dead link is blocked; the release title isn't, so GetComics or an indexer can
 * still offer the same release. Returns how many went back to search.
 */
export async function researchAnnasArchiveHolds(): Promise<number> {
    const held = await prisma.request.findMany({
        where: { status: 'MANUAL_DDL', OR: [{ downloadLink: { contains: 'annas-archive' } }, { downloadLink: { contains: '/md5/' } }] },
    });
    let searched = 0;
    for (const req of held) {
        if (!isAnnasArchiveLink(req.downloadLink)) continue;
        try {
            await prisma.request.update({ where: { id: req.id }, data: { statusNote: ANNAS_ARCHIVE_REMOVED_NOTE } });
            await requeueWithNextRelease(req, { title: null }, { byAdmin: true });
            searched++;
        } catch (e) {
            Logger.log(`[DB Init] Couldn't search again for "${req.activeDownloadName || req.id}" (held on an Anna's Archive link): ${getErrorMessage(e)}`, 'error');
        }
    }
    if (searched > 0) {
        Logger.log(`[DB Init] Anna's Archive was removed in v1.4.12; ${searched} request(s) held on its links are searched again.`, 'success');
    }
    return searched;
}
