// src/lib/search-later.ts
//
// A search put off until GetComics stops rate limiting us (v1.4.12-beta.057 in the search worker, beta.070 for
// Retry): the request waits as Pending with a note saying when, and a delayed job searches it. The job survives a
// restart in Redis; Retry and Cancel find it by its requestId.
import type { Prisma } from '@prisma/client';
import { writeUnlessClosed } from '@/lib/request-guard';
import { aboutUntil } from '@/lib/service-pause';

/** What a SEARCH_AND_DOWNLOAD job carries (automation.ts). */
export type SearchJobData = Record<string, unknown> & { requestId?: string };

type SearchQueue = { add: (name: string, data: SearchJobData, opts: { jobId: string; delay: number; priority: number }) => Promise<unknown> };

/** When a search GetComics' rate limit held back runs again: once the pause ends, plus up to a minute. */
export function afterRateLimit(retryAt: number): { delay: number; again: string } {
    const delay = Math.max(60_000, retryAt - Date.now()) + Math.floor(Math.random() * 60_000);
    return { delay, again: aboutUntil(Date.now() + delay) };
}

/** Queues the search `delay` ms from now, unless the request was closed meanwhile; says whether it did. A request
 *  that already waits for it keeps its own note (no `statusNote`). */
export async function searchLater(queue: SearchQueue, requestId: string, data: SearchJobData, opts: { delay: number; priority: number; statusNote?: string }): Promise<boolean> {
    const write: Prisma.RequestUpdateManyMutationInput = opts.statusNote ? { status: 'PENDING', statusNote: opts.statusNote } : { progress: 0 };
    if (!(await writeUnlessClosed(requestId, write))) return false;
    // Its own id: BullMQ ignores an add whose id it still holds, a finished or a running search's.
    await queue.add('SEARCH_AND_DOWNLOAD', data, { jobId: `SEARCH_${requestId}_after_${Date.now()}`, delay: opts.delay, priority: opts.priority });
    return true;
}
