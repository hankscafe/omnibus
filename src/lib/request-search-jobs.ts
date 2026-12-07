// src/lib/request-search-jobs.ts
//
// The search worker never checks a request's status, so a closed request's queued search would still
// run - and download the issue. Whatever closes a request by hand takes its queued search off the
// queue: Request Management's Mark completed (beta.010) and the Smart Matcher's request picker (15C).
// One already running can't be removed (it is locked).
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';

/** Never awaited by its callers: with Redis down BullMQ retries its commands for minutes, and the
 *  requests are closed already (the #198 settings-save lesson). The queue is imported here, at call
 *  time, because the queue's own module imports the request code that calls this. */
export async function dropQueuedSearches(closed: { id: string; activeDownloadName: string | null }[]): Promise<void> {
  try {
    const { omnibusQueue } = await import('@/lib/queue');
    await Promise.all(closed.map(r =>
      omnibusQueue.getJob(`SEARCH_${r.id}`)
        .then(job => job?.remove())
        .catch(e => Logger.log(`[Requests] Couldn't take the queued search of "${r.activeDownloadName || r.id}" off the queue: ${getErrorMessage(e)}`, 'warn'))
    ));
  } catch (e) {
    Logger.log(`[Requests] Couldn't reach the queue to drop closed requests' searches: ${getErrorMessage(e)}`, 'warn');
  }
}
