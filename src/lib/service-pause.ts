// src/lib/service-pause.ts
//
// v1.4.12-beta.035: a download service that throttles or blocks us is PAUSED for a while instead of being
// retried straight back into the throttle. One SystemSetting row per service (download_pause_<service>),
// so the engine arming GetComics never races Node arming PixelDrain. The engine has a twin
// (omnibus-engine/src/service_pause.rs) that writes the same JSON shape.
//
// - arm: read-modify-write that keeps the LATER blockedUntil and counts strikes (each strike doubles the
//   window, up to the service's cap). A lost update in a race is harmless: the next refusal re-arms it.
// - clear: a success clears the pause - but only one that started after the last arm, so a long download
//   that began before the throttle can't end a fresh pause. A compare-and-swap on the stored value: a
//   concurrent arm wins.
// - read: a corrupt row is "not paused"; a blockedUntil past the cap (clock skew between containers, a bad
//   write) is read as the cap.
//
// Never a reason to blocklist a link (#287): a pause only delays.
import { prisma } from '@/lib/db';

export type PausedService = 'getcomics' | 'pixeldrain' | 'mega';
export type PauseReason = 'rate_limited' | 'cloudflare' | 'quota';

export interface ServicePause {
    blockedUntil: number;
    reason: PauseReason;
    /** When this run of strikes began. */
    since: number;
    strikes: number;
    /** When it was last armed: a success that started before this doesn't clear it. */
    updatedAt: number;
}

export const PAUSED_SERVICES: readonly PausedService[] = ['getcomics', 'pixeldrain', 'mega'];
export const pauseKey = (service: PausedService) => `download_pause_${service}`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The longest pause a service/reason can hold, on write and on read. */
export function pauseCapMs(service: PausedService, reason: PauseReason): number {
    if (service === 'getcomics') return reason === 'cloudflare' ? 2 * HOUR : HOUR;
    if (service === 'pixeldrain') return 24 * HOUR;
    return 6 * HOUR; // mega
}

/** Milliseconds until the next local midnight (PixelDrain's daily limit resets then - Kapowarr's reading). */
export function untilNextMidnightMs(now: number): number {
    const next = new Date(now);
    next.setHours(24, 0, 0, 0);
    return next.getTime() - now;
}

/**
 * How long a pause lasts for its `strikes`-th refusal in a row:
 * - GetComics rate limited: its Retry-After when it sent one, else 5 min doubling (cap 60 min);
 * - GetComics Cloudflare: 15 min doubling (cap 2 h);
 * - PixelDrain's download limit: until the next local midnight (cap 24 h);
 * - Mega's bandwidth limit: the seconds Mega says are left, else 1 h (cap 6 h).
 */
export function pauseWindowMs(service: PausedService, reason: PauseReason, strikes: number, hintMs?: number | null, now: number = Date.now()): number {
    const doubling = (base: number) => base * 2 ** Math.max(0, Math.min(strikes, 16) - 1);
    let window: number;
    if (service === 'getcomics') {
        window = reason === 'cloudflare' ? doubling(15 * MINUTE) : (hintMs && hintMs > 0 ? hintMs : doubling(5 * MINUTE));
    } else if (service === 'pixeldrain') {
        window = untilNextMidnightMs(now);
    } else {
        window = hintMs && hintMs > 0 ? hintMs : HOUR;
    }
    return Math.max(MINUTE, Math.min(window, pauseCapMs(service, reason)));
}

const REASONS: readonly PauseReason[] = ['rate_limited', 'cloudflare', 'quota'];

/** A stored pause, or null when absent or corrupt. A blockedUntil past the cap reads as the cap. */
export function parsePause(service: PausedService, raw: string | null | undefined, now: number = Date.now()): ServicePause | null {
    if (!raw) return null;
    try {
        const p = JSON.parse(raw);
        if (!p || typeof p !== 'object') return null;
        const blockedUntil = Number(p.blockedUntil);
        if (!Number.isFinite(blockedUntil) || !REASONS.includes(p.reason)) return null;
        const reason = p.reason as PauseReason;
        return {
            blockedUntil: Math.min(blockedUntil, now + pauseCapMs(service, reason)),
            reason,
            since: Number(p.since) || 0,
            strikes: Math.max(1, Number(p.strikes) || 1),
            updatedAt: Number(p.updatedAt) || 0,
        };
    } catch {
        return null;
    }
}

export const isPaused = (p: ServicePause | null | undefined, now: number = Date.now()): p is ServicePause => !!p && p.blockedUntil > now;

/** Every service's pause that is still running. A failed read is "nothing paused": a pause only delays. */
export async function readServicePauses(now: number = Date.now()): Promise<Partial<Record<PausedService, ServicePause>>> {
    const out: Partial<Record<PausedService, ServicePause>> = {};
    try {
        const rows = await prisma.systemSetting.findMany({ where: { key: { in: PAUSED_SERVICES.map(pauseKey) } } });
        for (const service of PAUSED_SERVICES) {
            const p = parsePause(service, rows.find(r => r.key === pauseKey(service))?.value, now);
            if (isPaused(p, now)) out[service] = p;
        }
    } catch {
        // fall through: nothing paused
    }
    return out;
}

/** Pauses `service` (or extends its pause): keeps the later end, counts the strike. Best effort. */
export async function armServicePause(service: PausedService, reason: PauseReason, hintMs?: number | null, now: number = Date.now()): Promise<ServicePause | null> {
    try {
        const key = pauseKey(service);
        const row = await prisma.systemSetting.findUnique({ where: { key } });
        const prev = parsePause(service, row?.value, now);
        const strikes = (prev?.strikes ?? 0) + 1;
        const end = now + pauseWindowMs(service, reason, strikes, hintMs, now);
        const next: ServicePause = {
            blockedUntil: Math.max(isPaused(prev, now) ? prev.blockedUntil : 0, end),
            reason,
            since: prev?.since || now,
            strikes,
            updatedAt: now,
        };
        const value = JSON.stringify(next);
        await prisma.systemSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
        return next;
    } catch {
        return null;
    }
}

/**
 * Ends `service`'s pause after a success that started at `startedAt` - unless the pause was armed after
 * that (the success can't speak for a newer refusal). A compare-and-swap: an arm landing meanwhile stays.
 */
export async function clearServicePauseIfArmedBefore(service: PausedService, startedAt: number): Promise<boolean> {
    try {
        const key = pauseKey(service);
        const row = await prisma.systemSetting.findUnique({ where: { key } });
        if (!row?.value) return false;
        const p = parsePause(service, row.value);
        if (p && p.updatedAt > startedAt) return false;
        const { count } = await prisma.systemSetting.deleteMany({ where: { key, value: row.value } });
        return count > 0;
    } catch {
        return false;
    }
}

/** The paused service a download URL talks to: GetComics' own site, PixelDrain or Mega. Never the CDN. */
export function serviceOfUrl(url: string | null | undefined): PausedService | null {
    let host: string;
    try {
        host = new URL(url ?? '').hostname.toLowerCase();
    } catch {
        return null;
    }
    const is = (domain: string) => host === domain || host.endsWith(`.${domain}`);
    if (is('getcomics.org')) return 'getcomics';
    if (is('pixeldrain.com') || is('pixeldrain.net')) return 'pixeldrain';
    if (is('mega.nz') || is('mega.co.nz') || is('mega.io')) return 'mega';
    return null;
}

/** The paused service a hoster key belongs to. getcomics_direct is the CDN: never throttled, never paused. */
export function serviceOfHoster(hoster: string | null | undefined): PausedService | null {
    const h = (hoster ?? '').toLowerCase();
    if (h === 'getcomics_main' || h === 'getcomics') return 'getcomics';
    if (h === 'pixeldrain') return 'pixeldrain';
    if (h === 'mega') return 'mega';
    return null;
}

/** Every service a candidate needs: its hoster's, and GetComics' when its link is a /dls/ redirect (A7). */
export function servicesOfCandidate(url: string | null | undefined, hoster: string | null | undefined): PausedService[] {
    return [...new Set([serviceOfUrl(url), serviceOfHoster(hoster)].filter((s): s is PausedService => !!s))];
}

const NAMES: Record<PausedService, string> = { getcomics: 'GetComics', pixeldrain: 'PixelDrain', mega: 'Mega' };
export const serviceName = (s: PausedService) => NAMES[s];

/** "in about 25 minutes" / "in about 3 hours" until `until`. */
export function aboutUntil(until: number, now: number = Date.now()): string {
    const mins = Math.max(1, Math.round((until - now) / MINUTE));
    if (mins < 90) return `in about ${mins} minute${mins === 1 ? '' : 's'}`;
    const hours = Math.round(mins / 60);
    return `in about ${hours} hours`;
}
