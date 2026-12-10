// src/lib/held-downloads.ts
//
// v1.4.12-beta.035: a download that failed because its service throttled or blocked us is HELD, not
// Stalled into the retry count: the request is Stalled with the hoster it waits on (Request.heldFor) and
// a count of the passes that ended held (Request.holdCount). The download check (cron.ts) leaves it alone
// while that service is paused (service-pause.ts) and tries it again - with its hoster, without spending
// a retry - once the pause ends. No alert: nothing is wrong that time won't fix.
//
// Three kinds:
// - rate_limited: GetComics answered 429 past the engine's backoff (the engine paused GetComics);
// - cloudflare:   GetComics' Cloudflare check still stood after the solver ran. GetComics is paused for
//                 it here, and the third pass that ends blocked makes it a manual download (one alert):
//                 a person's browser gets through where the solver doesn't;
// - quota:        PixelDrain's or Mega's download limit (paused until it resets).
// A request held HELD_PASSES_LIMIT times for a throttle goes back to the ordinary Stalled lane, so it is
// never held for good.
import { prisma } from '@/lib/db';
import { Logger } from './logger';
import { DiscordNotifier } from './discord';
import { writeUnlessClosed } from '@/lib/request-guard';
import { aboutUntil, armServicePause, readServicePauses, serviceName, serviceOfHoster, serviceOfUrl, servicesOfCandidate, type PausedService, type PauseReason } from '@/lib/service-pause';

export type HeldKind = PauseReason;

/** The third Cloudflare-blocked pass makes the request a manual download. */
export const CF_MANUAL_AFTER = 3;
/** A request held this many passes for a throttle goes back to the ordinary Stalled lane. */
export const HELD_PASSES_LIMIT = 24;
/** The download check tries at most this many held requests per service each minute once its pause
 *  ends, oldest first - every held request at once is what brings the throttle back. */
export const PAUSE_RELEASE_PER_TICK = 2;

/** A failure that holds the request. Thrown by downloadDirectFile in the queue's candidate loop. */
export class HeldDownloadError extends Error {
    constructor(message: string, public readonly kind: HeldKind, public readonly service: PausedService) {
        super(message);
        this.name = 'HeldDownloadError';
    }
}

/** What kind of hold a failure is, from the error or its message; null for an ordinary failure. */
export function heldKindOf(error: unknown): HeldKind | null {
    if (error instanceof HeldDownloadError) return error.kind;
    const reason = error instanceof Error ? error.message : String(error ?? '');
    // The engine's wording: download.rs ERR_CF_BLOCKED, getcomics.rs send_with_429_backoff, the stream's 429.
    if (/GetComics rate limited/i.test(reason)) return 'rate_limited';
    if (/Cloudflare blocked/i.test(reason)) return 'cloudflare';
    return null;
}

/** The service a hold waits on: the hoster's own, else the link's, else GetComics (its kinds' only home). */
export function heldServiceOf(kind: HeldKind, hoster: string | null | undefined, url: string | null | undefined): PausedService {
    if (kind !== 'quota') return 'getcomics';
    return serviceOfHoster(hoster) ?? serviceOfUrl(url) ?? 'getcomics';
}

/** The services a held request waits on: its link's and its hoster's - GetComics when neither is one
 *  (a GetComics hold kept on the CDN link). */
export function servicesHeldOn(link: string | null | undefined, heldFor: string | null | undefined): PausedService[] {
    const services = servicesOfCandidate(link, heldFor);
    return services.length > 0 ? services : ['getcomics'];
}

export function heldNote(kind: HeldKind, service: PausedService, blockedUntil: number | null, pass: number, now: number = Date.now()): string {
    const when = blockedUntil && blockedUntil > now ? aboutUntil(blockedUntil, now) : 'shortly';
    if (kind === 'rate_limited') return `GetComics is rate limiting downloads. It is tried again automatically ${when}.`;
    if (kind === 'cloudflare') return `GetComics' Cloudflare check blocked the download (try ${pass} of ${CF_MANUAL_AFTER}). It is tried again automatically ${when}; Download Manually works now.`;
    return `${serviceName(service)}'s download limit is used up. It is tried again automatically ${when}.`;
}

export const CF_MANUAL_NOTE = `Cloudflare blocked every automatic try (${CF_MANUAL_AFTER} times). Download it by hand, or upload the file.`;

export interface SettleHeld {
    requestId: string;
    kind: HeldKind;
    /** The link to try again (or to hand over for a manual download). */
    link: string;
    /** The hoster to try it with. */
    hoster: string | null | undefined;
    /** The download's file name, for the manual hold and the alert. */
    title: string;
    /** Count this as a pass (false: the pass never ran - every candidate was skipped for a pause). A
     *  counted Cloudflare pass arms GetComics' Cloudflare pause. */
    countPass?: boolean;
}

export type SettledAs = 'held' | 'manual' | 'stalled' | 'closed';

/**
 * Writes the outcome of a pass that ended held: Stalled + heldFor + holdCount (no alert); the third
 * Cloudflare pass a manual download (one alert); past HELD_PASSES_LIMIT the ordinary Stalled lane.
 * A request closed meanwhile is never written ('closed').
 */
export async function settleHeldFailure(s: SettleHeld): Promise<SettledAs> {
    const service = heldServiceOf(s.kind, s.hoster, s.link);
    const counted = s.countPass !== false;
    const row = await prisma.request.findUnique({ where: { id: s.requestId }, select: { holdCount: true } }).catch(() => null);
    const pass = (row?.holdCount ?? 0) + (counted ? 1 : 0);
    const pause = s.kind === 'cloudflare' && counted ? await armServicePause('getcomics', 'cloudflare') : null;
    const blockedUntil = pause?.blockedUntil ?? (await readServicePauses())[service]?.blockedUntil ?? null;

    if (s.kind === 'cloudflare' && counted && pass >= CF_MANUAL_AFTER) {
        const written = await writeUnlessClosed(s.requestId, {
            status: 'MANUAL_DDL', downloadLink: s.link, activeDownloadName: s.title, holdCount: pass, statusNote: CF_MANUAL_NOTE,
        });
        if (!written) return 'closed';
        Logger.log(`[Download] Cloudflare blocked ${s.title} ${pass} times; holding it for a manual download.`, 'warn');
        await sendDownloadFailedAlert(s.requestId, s.title);
        return 'manual';
    }
    if (s.kind !== 'cloudflare' && counted && pass > HELD_PASSES_LIMIT) {
        const written = await writeUnlessClosed(s.requestId, {
            status: 'STALLED', progress: 0, downloadLink: s.link, holdCount: pass,
            statusNote: `${serviceName(service)} kept refusing the download (${HELD_PASSES_LIMIT} tries); it goes back to the ordinary retries.`,
        });
        if (!written) return 'closed';
        await sendDownloadFailedAlert(s.requestId, s.title);
        return 'stalled';
    }
    const written = await writeUnlessClosed(s.requestId, {
        status: 'STALLED', progress: 0, downloadLink: s.link, heldFor: s.hoster || defaultHosterFor(service), holdCount: pass,
        statusNote: heldNote(s.kind, service, blockedUntil, pass),
    });
    if (!written) return 'closed';
    Logger.log(`[Download] ${s.title}: ${serviceName(service)} ${s.kind === 'quota' ? 'download limit' : s.kind === 'cloudflare' ? 'Cloudflare block' : 'rate limit'}; held to be tried again when the pause ends.`, 'warn');
    return 'held';
}

function defaultHosterFor(service: PausedService): string {
    return service === 'getcomics' ? 'getcomics_main' : service;
}

/** The one "download failed" alert a failed download sends. */
export async function sendDownloadFailedAlert(requestId: string, title: string): Promise<void> {
    try {
        const failedReq = await prisma.request.findUnique({ where: { id: requestId }, include: { user: true } });
        const failedSeries = failedReq?.volumeId && failedReq.volumeId !== '0'
            ? await prisma.series.findFirst({ where: { metadataId: failedReq.volumeId, metadataSource: 'COMICVINE' } })
            : null;
        await DiscordNotifier.sendAlert('download_failed', {
            title: title || 'Unknown Download',
            imageUrl: failedReq?.imageUrl,
            user: failedReq?.user?.username,
            description: failedSeries?.description,
            publisher: failedSeries?.publisher,
            year: failedSeries?.year?.toString(),
        });
    } catch (e) {
        Logger.log(`[Download] The download-failed alert couldn't be sent: ${e instanceof Error ? e.message : String(e)}`, 'warn');
    }
}
