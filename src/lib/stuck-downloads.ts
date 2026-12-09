// src/lib/stuck-downloads.ts
//
// beta.024: a download nothing is running any more, left at Downloading for good.
//
// Our own direct download (download-clients.ts downloadDirectFile) runs in the app's own process,
// awaiting the engine's stream. When the app restarts mid-download nothing is waiting on it any more:
// the request stayed Downloading, no retry ever came (the download check retries a Stalled download,
// not a Downloading one), and nothing said so. The download now stamps its request as it starts and
// every few minutes while it runs (Request.directDownloadAt); a stamp gone stale means nothing is
// running it, and the download check parks it Stalled, to be downloaded again like any download that
// failed. The stamp is cleared as the download finishes (the importer owns the request from there) and
// by any status write that doesn't carry it (status-note.ts), so a request that moved on is never
// taken for a stuck one.
//
// A download client's download (a torrent, an NZB) is not ours to judge: the client list is read
// with each client's errors swallowed (an unreachable client lists nothing) and SABnzbd's history is
// read 20 items deep, so "no client lists it" is a reason to look, never to act. System Health says
// so (health-checker.ts); nothing changes the request.
import { prisma } from '@/lib/db';
import { Logger } from '@/lib/logger';

/** How often a running direct download re-stamps its request. */
export const DIRECT_DOWNLOAD_HEARTBEAT_MS = 5 * 60 * 1000;
/** A stamp this old (six missed beats) means nothing is running the download. */
export const DIRECT_DOWNLOAD_STALE_MS = 30 * 60 * 1000;
/** A download client's download Downloading this long, with no client listing it, is shown in System Health. */
export const CLIENT_DOWNLOAD_QUIET_MS = 24 * 60 * 60 * 1000;

/** Re-stamps the request every few minutes while its direct download runs; returns the stop. */
export function startDirectDownloadHeartbeat(requestId: string): () => void {
    const timer = setInterval(() => {
        prisma.request
            .updateMany({ where: { id: requestId, status: 'DOWNLOADING' }, data: { directDownloadAt: new Date() } })
            .catch(() => { /* the next beat tries again; a missed one is what the stale bound allows for */ });
    }, DIRECT_DOWNLOAD_HEARTBEAT_MS);
    timer.unref?.();
    return () => clearInterval(timer);
}

/**
 * Parks, Stalled, every Downloading request whose direct download stopped stamping it: the download
 * check downloads it again (up to its three tries), and its note says what happened. Returns how many.
 */
export async function reconcileStuckDirectDownloads(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - DIRECT_DOWNLOAD_STALE_MS);
    const stuck = await prisma.request.findMany({
        where: { status: 'DOWNLOADING', directDownloadAt: { lt: cutoff } },
        select: { id: true, activeDownloadName: true, retryCount: true },
    });
    let parked = 0;
    for (const req of stuck) {
        const tried = req.retryCount ?? 0;
        const next = tried < 3
            ? 'It is downloaded again automatically.'
            : `It was tried ${tried} times already: use Retry to download it again.`;
        // Guarded on the stale stamp: a beat that landed since the read keeps the download running.
        const { count } = await prisma.request.updateMany({
            where: { id: req.id, status: 'DOWNLOADING', directDownloadAt: { lt: cutoff } },
            data: {
                status: 'STALLED',
                progress: 0,
                statusNote: `The download stopped with nothing running it: the app may have restarted while it downloaded. ${next}`,
            },
        });
        if (count === 0) continue;
        parked++;
        Logger.log(`[Downloads] "${req.activeDownloadName || req.id}" was left Downloading with nothing running it (no sign of life for ${Math.round(DIRECT_DOWNLOAD_STALE_MS / 60000)} min): parked Stalled. ${next}`, 'warn');
    }
    return parked;
}

type ListedDownload = { id?: string | null; name?: string | null };
type QuietRequest = { id: string; activeDownloadName: string | null; downloadLink: string | null };

/**
 * The requests no download client lists, by the client's id for the download or by its name (the
 * download check writes both back on the request once it has matched it). A request with no link or no
 * name never matches on it, so a client's blank id or name matches nothing.
 */
export function unlistedDownloads<T extends QuietRequest>(requests: T[], listed: ListedDownload[]): T[] {
    const ids = new Set(listed.map(d => String(d.id ?? '').toLowerCase()));
    const names = new Set(listed.map(d => String(d.name ?? '')));
    return requests.filter(r =>
        !(r.downloadLink && ids.has(r.downloadLink.toLowerCase())) &&
        !(r.activeDownloadName && names.has(r.activeDownloadName)));
}
