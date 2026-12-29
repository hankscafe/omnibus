// src/lib/requeue.ts
//
// "Try the next release": a download that can't be used - the client reported it failed (cron), or
// the archive that arrived can't be read (#240, importer) - blocks BOTH the link it came from and its
// release title, puts the request back to PENDING and searches again. After three tries the request
// is parked STALLED instead (the monitor's dead-request sweep takes it from there).
//
// Request Management's "Search again (skip this release)" (Needs Review slice) takes the same step for a
// request that needs review, in an admin's name: a fresh start, as Retry is - no cap, the count starts
// over - and the answer never waits on the queue.
import { prisma } from '@/lib/db';
import { Logger } from '@/lib/logger';
import { JOB_PRIORITY } from '@/lib/job-priority';
import { issueNumberOf } from '@/lib/request-dedupe';
import { laneLabel } from '@/lib/request-lane';
import { requestIsManga } from '@/lib/request-manga';
import { getErrorMessage } from '@/lib/utils/error';
import { COMIC_EXT_REGEX } from '@/lib/utils/formats';

const MAX_RETRIES = 3;

type RequeueableRequest = {
    id: string;
    retryCount: number | null;
    failedLinks?: string | null;
    downloadLink: string | null;
    volumeId: string | null;
    metadataSource?: string | null;
    activeDownloadName: string | null;
    name?: string | null;
    issueNumber?: string | null;
    isAnnual?: boolean | null;
    attachedVolumeId?: string | null;
};

/**
 * The search for the request's own issue, in its lane (15D): an attached volume's issue by the volume's
 * own name ("Batman '96 Annual #3", "Ark-M #3"), an annual of no volume as the series' annual, anything
 * else as the series' issue.
 */
async function laneSearchName(seriesName: string, req: RequeueableRequest, number: string): Promise<string> {
    const lane = { isAnnual: req.isAnnual ?? null, attachedVolumeId: req.attachedVolumeId ?? null };
    if (lane.attachedVolumeId) {
        const volume = await prisma.attachedVolume.findUnique({ where: { id: lane.attachedVolumeId }, select: { name: true } }).catch(() => null);
        const name = (volume?.name ?? '').trim();
        if (name) return laneLabel(lane, number, name);
    }
    return lane.isAnnual ? `${seriesName} Annual #${number}` : `${seriesName} #${number}`;
}

/** Request.failedLinks with these added: the links and release titles a later search skips. A direct download is
 *  named "<release title>.cbz", so the name goes in without its extension too (beta.070): with it, it never was the
 *  title the search compares, and GetComics' same release came back. */
export function blockedReleases(failedLinks: string | null | undefined, ...entries: (string | null | undefined)[]): string {
    let failed: string[] = [];
    try { failed = JSON.parse(failedLinks || '[]'); } catch { /* start a fresh list */ }
    for (const entry of entries.flatMap(e => [e, e && !e.startsWith('http') ? e.replace(COMIC_EXT_REGEX, '') : null])) {
        if (entry && !failed.includes(entry)) failed.push(entry);
    }
    return JSON.stringify(failed);
}

export async function requeueWithNextRelease(
    req: RequeueableRequest,
    blocked: { title?: string | null },
    opts: { byAdmin?: boolean } = {},
): Promise<'requeued' | 'stalled'> {
    const label = req.activeDownloadName || req.id;
    if (!opts.byAdmin && (req.retryCount || 0) >= MAX_RETRIES) {
        Logger.log(`[Requeue] Request "${label}" failed ${MAX_RETRIES} times. Marking as STALLED.`, 'error');
        // beta.022: say why - it used to be parked with no note.
        await prisma.request.update({ where: { id: req.id }, data: {
            status: 'STALLED',
            statusNote: `${MAX_RETRIES} releases were tried and none could be used; the last was "${blocked.title || label}". Pick one with Interactive Search, or use Retry to search again.`,
        } });
        return 'stalled';
    }

    // An admin's ask is a fresh start (as Retry is), not one more failed try.
    const retryCount = opts.byAdmin ? 0 : (req.retryCount || 0) + 1;
    await prisma.request.update({
        where: { id: req.id },
        data: {
            status: 'PENDING',
            downloadLink: null,
            retryCount,
            // Block BOTH the specific hash/url and the exact release title.
            failedLinks: blockedReleases(req.failedLinks, req.downloadLink, blocked.title),
        } as any,
    });
    Logger.log(opts.byAdmin
        ? `[Requeue] Re-queuing "${label}" for an admin, skipping the release it got.`
        : `[Requeue] Re-queuing "${label}" (Attempt ${retryCount}/${MAX_RETRIES})`, 'info');

    // Reconstruct the search context: the series' own name + the request's issue when the series is
    // known, so a dirty release title never becomes the query. By now the request's name is the release's
    // title, which needn't carry a "#" - its stored number first (#240), and its lane (15D).
    const { searchAndDownload } = await import('@/lib/automation');
    const series = req.volumeId && req.volumeId !== '0'
        ? await prisma.series.findFirst({ where: { metadataId: req.volumeId, ...(req.metadataSource ? { metadataSource: req.metadataSource } : {}) } })
        : null;

    let searchYear = series?.year?.toString() || '';
    if (!searchYear && req.activeDownloadName) {
        const yearMatch = req.activeDownloadName.match(/\b(19\d{2}|20\d{2})\b/);
        if (yearMatch) searchYear = yearMatch[1];
    }

    let searchName = req.name || req.activeDownloadName || 'Unknown';
    if (series) {
        const cleanTitle = (req.activeDownloadName || '').replace(/\.\w+$/, '');
        const number = issueNumberOf({ issueNumber: req.issueNumber, activeDownloadName: cleanTitle }) || '1';
        searchName = await laneSearchName(series.name, req, number);
    }

    // Someone is still waiting on this request, so the re-search goes ahead of the Series Monitor's
    // own searches - but behind a fresh single ask (job-priority.ts).
    const search = searchAndDownload(req.id, searchName, searchYear, series?.publisher || 'Unknown', requestIsManga(req, series), false, JOB_PRIORITY.BULK);
    if (opts.byAdmin) {
        // The admin's answer never waits on the queue: with Redis down BullMQ retries for minutes (#198).
        search.catch(e => Logger.log(`[Requeue] Couldn't queue the search for "${label}": ${getErrorMessage(e)}`, 'error'));
    } else {
        await search;
    }
    return 'requeued';
}
