import { Queue, Worker, Job } from 'bullmq';
import IORedis from 'ioredis';
import { prisma } from './db';
import { Logger } from './logger';
import { SystemNotifier } from './notifications'; 
import { Mailer } from './mailer';
import { requestIsManga } from './request-manga';
import { apiClient as axios } from '@/lib/api-client';
import { isReleasedYet } from '@/lib/utils';
import { searchAndDownload, waitForSearchSlot } from '@/lib/automation';
import { JOB_PRIORITY } from '@/lib/job-priority';
import { WAITING_STATUSES } from '@/lib/request-status';
import { NOT_FOUND_FALLBACK_NOTE, plainNote } from '@/lib/status-note';
import { closeFulfilledParkedRequests } from '@/lib/request-fulfilment';
import { writeUnlessClosed } from '@/lib/request-guard';
import { aboutUntil, isPaused, readServicePauses, serviceName, servicesOfCandidate, type PauseReason } from '@/lib/service-pause';
import { heldKindOf, sendDownloadFailedAlert, settleHeldFailure, type HeldKind } from '@/lib/held-downloads';
import packageJson from '../../package.json';
import { getErrorMessage } from '@/lib/utils/error';
import { ENGINE_URL, engineHeaders, engineFetchLong } from '@/lib/engine';
import { isSameIssue } from '@/lib/utils/issue-parser';
import { requestedIssueRow } from '@/lib/utils/attachment-name';
import { requestedIssueRows, waitingIssueNumber, releasedWithinDays, FRESH_RELEASE_DAYS, FRESH_RETRY_HOURS } from '@/lib/requested-release';
import { issueNumberOf, settleDuplicateOnLink } from '@/lib/request-dedupe';
import { rowInRequestLane, RUN_LANE } from '@/lib/request-lane';
import { processPageSweepChunk } from '@/lib/pages/page-sweep';
import { SCHEDULE_SEED_KEY, newScheduleSeed, scheduleOffsetMs } from '@/lib/schedule-jitter';
import { SCHEDULE_KEYS, scheduleValue } from '@/lib/schedule-defaults';
import { comicInfoWritesEnabled } from '@/lib/comicinfo-writes';

// beta.057: how many times in a row a search waits out GetComics' rate limit (at most an hour each) before
// the request is parked NOT_FOUND as before.
export const MAX_SEARCH_DEFERRALS = 6;

function isNewerVersion(latest: string, current: string): boolean {
    const cleanLatest = latest.replace(/^v/, '');
    const cleanCurrent = current.replace(/^v/, '');
    if (cleanLatest === cleanCurrent) return false;
    
    const parse = (v: string) => {
        const [main, pre] = v.split('-');
        return { nums: main.split('.').map(n => parseInt(n, 10) || 0), preParts: pre ? pre.split('.') : [] };
    };
    
    const l = parse(cleanLatest);
    const c = parse(cleanCurrent);
    
    for (let i = 0; i < 3; i++) {
        const lNum = l.nums[i] || 0;
        const cNum = c.nums[i] || 0;
        if (lNum > cNum) return true;
        if (lNum < cNum) return false;
    }
    
    if (l.preParts.length === 0 && c.preParts.length > 0) return true; 
    if (l.preParts.length > 0 && c.preParts.length === 0) return false; 
    
    for (let i = 0; i < Math.max(l.preParts.length, c.preParts.length); i++) {
        const lPart = l.preParts[i];
        const cPart = c.preParts[i];
        if (lPart === undefined) return false; 
        if (cPart === undefined) return true;
        
        const lIsNum = !isNaN(Number(lPart));
        const cIsNum = !isNaN(Number(cPart));
        
        if (lIsNum && cIsNum) {
            if (Number(lPart) > Number(cPart)) return true;
            if (Number(lPart) < Number(cPart)) return false;
        } else if (!lIsNum && !cIsNum) {
            if (lPart > cPart) return true;
            if (lPart < cPart) return false;
        } else { 
            return !lIsNum; 
        }
    }
    return false;
}

// NOTE: the deep storage scan (per-series folder-size walk + storage_deep_dive_cache) is owned by
// the Rust engine (/api/diagnostics/storage → diagnostics::run_storage_scan), which writes Series.size,
// the storage_deep_dive_cache JSON the dashboard reads, and both the storage_deep_dive_last_run /
// last_storage_scan timestamps. The old Node getFolderSize/runStorageScan walk was deleted; callers
// (LIBRARY_SCAN below, the STORAGE_SCAN job) forward to the engine instead.

const globalForMQ = globalThis as unknown as {
    omnibusQueue: Queue; 
    omnibusWorker: Worker; 
    redisConnection: IORedis;
};

const connection = globalForMQ.redisConnection || new IORedis(process.env.OMNIBUS_REDIS_URL || 'redis://localhost:6379', {
    maxRetriesPerRequest: null
});

if (process.env.NODE_ENV !== 'production') globalForMQ.redisConnection = connection;

export const omnibusQueue = globalForMQ.omnibusQueue || new Queue('omnibus-background-jobs', { 
    connection,
    defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100, 
        removeOnFail: 500
    }
});

if (process.env.NODE_ENV !== 'production') globalForMQ.omnibusQueue = omnibusQueue;

// Scheduled jobs that call an outside service (Metron, ComicVine, GitHub). A failed run is not retried
// by the queue - the next scheduled run is its retry - so a provider having a bad minute doesn't get
// the same run twice more within seconds (#216). A manual "Run Now" keeps the queue's default retries.
const NO_RETRY_SCHEDULED_JOBS = new Set([
    'METADATA_SYNC', 'SERIES_MONITOR', 'DISCOVER_SYNC', 'FOR_YOU_SYNC', 'UNMATCHED_SWEEP', 'UPDATE_CHECK'
]);

export async function syncSchedules() {
    const settings = await prisma.systemSetting.findMany({
        where: { key: { in: [...SCHEDULE_KEYS, 'cbr_conversion_enabled'] } }
    });

    // A schedule nobody saved runs on the default Admin → Jobs shows for it (schedule-defaults.ts) -
    // a fresh install saves none, and used to run none of these jobs until someone pressed Save there.
    const saved: Record<string, string> = Object.fromEntries(settings.map(s => [s.key, s.value]));
    const config: Record<string, string> = { ...saved };
    for (const key of SCHEDULE_KEYS) config[key] = scheduleValue(saved, key);

    // #216: a legacy `repeat: { every }` lands on multiples of the interval since the Unix epoch, so every
    // install fired its daily jobs at 00:00 UTC together - a nightly burst against Metron. Schedules now
    // go through job schedulers with a stable per-install offset (see schedule-jitter.ts). The seed is
    // created once and never overwritten, so a restart or a settings save keeps every job in its slot.
    const seedRow = await prisma.systemSetting.upsert({
        where: { key: SCHEDULE_SEED_KEY },
        update: {},
        create: { key: SCHEDULE_SEED_KEY, value: newScheduleSeed() }
    });
    const seed = seedRow.value;

    // Clear the legacy repeatables older versions left in Redis. Job schedulers share the same Redis
    // set, so skip our own (`repeat_<job>`); legacy keys are md5 hashes or `NAME:id:...` strings.
    const repeatableJobs = await omnibusQueue.getRepeatableJobs();
    for (const job of repeatableJobs) {
        if (job.key.startsWith('repeat_')) continue;
        await omnibusQueue.removeRepeatableByKey(job.key);
    }

    const scheduled = new Set<string>();
    const addJob = async (jobType: string, hoursStr: string | undefined, cronPattern?: string) => {
        const schedulerId = `repeat_${jobType.toLowerCase()}`;
        const template = NO_RETRY_SCHEDULED_JOBS.has(jobType)
            ? { name: jobType, data: { type: jobType }, opts: { attempts: 1 } }
            : { name: jobType, data: { type: jobType } };

        // --- ADDED: If a cron string is passed, use that instead of intervals ---
        if (cronPattern) {
            await omnibusQueue.upsertJobScheduler(schedulerId, { pattern: cronPattern }, template);
            scheduled.add(schedulerId);
            return;
        }

        const hours = parseFloat(hoursStr || '0');
        if (hours > 0) {
            const every = Math.round(hours * 60 * 60 * 1000);
            await omnibusQueue.upsertJobScheduler(schedulerId, { every, offset: scheduleOffsetMs(seed, jobType, every) }, template);
            scheduled.add(schedulerId);
        }
    };

    await addJob('LIBRARY_SCAN', config.library_sync_schedule);
    await addJob('METADATA_SYNC', config.metadata_sync_schedule);
    await addJob('SERIES_MONITOR', config.monitor_sync_schedule);
    await addJob('DIAGNOSTICS', config.diagnostics_sync_schedule);
    
    // --- ADDED: Backup Cron Logic ---
    let backupCron;
    if (config.backup_sync_schedule === "168" && config.backup_sync_day) {
        // Runs at 3:00 AM Server Time on the specified day of the week
        backupCron = `0 3 * * ${config.backup_sync_day}`;
    }
    await addJob('DATABASE_BACKUP', config.backup_sync_schedule, backupCron);
    // --------------------------------
    
    await addJob('DISCOVER_SYNC', config.popular_sync_schedule);
    // Library-aware recommendations (Beta B) rebuild on the Discover cadence — same setting, no
    // new schedule plumbing; the engine owns the build like the Discover feed.
    await addJob('FOR_YOU_SYNC', config.popular_sync_schedule);

    // --- ADDED: Digest Cron Logic ---
    let digestCron;
    // Only use CRON if they selected "Weekly" (168 hours)
    if (config.weekly_digest_schedule === "168" && config.weekly_digest_day) {
        // Runs at 08:00 AM Server Time on the specified day of the week
        digestCron = `0 8 * * ${config.weekly_digest_day}`;
    }
    
    await addJob('WEEKLY_DIGEST', config.weekly_digest_schedule, digestCron);
    // --------------------------------
    
    // cbr_conversion_enabled=false: no scheduled conversion sweep (native RAR reading serves CBRs);
    // the manual "Run Now" trigger keeps working regardless. (The setting is loaded above now - it
    // wasn't, so turning Auto-Convert off never stopped the scheduled sweep.)
    await addJob('CBR_CONVERSION', config.cbr_conversion_enabled === 'false' ? '0' : config.cbr_conversion_schedule);
    await addJob('EMBED_METADATA', config.embed_metadata_schedule);
    await addJob('EXPORT_SERIES_JSON', config.series_json_schedule);
    await addJob('CACHE_CLEANUP', config.cache_cleanup_schedule);

    // --- REPLACED: Converted hardcoded 15m intervals to dynamic user variables ---
    await addJob('WATCHED_FOLDER_SYNC', config.watched_sync_schedule);
    // Unmatched-series retry sweep (discussion #177): budget-aware; default hourly.
    await addJob('UNMATCHED_SWEEP', config.unmatched_sweep_schedule);
    await addJob('SYSTEM_HEALTH_CHECK', config.health_check_schedule);

    // Leave the GitHub update checker at 24 hours
    await addJob('UPDATE_CHECK', '24');

    // A job the admin turned off (0 hours) must stop: drop any scheduler of ours not scheduled above.
    for (const scheduler of await omnibusQueue.getJobSchedulers()) {
        if (scheduler.key.startsWith('repeat_') && !scheduled.has(scheduler.key)) {
            await omnibusQueue.removeJobScheduler(scheduler.key);
        }
    }

    Logger.log("[BullMQ] Native schedules synchronized with database settings.", "info");
}

export function initWorker() {
    if (globalForMQ.omnibusWorker) {
        return;
    }

    Logger.log("[BullMQ] Initializing background worker thread...", "info");

    const worker = new Worker('omnibus-background-jobs', async (job: Job) => {
        const { type } = job.data;
        const startTime = Date.now();
        const nowStr = Date.now().toString();
        Logger.log(`[BullMQ] Processing Job ${job.id}: ${type}`, "info");

        try {
            switch (type) {
                case 'SEARCH_AND_DOWNLOAD': {
                    const { requestId, name, year, isManga, publisher, skipIndexers } = job.data;

                    // Issue-year optimization + pack isolation + blocklist (parity with upstream
                    // automation.ts at beta.035): override the series year with the matched issue's
                    // release year, allow bulk packs only when the series owns ZERO downloaded files,
                    // and forward the Request's failed-download blocklist so the engine skips
                    // known-bad releases.
                    const freshReq = await prisma.request.findUnique({ where: { id: requestId } });
                    // beta.011: every search is queued for a PENDING request (the request route, an
                    // approval, the Series Monitor, requeue.ts). One cancelled, marked completed or
                    // deleted while its search waited in the queue is not searched for.
                    if (freshReq?.status !== 'PENDING') {
                        Logger.log(`[BullMQ] Skipping the search for ${name}: ${freshReq ? `the request is ${freshReq.status} now` : 'the request is gone'}.`, 'info');
                        break;
                    }
                    Logger.log(`[BullMQ] Forwarding automated search for ${name} (Year: ${year}, Manga: ${isManga}) to Rust Engine...`, 'info');
                    let dynamicYear: string | null = year ? String(year) : null;
                    // #202: the engine anchors PACK candidates on series_year (beta.069) — that must
                    // be the Series row's START year, not the job's per-issue year, or a sibling pack
                    // ("Batman '66 (Collection) (2013-2018)") passes ±1 against mid-run issue years.
                    let seriesStartYear: string | null = null;
                    let allowPacksForThisRequest = false;
                    let failedItems: string[] = [];
                    // Release date of the specifically-requested issue (when resolvable), used in the
                    // no-result branch below to park a not-yet-released issue as UNRELEASED instead of
                    // STALLED so the Series Monitor retries it once it drops (parity with main beta.059).
                    let requestedIssueReleaseDate: string | null = null;
                    if (freshReq) {
                        try { failedItems = JSON.parse((freshReq as any).failedLinks || "[]"); } catch { failedItems = []; }
                        if (freshReq.volumeId && freshReq.volumeId !== "0") {
                            const reqSource = (freshReq as any).metadataSource || 'COMICVINE';
                            const localSeries = await prisma.series.findFirst({ where: { metadataId: freshReq.volumeId, metadataSource: reqSource } });
                            if (localSeries) {
                                if (localSeries.year && localSeries.year > 0) {
                                    seriesStartYear = String(localSeries.year);
                                }
                                // If they own 0 files for this series, ALWAYS allow packs.
                                const downloadedIssuesCount = await prisma.issue.count({
                                    where: { seriesId: localSeries.id, filePath: { not: null } }
                                });
                                if (downloadedIssuesCount === 0) {
                                    allowPacksForThisRequest = true;
                                }

                                const cleanReqName = (freshReq.activeDownloadName || name).replace(/\.\w+$/, '');
                                // The stored number (#240) first: a trade's request names none (15D).
                                const requestedNumber = issueNumberOf({ issueNumber: freshReq.issueNumber, activeDownloadName: cleanReqName });
                                if (requestedNumber) {
                                    const allSeriesIssues = await prisma.issue.findMany({
                                        where: { seriesId: localSeries.id },
                                        include: { attachedVolume: { select: { name: true, kind: true } } }
                                    });
                                    // #255: a Special's request carries the parent's volume — its "#1" is the
                                    // Special's row, not the run's #1 (whose year would make the search drop it).
                                    // 15D: and a request that says its lane - an annual volume's, a trade's - its
                                    // lane's row.
                                    const issueSkeleton = requestedIssueRow(allSeriesIssues, requestedNumber, cleanReqName, localSeries.name || '', freshReq);
                                    if (issueSkeleton && issueSkeleton.releaseDate) {
                                        requestedIssueReleaseDate = issueSkeleton.releaseDate;
                                        const parsedIssueYear = issueSkeleton.releaseDate.split('-')[0];
                                        if (parsedIssueYear && /^\d{4}$/.test(parsedIssueYear) && parsedIssueYear !== dynamicYear) {
                                            Logger.log(`[BullMQ] Overriding series year (${dynamicYear}) with issue release year (${parsedIssueYear}) for ${name}`, 'info');
                                            dynamicYear = parsedIssueYear;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Pack guard for brand-new issues: packs bypass the single-issue number check and
                    // the off-series reverse guard (#181), and year-anchor on the SERIES year — so a
                    // "Complete Collection (2019)" can win the search for an issue that shipped this
                    // week (or hasn't shipped yet), download, and then fail import into a dead request.
                    // No pack reliably contains an issue this fresh, so suppress packs whenever the
                    // requested issue is unreleased or less than 30 days old.
                    if (allowPacksForThisRequest && requestedIssueReleaseDate) {
                        const releasedMs = new Date(requestedIssueReleaseDate).getTime();
                        if (!isNaN(releasedMs) && Date.now() - releasedMs < 30 * 24 * 60 * 60 * 1000) {
                            Logger.log(`[BullMQ] ${name} released ${requestedIssueReleaseDate} (or not yet) — too new for a pack to contain it. Disabling packs for this search.`, 'info');
                            allowPacksForThisRequest = false;
                        }
                    }

                    try {
                        // Searches start at least 5 s apart (automation.ts): the gap is kept here, as the
                        // search starts, so the queue can order the searches by priority alone.
                        await waitForSearchSlot();
                        const rustResponse = await fetch(ENGINE_URL + '/api/automation/search', {
                            method: 'POST',
                            headers: engineHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({
                                request_id: requestId,
                                name,
                                year: dynamicYear,
                                // #202: real series start year when known; the job's year is the
                                // per-issue anchor and only serves as a fallback here.
                                series_year: seriesStartYear ?? (year ? String(year) : null),
                                allow_packs: allowPacksForThisRequest,
                                is_manga: isManga || false,
                                skip_indexers: skipIndexers || false,
                                failed_links: failedItems
                            })
                        });

                        if (!rustResponse.ok) {
                            throw new Error(`Rust engine returned status: ${rustResponse.status}`);
                        }

                        const resultData = await rustResponse.json();

                        // beta.011: the answer counts only while the request is still PENDING - a cancel or
                        // a Mark completed can land during the search. Checked before anything acts on it
                        // (the dedupe, the download client, the hoster loop); every write below is also
                        // guarded (request-guard.ts) for the moments between this read and the write.
                        const live = await prisma.request.findUnique({ where: { id: requestId }, select: { status: true } });
                        if (live?.status !== 'PENDING') {
                            Logger.log(`[BullMQ] The search for ${name} finished, but the request is ${live ? live.status : 'gone'} now. Its result is dropped.`, 'info');
                            break;
                        }

                        if (!resultData.success || !resultData.best_match) {
                            // MANUAL_DDL fallback: GetComics matched but only on a disabled/unsupported hoster
                            // and no indexer release was found either — hold the link for human pickup instead
                            // of stalling (parity with automation.ts MANUAL_DDL).
                            if (resultData.manual_ddl?.url) {
                                Logger.log(`[BullMQ] No auto-download client for ${name}. Holding GetComics link for manual download.`, 'warn');
                                await writeUnlessClosed(requestId, { status: 'MANUAL_DDL', downloadLink: resultData.manual_ddl.url, activeDownloadName: resultData.manual_ddl.name || name });
                                break;
                            }

                            // If the requested issue simply isn't out yet, park it as UNRELEASED (not
                            // STALLED) so the Series Monitor's existing UNRELEASED→PENDING refire picks
                            // it up once it drops — instead of stranding it as a failure that never
                            // retries (parity with main beta.059). Only for the plain no-match case:
                            // stall_for_review means editions WERE found (so the issue is released) and
                            // genuinely need admin disambiguation.
                            if (!resultData.stall_for_review && requestedIssueReleaseDate && !isReleasedYet(requestedIssueReleaseDate, null)) {
                                Logger.log(`[BullMQ] No match for ${name} yet — issue not released until ${requestedIssueReleaseDate}. Parking as UNRELEASED for the monitor to retry.`, 'info');
                                await writeUnlessClosed(requestId, { status: 'UNRELEASED' });
                                break;
                            }

                            const currentReq = await prisma.request.findUnique({ where: { id: requestId }, include: { user: true } });

                            if (resultData.stall_for_review) {
                                // Editions WERE found — this is a genuine failure needing admin disambiguation.
                                // Keep it STALLED (counts against System Health) and notify - unless it was
                                // closed in the meantime, when there is nothing to tell anyone.
                                const stalled = await writeUnlessClosed(requestId, {
                                    // The reason rides along for Request Management (beta.008).
                                    status: 'STALLED', statusNote: plainNote(resultData.stall_reason) ?? 'Several different editions were found. Pick the right one with Interactive Search.'
                                });
                                if (!stalled) break;
                                Logger.log(`[BullMQ] Search for ${name} needs admin review (${resultData.stall_reason ? 'multi-pack ambiguity' : 'multiple distinct editions'}). Stalling.`, 'warn');
                                await SystemNotifier.sendAlert('download_failed', {
                                    title: name, imageUrl: currentReq?.imageUrl, user: currentReq?.user?.username,
                                    // The engine explains WHY it stalled when the generic message would mislead
                                    // (e.g. a multi-pack page needs different guidance than a variants clash).
                                    description: resultData.stall_reason
                                        || `Multiple distinct versions (variants/special editions) were found for **${name}**. Please use Interactive Search in the Active Downloads queue to select the correct edition.`,
                                    publisher, year
                                }).catch(() => {});
                            } else if (resultData.retry_at && resultData.retry_at > Date.now() && (Number(job.data.searchDeferrals) || 0) < MAX_SEARCH_DEFERRALS) {
                                // beta.057: no source had it while GetComics was rate limiting us, so GetComics
                                // wasn't searched - not "nothing found". The request waits and is searched again
                                // once the pause ends (plus up to a minute), a delayed job that survives a restart
                                // in Redis; Retry and Cancel find it by its requestId. After MAX_SEARCH_DEFERRALS
                                // such waits in a row it is parked NOT_FOUND as before.
                                const deferrals = (Number(job.data.searchDeferrals) || 0) + 1;
                                const delay = Math.max(60_000, resultData.retry_at - Date.now()) + Math.floor(Math.random() * 60_000);
                                const again = aboutUntil(Date.now() + delay);
                                const waiting = await writeUnlessClosed(requestId, {
                                    status: 'PENDING',
                                    statusNote: `GetComics is rate limiting searches and no other source had it, so it is searched again ${again}.`,
                                });
                                if (waiting) {
                                    await omnibusQueue.add('SEARCH_AND_DOWNLOAD', { ...job.data, searchDeferrals: deferrals }, {
                                        jobId: `SEARCH_${requestId}_after_${Date.now()}`, delay, priority: job.opts?.priority ?? JOB_PRIORITY.BACKGROUND,
                                    });
                                    Logger.log(`[BullMQ] GetComics is rate limiting searches; searching for ${name} again ${again} (wait ${deferrals} of ${MAX_SEARCH_DEFERRALS}).`, 'info');
                                }
                            } else {
                                // Searched everywhere and found nothing — normal for a brand-new or small-press
                                // title that isn't indexed anywhere yet. Park as NOT_FOUND (NOT STALLED) so the
                                // Series Monitor re-searches it on a slow cadence and it never drives System Health
                                // to Degraded (issue #175). No failure notification. (AWAITING_RELEASE used to mean
                                // this too; it is left for the monitor's dateless park — see request-status.ts.)
                                // The engine's per-source summary ("GetComics: nothing found · Prowlarr: 12
                                // results, none matched") is the request's note: WHY it wasn't found (beta.008).
                                await writeUnlessClosed(requestId, { status: 'NOT_FOUND', statusNote: resultData.search_note || NOT_FOUND_FALLBACK_NOTE });
                                Logger.log(`[BullMQ] No source found for ${name} yet. Parking as NOT_FOUND for the monitor to retry.`, 'info');
                            }
                            break;
                        }

                        const bestMatch = resultData.best_match;
                        Logger.log(`[BullMQ] Rust Engine selected best match: ${bestMatch.title} [Protocol: ${bestMatch.protocol.toUpperCase()}]`, 'info');

                        // Fetch global system settings for paths
                        const settings = await prisma.systemSetting.findMany();
                        const config = Object.fromEntries(settings.map(s => [s.key, s.value]));

                        // --- NEW: Dynamically import DownloadService to prevent compilation errors and circular loops ---
                        const { DownloadService } = await import('./download-clients');

                        // --- PROTOCOL SENSITIVE ROUTING ---
                        if (bestMatch.protocol === 'ddl') {
                            const safeTitle = bestMatch.title.replace(/[<>:"/\\|?*]/g, ' - ').replace(/\s+/g, ' ').trim();

                            // Ranked DDL candidates (one per hoster, best first) from the engine; fall back
                            // to the single best_match link if the engine didn't supply a list.
                            const candidates: { url: string, hoster: string }[] =
                                (Array.isArray(resultData.ddl_candidates) && resultData.ddl_candidates.length > 0)
                                    ? resultData.ddl_candidates
                                    : [{ url: bestMatch.downloadUrl, hoster: bestMatch.indexer }];

                            // Batch-pack dedup against the primary link: if another request is already
                            // downloading it, attach for batch extraction rather than downloading twice
                            // (parity with automation.ts duplicateDownload). #240: a link whose earlier
                            // request has already FINISHED is not a reason to park — nothing would ever
                            // close this row, and the pack's bytes are gone. The helper settles it
                            // instead (COMPLETED when the issue is in the library, NEEDS_REVIEW when it
                            // never arrived) and we download nothing.
                            const duplicateDownload = await settleDuplicateOnLink(candidates[0].url, requestId);
                            if (duplicateDownload.action === 'park') {
                                Logger.log(`[BullMQ] Batch pack already downloading (${candidates[0].url}). Queuing ${name} for batch extraction.`, 'info');
                                await writeUnlessClosed(requestId, { status: 'DOWNLOADING', activeDownloadName: safeTitle, downloadLink: candidates[0].url });
                                break;
                            }
                            if (duplicateDownload.action === 'join') {
                                Logger.log(`[BullMQ] Batch pack already handed to the watched folder (${candidates[0].url}). Joining its wait instead of downloading it again.`, 'info');
                                await writeUnlessClosed(requestId, { status: 'IMPORTING', progress: 100, activeDownloadName: safeTitle, downloadLink: candidates[0].url });
                                break;
                            }
                            if (duplicateDownload.action === 'settle') break;

                            // Detached download-time fallback: try each hoster in priority order until one
                            // streams. If they all fail but a Cloudflare-gated getcomics.org/dls/ link was
                            // among them, hold it as MANUAL_DDL so the user gets a one-click manual download.
                            // beta.011: each hoster first claims the request; once it has been closed (a
                            // cancel during a slow hoster, say) the loop stops and writes nothing more.
                            (async () => {
                                // beta.035: a hoster on a paused service (service-pause.ts: GetComics rate
                                // limited or blocked by Cloudflare, PixelDrain's or Mega's download limit) is
                                // skipped, not tried into the same refusal; a mirror behind GetComics' /dls/
                                // redirect needs GetComics too.
                                const pauses = await readServicePauses();
                                // #287: a hoster that failed on a GetComics rate limit (its /dls/ redirect, or
                                // GetComics' own link, answered 429 after the engine's backoff).
                                let rateLimited = false;
                                let cfBlocked = false;
                                let skippedForGetComics: PauseReason | null = null;
                                let quota: { cand: { url: string; hoster: string }; tried: boolean } | null = null;
                                for (const cand of candidates) {
                                    const paused = servicesOfCandidate(cand.url, cand.hoster).find(s => isPaused(pauses[s]));
                                    if (paused) {
                                        Logger.log(`[BullMQ] Not trying '${cand.hoster}' for ${name}: ${serviceName(paused)} is paused (tried again ${aboutUntil(pauses[paused]!.blockedUntil)}).`, 'info');
                                        if (paused === 'getcomics') skippedForGetComics ??= pauses.getcomics!.reason;
                                        else quota ??= { cand, tried: false };
                                        continue;
                                    }
                                    // A fresh search starts the held-pass count over (holdCount).
                                    if (!(await writeUnlessClosed(requestId, { status: 'DOWNLOADING', progress: 0, activeDownloadName: safeTitle, downloadLink: cand.url, holdCount: 0 }))) {
                                        Logger.log(`[BullMQ] ${name} was closed while its download was being tried. Stopping.`, 'info');
                                        return;
                                    }
                                    let ok = false;
                                    try {
                                        ok = await DownloadService.downloadDirectFile(cand.url, safeTitle, config.download_path, requestId, cand.hoster, { inLoop: true });
                                    } catch (e) {
                                        const reason = getErrorMessage(e);
                                        const kind = heldKindOf(e);
                                        if (kind === 'rate_limited') rateLimited = true;
                                        else if (kind === 'cloudflare') cfBlocked = true;
                                        else if (kind === 'quota') quota ??= { cand, tried: true };
                                        Logger.log(`[BullMQ] DDL candidate '${cand.hoster}' threw for ${name}: ${reason}`, 'warn');
                                    }
                                    if (ok) {
                                        await new Promise(r => setTimeout(r, 2000));
                                        const { Importer } = await import('./importer');
                                        await Importer.importRequest(requestId);
                                        return;
                                    }
                                    if (candidates.length > 1) Logger.log(`[BullMQ] Hoster '${cand.hoster}' failed for ${name}; trying next...`, 'info');
                                }
                                // Every candidate failed — surface a manually-resolvable link for pickup if
                                // present: a Cloudflare-gated GetComics /dls/ link.
                                const manualHold = candidates.find(c => /getcomics\.org\/dls\//i.test(c.url));
                                // #287 (Tobechukwu-Njoku): when many requests start together GetComics answers
                                // 429 for all of them; holding each for a manual click only sends the user into
                                // the same throttle, and the throttle is gone in minutes. beta.035: such a request
                                // is HELD (held-downloads.ts) - Stalled with the hoster it waits on, no retry
                                // spent, no alert - and the download check tries it again, with that hoster, when
                                // GetComics' pause ends. GetComics' own link is the one to keep.
                                const retryWith = candidates.find(c => ['getcomics_main', 'getcomics_direct', 'getcomics'].includes(c.hoster)) ?? candidates[0];
                                const hold = (kind: HeldKind, cand: { url: string; hoster: string }, countPass = true) =>
                                    settleHeldFailure({ requestId, kind, link: cand.url, hoster: cand.hoster, title: safeTitle, countPass });
                                if (rateLimited) {
                                    await hold('rate_limited', retryWith);
                                } else if (cfBlocked) {
                                    // GetComics' Cloudflare check stood after the solver ran: tried again when its
                                    // pause ends; the third blocked pass makes it a manual download (one alert).
                                    await hold('cloudflare', retryWith);
                                } else if (skippedForGetComics) {
                                    // GetComics was paused before this search got to it: nothing was tried there.
                                    await hold(skippedForGetComics, retryWith, false);
                                } else if (manualHold) {
                                    if (await writeUnlessClosed(requestId, { status: 'MANUAL_DDL', downloadLink: manualHold.url, activeDownloadName: safeTitle })) {
                                        Logger.log(`[BullMQ] All hosters failed for ${name}; holding link for manual download.`, 'warn');
                                    }
                                } else if (quota) {
                                    // Only a hoster on its download limit was left: it waits for the limit to reset.
                                    await hold('quota', quota.cand, quota.tried);
                                } else {
                                    // Without this write the request stayed DOWNLOADING forever — invisible to
                                    // the stalled-retry cron (its reconciler only matches live client torrents)
                                    // and blocking the monitor's dedup from ever re-requesting the issue. Park
                                    // it STALLED: the cron retries the last link on its tight cadence, and the
                                    // monitor's dead-request sweep re-searches it once retries exhaust. One
                                    // alert for the request, however many hosters failed (beta.035).
                                    if (await writeUnlessClosed(requestId, { status: 'STALLED', progress: 0 })) {
                                        Logger.log(`[BullMQ] All ${candidates.length} hoster candidate(s) failed for ${name}. Marking STALLED for retry.`, 'error');
                                        await sendDownloadFailedAlert(requestId, safeTitle);
                                    }
                                }
                            })().catch((e: any) => Logger.log(`[BullMQ] Built-in DDL fallback crashed: ${e.message}`, 'error'));

                        } else {
                            const clients = await prisma.downloadClient.findMany();
                            const clientConfig = clients.find(c => (c.protocol || 'torrent').toLowerCase() === bestMatch.protocol.toLowerCase());

                            if (!clientConfig) {
                                throw new Error(`No download client configured in settings for protocol: ${bestMatch.protocol}`);
                            }

                            const trackingHash = bestMatch.infoHash || bestMatch.guid || bestMatch.downloadUrl;

                            // Release dedup, parity with the DDL duplicateDownload check above (issue #174):
                            // six issue requests matching the same whole-run pack NZB must produce ONE client
                            // download, not one per request. Park this request against the sibling's link —
                            // the importer's shared-link completion sweep (updateMany on downloadLink) closes
                            // it out when the single download imports, and the cron dead-lead release frees it
                            // if the lead permanently fails. #240: that only holds while the lead is still
                            // downloading. A finished lead means nothing will ever close this row: the
                            // shared-link sweep has already run, and the cron's client loop would match
                            // the parked row to the same completed (still-seeding) torrent and route the
                            // same files a second time. Settling is the better behaviour, so the helper
                            // does that instead of parking.
                            const duplicateExternal = await settleDuplicateOnLink(trackingHash, requestId);
                            if (duplicateExternal.action === 'park') {
                                Logger.log(`[BullMQ] Release already sent to the download client by another request (${bestMatch.title}). Parking ${name} against it instead of re-downloading.`, 'info');
                                await writeUnlessClosed(requestId, { status: 'DOWNLOADING', activeDownloadName: bestMatch.title, downloadLink: trackingHash, indexer: bestMatch.indexer });
                                break;
                            }
                            if (duplicateExternal.action === 'join') {
                                Logger.log(`[BullMQ] Release already handed to the watched folder by another request (${bestMatch.title}). Joining its wait instead of re-downloading.`, 'info');
                                await writeUnlessClosed(requestId, { status: 'IMPORTING', progress: 100, activeDownloadName: bestMatch.title, downloadLink: trackingHash, indexer: bestMatch.indexer });
                                break;
                            }
                            if (duplicateExternal.action === 'settle') break;

                            Logger.log(`[BullMQ] Routing ${bestMatch.protocol.toUpperCase()} release to external client: ${clientConfig.name}`, 'info');

                            // File manga under its own category/label in the client (manga → second configured category).
                            await DownloadService.addDownload(clientConfig, bestMatch.downloadUrl, bestMatch.title, 0, 0, isManga || false);

                            if (!(await writeUnlessClosed(requestId, { status: 'DOWNLOADING', activeDownloadName: bestMatch.title, downloadLink: trackingHash, indexer: bestMatch.indexer }))) {
                                // Closed in the second the client took to accept it: the client keeps the
                                // download, and the importer refuses a closed request.
                                Logger.log(`[BullMQ] ${name} was closed while ${bestMatch.title} was being sent to ${clientConfig.name}; the download stays in the client.`, 'warn');
                            }
                        }

                    } catch (err) {
                        Logger.log(`[BullMQ] Failed to process Rust search response: ${getErrorMessage(err)}`, 'error');
                        // updateMany, guarded: a deleted request used to throw here too and fail the job.
                        await writeUnlessClosed(requestId, { status: 'STALLED' });
                    }
                    break;
                }

                case 'UNMATCHED_SWEEP': {
                    // Unmatched-series retry sweep (discussion #177): the engine re-checks embedded
                    // file metadata (series.json / ComicInfo — free) and, under an auto-accepting
                    // matcher_mode, name-searches within the ComicVine budget. Detached like the
                    // watched-folder sweep: the engine writes the UNMATCHED_SWEEP JobLog itself.
                    await prisma.systemSetting.upsert({
                        where: { key: 'last_unmatched_sweep' },
                        update: { value: nowStr },
                        create: { key: 'last_unmatched_sweep', value: nowStr }
                    });

                    Logger.log(`[BullMQ] Forwarding unmatched-series sweep to Rust Engine...`, 'info');
                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/matcher/sweep', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) throw new Error(`Rust returned status ${rustResponse.status}`);
                        Logger.log(`[BullMQ] Rust Engine accepted the unmatched-series sweep.`, 'info');
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload unmatched sweep to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                case 'CACHE_CLEANUP': {
                    await prisma.systemSetting.upsert({ 
                        where: { key: 'last_cache_cleanup' }, 
                        update: { value: nowStr }, 
                        create: { key: 'last_cache_cleanup', value: nowStr } 
                    });
                    
                    let dbDeletedCount = 0;
                    try {
                        const oldCacheSettings = await prisma.systemSetting.findMany({
                            where: { 
                                OR: [
                                    { key: { startsWith: 'cv_details_cache_' } },
                                    { key: { startsWith: 'meta_details_' } }
                                ]
                            }
                        });
                        
                        for (const cache of oldCacheSettings) {
                            try {
                                const parsed = JSON.parse(cache.value);
                                if (Date.now() - parsed.timestamp > 24 * 60 * 60 * 1000) {
                                    await prisma.systemSetting.delete({ where: { key: cache.key } });
                                    dbDeletedCount++;
                                }
                            } catch(e) {}
                        }
                    } catch (e) {}

                    const { cleanupMetadataExtractorCache } = await import('@/lib/metadata-extractor');
                    const memDeletedCount = cleanupMetadataExtractorCache();

                    // --- MetadataCache housekeeping (shared CV/Metron response cache) ---
                    // Expiry uses the CURRENT admin TTLs (same read-time rule the cache itself
                    // applies), then a total-size cap deletes oldest-first. This job is pure
                    // housekeeping — reads never serve expired rows regardless of when it runs.
                    let metaCacheDeleted = 0;
                    try {
                        const ttlSettings = await prisma.systemSetting.findMany({
                            where: { key: { in: ['metadata_cache_detail_days', 'metadata_cache_list_hours', 'metadata_cache_max_mb'] } }
                        });
                        const ttlConfig = Object.fromEntries(ttlSettings.map(s => [s.key, s.value]));
                        const detailDays = parseFloat(ttlConfig.metadata_cache_detail_days || '7') || 7;
                        const listHours = parseFloat(ttlConfig.metadata_cache_list_hours || '12') || 12;
                        const maxBytes = (parseFloat(ttlConfig.metadata_cache_max_mb || '256') || 256) * 1024 * 1024;

                        const expired = await prisma.metadataCache.deleteMany({
                            where: {
                                OR: [
                                    { kind: 'detail', createdAt: { lt: new Date(Date.now() - detailDays * 24 * 60 * 60 * 1000) } },
                                    { kind: 'list', createdAt: { lt: new Date(Date.now() - listHours * 60 * 60 * 1000) } }
                                ]
                            }
                        });
                        metaCacheDeleted += expired.count;

                        // Size cap: batched oldest-first eviction (LENGTH() works on both backends).
                        for (let guard = 0; guard < 50; guard++) {
                            const sized: any[] = await prisma.$queryRawUnsafe(`SELECT COALESCE(SUM(LENGTH(value)), 0) AS total FROM "MetadataCache"`);
                            const total = Number(sized?.[0]?.total || 0);
                            if (total <= maxBytes) break;
                            const oldest = await prisma.metadataCache.findMany({
                                orderBy: { createdAt: 'asc' }, take: 200, select: { key: true }
                            });
                            if (oldest.length === 0) break;
                            const evicted = await prisma.metadataCache.deleteMany({ where: { key: { in: oldest.map(o => o.key) } } });
                            metaCacheDeleted += evicted.count;
                            Logger.log(`[Cache Cleanup] Metadata cache over the ${Math.round(maxBytes / 1024 / 1024)}MB cap — evicted ${evicted.count} oldest entries.`, 'info');
                        }
                    } catch (e) {
                        Logger.log(`[Cache Cleanup] MetadataCache purge failed: ${getErrorMessage(e)}`, 'warn');
                    }

                    // beta.029: temp files and folders a crash or restart left behind over a day ago (temp-sweep.ts).
                    let tempSwept = 0;
                    try {
                        const { sweepTempLeftovers } = await import('@/lib/temp-sweep');
                        const swept = await sweepTempLeftovers();
                        tempSwept = swept.files + swept.folders;
                        if (tempSwept > 0) {
                            Logger.log(`[Cache Cleanup] Removed ${swept.files} temp file(s) and ${swept.folders} temp folder(s) a crash or restart left behind over a day ago.`, 'info');
                        }
                        if (swept.failed > 0) {
                            Logger.log(`[Cache Cleanup] ${swept.failed} leftover temp file(s) or folder(s) couldn't be removed; the next cleanup tries again.`, 'warn');
                        }
                    } catch (e) {
                        Logger.log(`[Cache Cleanup] The temp-file sweep failed: ${getErrorMessage(e)}`, 'warn');
                    }

                    // beta.064: panel positions of pages nobody has read for a month (panel-cache.ts).
                    try {
                        const { sweepPanelCache } = await import('@/lib/panel-cache');
                        const panelFiles = await sweepPanelCache();
                        if (panelFiles > 0) Logger.log(`[Cache Cleanup] Removed the panel positions of ${panelFiles} page(s) not read for 30 days.`, 'info');
                    } catch (e) {
                        Logger.log(`[Cache Cleanup] The panel clean-up failed: ${getErrorMessage(e)}`, 'warn');
                    }

                    const cleanupSummary = `Purged ${dbDeletedCount} DB entries, ${memDeletedCount} memory entries, ${metaCacheDeleted} metadata-cache responses and ${tempSwept} leftover temp files and folders.`;
                    if (dbDeletedCount > 0 || memDeletedCount > 0 || metaCacheDeleted > 0 || tempSwept > 0) {
                        Logger.log(`[Cache Cleanup] ${cleanupSummary}`, 'success');
                    } else {
                        Logger.log(`[Cache Cleanup] No expired cache entries found to purge.`, 'info');
                    }

                    await prisma.jobLog.create({
                        data: {
                            jobType: 'CACHE_CLEANUP',
                            status: 'COMPLETED',
                            durationMs: Date.now() - startTime,
                            message: `Cache cleanup finished. ${cleanupSummary}`
                        }
                    });

                    SystemNotifier.sendAlert('job_cache_cleanup', { description: `Cache cleanup finished. ${cleanupSummary}` }).catch(() => {});
                    break;
                }
                
                case 'DATABASE_BACKUP': {
                    await prisma.systemSetting.upsert({ 
                        where: { key: 'last_backup_sync' }, 
                        update: { value: nowStr }, 
                        create: { key: 'last_backup_sync', value: nowStr } 
                    });

                    Logger.log(`[BullMQ] Forwarding Database Backup Job to Rust Engine...`, 'info');
                    
                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/backup', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) {
                            throw new Error(`Rust returned error status ${rustResponse.status}`);
                        }
                        Logger.log(`[BullMQ] Rust Engine successfully took over the Database Backup!`, 'info');
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload Database Backup to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    
                    // The job_db_backup notification now fires from the Rust engine via
                    // POST /api/internal/notify when the backup actually completes (not at handoff).
                    break;
                }

                case 'SYSTEM_HEALTH_CHECK': {
                    const { runSystemHealthCheck } = await import('@/lib/health-checker');
                    await runSystemHealthCheck();
                    break;
                }

                case 'CBR_CONVERSION': {
                    await prisma.systemSetting.upsert({
                         where: { key: 'last_converter_sync' },
                         update: { value: nowStr },
                         create: { key: 'last_converter_sync', value: nowStr }
                    });

                    // An optional issueId converts just that issue (targeted conversion, beta.034).
                    const targetIssueId = job.data?.issueId || null;
                    Logger.log(targetIssueId
                        ? `[BullMQ] Forwarding targeted CBR conversion for issue ${targetIssueId} to Rust Engine...`
                        : `[BullMQ] Forwarding CBR Conversion Sweep to Rust Engine...`, 'info');

                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/converter/cbr-sweep', {
                            method: 'POST',
                            headers: engineHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({ issue_id: targetIssueId })
                        });
                        
                        if (!rustResponse.ok) {
                            throw new Error(`Rust returned error status ${rustResponse.status}`);
                        }
                        
                        Logger.log(`[BullMQ] Rust Engine successfully accepted the CBR Sweep!`, 'info');
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload CBR Conversion to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                // REPACK_ARCHIVES is handled exclusively by the Rust engine via /api/repack. The legacy
                // Node BullMQ handler (serial, no WebP settings) was removed to guarantee a single
                // repack engine — no producer enqueues this job type; the repack route forwards directly.

                case 'WATCHED_FOLDER_SYNC': {
                    Logger.log(`[BullMQ] Forwarding Watched Folder Sync to Rust Engine...`, 'info');
                    
                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/watched-sync', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) {
                            throw new Error(`Rust returned error status ${rustResponse.status}`);
                        }
                        Logger.log(`[BullMQ] Rust Engine successfully took over the Watched Folder sweep!`, 'info');
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload Watched Folder Sync to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }
                
                case 'LIBRARY_SCAN': {
                    const { specificPath } = job.data || {};
                    await prisma.systemSetting.upsert({ 
                        where: { key: 'last_library_sync' }, 
                        update: { value: nowStr }, 
                        create: { key: 'last_library_sync', value: nowStr } 
                    });
                    
                    const { LibraryScanner } = await import('@/lib/library-scanner');
                    await LibraryScanner.scan(specificPath);
                    
                    const lastStorageRun = await prisma.systemSetting.findUnique({ 
                        where: { key: 'storage_deep_dive_last_run' } 
                    });
                    
                    const lastRunTime = parseInt(lastStorageRun?.value || "0");
                    const hoursSinceLastRun = (Date.now() - lastRunTime) / (1000 * 60 * 60);

                    let storageMessage = "Skipped heavy storage scan (calculated recently).";

                    if (hoursSinceLastRun >= 24) {
                        // Offload the deep storage scan to the Rust engine (fire-and-forget, like the
                        // STORAGE_SCAN job). The engine writes Series.size + the cache + the last-run
                        // timestamps this 24h gate reads.
                        try {
                            const rustResponse = await fetch(ENGINE_URL + '/api/diagnostics/storage', { method: 'POST', headers: engineHeaders() });
                            if (!rustResponse.ok) throw new Error(`Rust returned status ${rustResponse.status}`);
                            storageMessage = "Deep storage scan offloaded to the engine.";
                        } catch (e) {
                            Logger.log(`[BullMQ] Failed to offload storage scan to Rust: ${getErrorMessage(e)}`, 'warn');
                            storageMessage = "Storage scan offload failed (see logs).";
                        }
                    }

                    await prisma.jobLog.create({ 
                        data: { 
                            jobType: 'LIBRARY_SCAN', 
                            status: 'COMPLETED', 
                            durationMs: Date.now() - startTime, 
                            message: `Library scan complete. ${storageMessage}` 
                        } 
                    });
                    
                    SystemNotifier.sendAlert('job_library_scan', { description: `Library scan complete. ${storageMessage}` }).catch(() => {});
                    // beta.036: manga series the scan added get their type (manga-type-fill.ts).
                    const { queueMangaTypeFill } = await import('@/lib/manga-type-fill');
                    await queueMangaTypeFill();
                    // beta.045: and their MangaUpdates link (manga-link.ts).
                    const { queueMangaLinkFill } = await import('@/lib/manga-link');
                    await queueMangaLinkFill();
                    // beta.046: and undecided manga verdicts (manga-verdict-fill.ts).
                    const { queueMangaVerdictFill } = await import('@/lib/manga-verdict-fill');
                    await queueMangaVerdictFill();
                    break;
                }

                case 'MANGA_VERDICT_FILL': {
                    // beta.046: undecided manga verdicts, a chunk at a time (manga-verdict-fill.ts).
                    const { runMangaVerdictFillChunk } = await import('@/lib/manga-verdict-fill');
                    if (await runMangaVerdictFillChunk()) {
                        await omnibusQueue.add('MANGA_VERDICT_FILL', { type: 'MANGA_VERDICT_FILL' }, {
                            jobId: `MANGA_VERDICT_FILL_${Date.now()}`, priority: JOB_PRIORITY.BACKGROUND, removeOnComplete: true, removeOnFail: true,
                        });
                    }
                    break;
                }

                case 'MANGA_META_FILL': {
                    // beta.045: manga series' MangaUpdates links, a chunk at a time (manga-link.ts), the next
                    // chunk queued behind whatever is waiting.
                    const { runMangaLinkChunk } = await import('@/lib/manga-link');
                    if (await runMangaLinkChunk()) {
                        await omnibusQueue.add('MANGA_META_FILL', { type: 'MANGA_META_FILL' }, {
                            jobId: `MANGA_META_FILL_${Date.now()}`, priority: JOB_PRIORITY.BACKGROUND, removeOnComplete: true, removeOnFail: true,
                        });
                    }
                    break;
                }

                case 'MANGA_TYPE_FILL': {
                    // beta.036: Series.mangaType for manga series, a chunk at a time (manga-type-fill.ts):
                    // the next chunk queues behind whatever is waiting, so a big library never holds the
                    // single worker for long.
                    const { runMangaTypeFillChunk } = await import('@/lib/manga-type-fill');
                    if (await runMangaTypeFillChunk()) {
                        await omnibusQueue.add('MANGA_TYPE_FILL', { type: 'MANGA_TYPE_FILL' }, {
                            jobId: `MANGA_TYPE_FILL_${Date.now()}`, priority: JOB_PRIORITY.BACKGROUND, removeOnComplete: true, removeOnFail: true,
                        });
                    }
                    break;
                }

                case 'PAGE_SWEEP': {
                    // Series page sweep chunk (issue #189 Phase 3). Self-chaining: each run
                    // handles a handful of files then re-enqueues the remainder, so this single
                    // worker is never blocked for a whole 400-file sweep. The processor owns
                    // progress/cancel/completion; enqueueNext is injected to avoid an import cycle.
                    // The next chunk takes the top tier (job-priority.ts): queued with no priority it would
                    // jump every search until the sweep ends; at REQUESTED it alternates with the searches
                    // people asked for and still goes ahead of the bulk and background ones.
                    await processPageSweepChunk(job.data, (next) =>
                        omnibusQueue.add('PAGE_SWEEP', next, { jobId: `PAGE_SWEEP_${next.runId}_${next.processed}`, priority: JOB_PRIORITY.REQUESTED })
                    );
                    break;
                }

                case 'METADATA_SYNC': {
                    const isTargeted = job.data.seriesIds && Array.isArray(job.data.seriesIds) && job.data.seriesIds.length > 0;
                    
                    if (!isTargeted) {
                        await prisma.systemSetting.upsert({
                            where: { key: 'last_metadata_sync' },
                            update: { value: nowStr },
                            create: { key: 'last_metadata_sync', value: nowStr }
                        });
                    }

                    Logger.log(`[BullMQ] Forwarding metadata synchronization job to Rust Engine...`, 'info');

                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/metadata/sync', {
                            method: 'POST',
                            headers: engineHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({
                                series_ids: isTargeted ? job.data.seriesIds : null,
                                // A yes to a series' Refresh Metadata per-issue credits ask (Metron beta 4).
                                ...(isTargeted && job.data.fetchCredits === true ? { fetch_credits: true } : {}),
                                // #251: the Smart Matcher's "Write to file" choice outranks the setting for this
                                // sync's embed; without one, the engine follows metadata_write_comicinfo.
                                ...(typeof job.data.writeComicInfo === 'boolean' ? { write_comicinfo: job.data.writeComicInfo } : {})
                            })
                        });

                        if (!rustResponse.ok) {
                            Logger.log(`[BullMQ] Rust Engine rejected metadata sync job (Status: ${rustResponse.status})`, 'error');
                            throw new Error(`Rust returned error status ${rustResponse.status}`);
                        } else {
                            Logger.log(`[BullMQ] Rust Engine successfully accepted the metadata synchronization process!`, 'info');
                            // job_metadata_sync now fires from the engine on completion (POST /api/internal/notify).
                        }
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload metadata sync to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                                case 'EMBED_METADATA': {
                    const { seriesId, issueIds } = job.data;
                    const isBulk = !seriesId && (!issueIds || issueIds.length === 0);

                    // #251: the scheduled embed (and its Run Now) rewrites every archive in the library -
                    // with "Write metadata to ComicInfo.xml" off it never runs. A targeted embed is an
                    // edit's own write-to-file choice (or an automatic one already checked) and goes ahead.
                    if (isBulk && !(await comicInfoWritesEnabled())) {
                        await prisma.jobLog.create({
                            data: {
                                jobType: 'EMBED_METADATA',
                                status: 'COMPLETED_WITH_ERRORS',
                                durationMs: Date.now() - startTime,
                                message: 'Skipped: writing metadata to ComicInfo.xml is turned off. Enable it in Settings → Metadata.'
                            }
                        });
                        break;
                    }

                    // Only update the global timer if this was a scheduled bulk job
                    if (isBulk) {
                        await prisma.systemSetting.upsert({ 
                            where: { key: 'last_embed_sync' }, 
                            update: { value: nowStr }, 
                            create: { key: 'last_embed_sync', value: nowStr } 
                        });
                    }

                    Logger.log(`[BullMQ] Forwarding metadata embedding job to Rust Engine...`, 'info');

                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/metadata/embed', {
                            method: 'POST',
                            headers: engineHeaders({ 'Content-Type': 'application/json' }),
                            body: JSON.stringify({
                                series_id: seriesId || null,
                                issue_ids: issueIds && issueIds.length > 0 ? issueIds : null
                            })
                        });

                        if (!rustResponse.ok) {
                            throw new Error(`Rust returned error status ${rustResponse.status}`);
                        }

                        Logger.log(`[BullMQ] Rust Engine successfully accepted the metadata embedding process!`, 'info');

                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload metadata embedding to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                case 'EXPORT_SERIES_JSON': {
                    await prisma.systemSetting.upsert({
                        where: { key: 'last_series_json_sync' },
                        update: { value: nowStr },
                        create: { key: 'last_series_json_sync', value: nowStr }
                    });

                    // Default ON since discussion #182 — only an explicit "false" opts out (parity
                    // with the engine's write_series_json gate; absent row = enabled).
                    const exportEnabled = await prisma.systemSetting.findUnique({ where: { key: 'export_series_json' } });
                    if (exportEnabled?.value === 'false') {
                        await prisma.jobLog.create({
                            data: {
                                jobType: 'EXPORT_SERIES_JSON',
                                status: 'COMPLETED_WITH_ERRORS',
                                durationMs: Date.now() - startTime,
                                message: 'Skipped: the series.json export feature is disabled. Enable it in Settings or via the job card toggle.'
                            }
                        });
                        break;
                    }

                    // The Mylar-spec writer lives in the engine (metadata_writer::run_series_json_export);
                    // it also runs inline after every engine embed, so this job covers the scheduled/manual path.
                    const seriesIds: string[] | null = job.data.seriesId
                        ? [job.data.seriesId]
                        : (Array.isArray(job.data.seriesIds) ? job.data.seriesIds : null);

                    Logger.log(`[BullMQ] Forwarding series.json export to Rust Engine...`, 'info');
                    const rustResponse = await fetch(ENGINE_URL + '/api/metadata/export-series-json', {
                        method: 'POST',
                        headers: engineHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({ series_ids: seriesIds })
                    });
                    if (!rustResponse.ok) throw new Error(`Rust returned error status ${rustResponse.status}`);
                    const exportResult = await rustResponse.json();

                    await prisma.jobLog.create({
                        data: {
                            jobType: 'EXPORT_SERIES_JSON',
                            status: 'COMPLETED',
                            durationMs: Date.now() - startTime,
                            message: `series.json export complete. Wrote ${exportResult.exported ?? 0} of ${exportResult.total ?? 0} series folders.`
                        }
                    });
                    break;
                }

                case 'SERIES_MONITOR': {
                    await prisma.systemSetting.upsert({
                        where: { key: 'last_monitor_sync' },
                        update: { value: nowStr },
                        create: { key: 'last_monitor_sync', value: nowStr }
                    });

                    let details = "Hybrid Series Monitor Job Started.\n\n";
                    let newRequestsFound = 0;
                    let unreleasedUpgraded = 0;

                    const admin = await prisma.user.findFirst({ where: { role: 'ADMIN' } });

                    // The heavy half (Metron upcoming window + ComicVine 25x30 fetch/match/skeleton-upsert) is owned by
                    // the Rust engine (/api/monitor/sync -> monitor::run_series_monitor). It returns the
                    // skeleton count + the monitored, matched, not-in-library issues as candidates; request
                    // creation + searchAndDownload (BullMQ) stay here. The call is synchronous and can take
                    // minutes -- the engine awaits the full fetch before responding.
                    let monitorData: any = { skeletons_created: 0, metron_fetched: 0, notes: [], candidates: [] };
                    try {
                        const rustResponse = await engineFetchLong(ENGINE_URL + '/api/monitor/sync', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) throw new Error(`Rust returned status ${rustResponse.status}`);
                        monitorData = await rustResponse.json();
                    } catch (e) {
                        Logger.log(`[BullMQ] Series Monitor engine phase failed: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }

                    const skeletonsCreated = monitorData.skeletons_created || 0;
                    if (Array.isArray(monitorData.notes)) for (const n of monitorData.notes) details += `${n}\n`;

                    // beta.009: a parked request whose issue reached the library some other way - matched in
                    // by hand, dropped in and scanned - closes here, before the candidate dedupe, the
                    // unreleased upgrade and the parked sweep read any request. The sweep used to search for
                    // it again and download it a second time (request-fulfilment.ts).
                    let requestsClosed = 0;
                    try {
                        requestsClosed = await closeFulfilledParkedRequests();
                        if (requestsClosed > 0) details += `[CLOSED] ${requestsClosed} request(s) whose issue is already in the library.\n`;
                    } catch (e) {
                        Logger.log(`[BullMQ] Couldn't close the requests whose issue is already in the library: ${getErrorMessage(e)}`, 'warn');
                    }

                    // Only load requests that could match a candidate (same volumeId) instead of every
                    // request ever — the dedup below never matches across different volumeIds, so a
                    // whole-table load just to filter by volumeId scaled with request history and could
                    // OOM the worker on a large, long-lived instance.
                    const candidateVolumeIds = [...new Set((monitorData.candidates || []).map((c: any) => c.volume_id).filter(Boolean))] as string[];
                    const existingReqs: any[] = candidateVolumeIds.length
                        ? await prisma.request.findMany({
                            where: { volumeId: { in: candidateVolumeIds } },
                            select: { id: true, volumeId: true, activeDownloadName: true, issueNumber: true, status: true, isAnnual: true, attachedVolumeId: true }
                        })
                        : [];

                    // Request creation / UNRELEASED upgrade from the engine's candidates. Every search the
                    // monitor starts (here and in Phases 3/3b) is BACKGROUND (job-priority.ts): a run can
                    // queue hundreds, and a request someone makes meanwhile must not wait behind them.
                    for (const c of (monitorData.candidates || [])) {
                        // Identity first, name second (#240): the stored issue number survives the
                        // download overwriting activeDownloadName with a pack title, which is what made a
                        // COMPLETED request titled "X-Men #34-40" stop matching the #37 it was created
                        // for — the monitor then queued a fresh request and the same pack came down again.
                        // Rows that predate the column (and requests that aren't for one issue: a
                        // reading-list title import, a manual pack link) fall back to the name parse.
                        // 15D: and the lane - a candidate is one of the run's issues, so a request for
                        // an annual, a trade's book or a Special's of the same number (request-lane.ts)
                        // is not its request. One with no lane is read by its number, as before.
                        const alreadyReq = existingReqs.find(r => {
                            if (r.volumeId !== c.volume_id || !rowInRequestLane(RUN_LANE, r)) return false;
                            const reqNum = issueNumberOf(r);
                            return reqNum ? isSameIssue(reqNum, c.issue_number) : false;
                        });

                        // A candidate with NO release date at all is almost always a just-solicited issue
                        // the provider hasn't dated yet — is_released defaults TRUE in that case, which
                        // used to fire an immediate (premature) search that failed into a parked state.
                        // Treat it as not-yet-searchable: park AWAITING_RELEASE and let the Phase 3b sweep
                        // re-search on the slow cadence, by which time the date (or the issue) exists.
                        // has_date === undefined (older engine build) keeps the legacy behavior.
                        const dateless = c.has_date === false;

                        if (alreadyReq) {
                            if (alreadyReq.status === 'UNRELEASED' && c.is_released && !dateless) {
                                details += `[UPGRADE] ${c.search_name} released. Triggering search...\n`;
                                await prisma.request.update({ where: { id: alreadyReq.id }, data: { status: 'PENDING' } });
                                searchAndDownload(alreadyReq.id, c.search_name, c.issue_year, c.publisher, c.is_manga, false, JOB_PRIORITY.BACKGROUND).catch(() => {});
                                unreleasedUpgraded++;
                                alreadyReq.status = 'PENDING';
                            }
                        } else {
                            const issueStatus = c.is_released ? (dateless ? 'AWAITING_RELEASE' : 'PENDING') : 'UNRELEASED';
                            details += `[NEW] Queued ${issueStatus}: ${c.search_name}\n`;
                            const newReq = await prisma.request.create({
                                data: {
                                    userId: admin?.id || 'system',
                                    volumeId: c.volume_id,
                                    // Carry the matched series' provider so the indexer relevance guard can look up
                                    // the canonical name by (metadataId, metadataSource); defaulting to COMICVINE
                                    // broke that lookup for Metron-monitored series and weakened the guard.
                                    metadataSource: c.metadata_source,
                                    status: issueStatus,
                                    // #240: the issue this request is for, kept alongside the search name the
                                    // download will overwrite with the release's own title.
                                    issueNumber: c.issue_number != null ? String(c.issue_number) : null,
                                    // 15D: in the run, where every candidate is.
                                    isAnnual: RUN_LANE.isAnnual,
                                    attachedVolumeId: RUN_LANE.attachedVolumeId,
                                    activeDownloadName: c.search_name,
                                    imageUrl: c.image_url || null
                                }
                            });
                            existingReqs.push(newReq);
                            if (c.is_released && !dateless) {
                                searchAndDownload(newReq.id, c.search_name, c.issue_year, c.publisher, c.is_manga, false, JOB_PRIORITY.BACKGROUND).catch(() => {});
                                newRequestsFound++;
                            }
                        }
                    }

                    // Phase 3 -- UNRELEASED upgrade sweep: a request moves on once its issue's release
                    // date has passed (requested-release.ts finds the issue - the date Request Management
                    // shows). Queried AFTER the candidate loop so this-tick creations/upgrades are reflected.
                    // 15D: with each request's number and lane, so an annual's waits for its own row.
                    const unreleasedRequests = await prisma.request.findMany({
                        where: { status: 'UNRELEASED' },
                        select: { id: true, volumeId: true, activeDownloadName: true, issueNumber: true, isAnnual: true, attachedVolumeId: true }
                    });
                    const waitingRows = await requestedIssueRows(unreleasedRequests);
                    for (const req of unreleasedRequests) {
                        const waiting = waitingRows.get(req.id);
                        const releaseDate = waiting?.row.releaseDate;
                        if (waiting && releaseDate && isReleasedYet(releaseDate, releaseDate)) {
                            await prisma.request.update({ where: { id: req.id }, data: { status: 'PENDING' } });
                            searchAndDownload(req.id, req.activeDownloadName || "", releaseDate.split('-')[0], waiting.series.publisher || "Unknown", waiting.series.isManga, false, JOB_PRIORITY.BACKGROUND).catch(() => {});
                            unreleasedUpgraded++;
                        }
                    }

                    // Phase 3b -- dead-request re-search sweep. Parked states are re-searched on a slow,
                    // release-friendly cadence (awaiting_retry_days, default 7) — instead of the tight
                    // per-minute retry a real download failure gets:
                    //   NOT_FOUND       — searched clean, no source had it yet (issue #175);
                    //   AWAITING_RELEASE — released per the provider but dateless, parked unsearched;
                    //   MANUAL_DDL      — held for a manual click that never came. New hosters/releases may
                    //                     have appeared since; a one-click hold must not be a dead end;
                    //   STALLED (dead)  — only the ones the 60s retry cron can't touch: no http download
                    //                     link (search errors, edition-ambiguity stalls) or retries
                    //                     exhausted (retryCount >= 3). Live STALLED stays with the cron.
                    // Previously ONLY AWAITING_RELEASE was swept; the other two were stuck until the admin
                    // DELETED the request, because the monitor's candidate dedup sees the existing request
                    // and never creates a fresh one. Snoozed items (an admin dismissed the health warning)
                    // are skipped until their snooze expires (issue #175) — snooze is also the off switch
                    // for admins who want a MANUAL_DDL hold left alone.
                    let parkedRetried = 0;
                    const awaitingRetryDays = Math.max(1, parseInt(
                        (await prisma.systemSetting.findUnique({ where: { key: 'awaiting_retry_days' } }))?.value || '7'
                    ) || 7);
                    const awaitingCutoff = new Date(Date.now() - awaitingRetryDays * 24 * 60 * 60 * 1000);
                    const nowTs = new Date();
                    const parkedRequests = (await prisma.request.findMany({
                        where: {
                            status: { in: [...WAITING_STATUSES, 'MANUAL_DDL', 'STALLED'] },
                            updatedAt: { lt: awaitingCutoff },
                            OR: [{ snoozedUntil: null }, { snoozedUntil: { lt: nowTs } }]
                        },
                        select: { id: true, volumeId: true, metadataSource: true, activeDownloadName: true, issueNumber: true, isAnnual: true, attachedVolumeId: true, status: true, retryCount: true, downloadLink: true }
                    })).filter(r =>
                        r.status !== 'STALLED'
                        || (r.retryCount || 0) >= 3
                        || !(r.downloadLink || '').startsWith('http')
                    );
                    const awaitingVolIds = [...new Set(parkedRequests.map(r => r.volumeId).filter(Boolean))] as string[];
                    const awaitingSeries = awaitingVolIds.length
                        ? await prisma.series.findMany({
                            where: { OR: [{ metadataId: { in: awaitingVolIds } }, { id: { in: awaitingVolIds } }] },
                            select: {
                                id: true, metadataId: true, name: true, publisher: true, isManga: true, year: true,
                                issues: { select: { number: true, releaseDate: true, isAnnual: true, attachedVolumeId: true, attachedVolume: { select: { name: true, kind: true } } } }
                            }
                        })
                        : [];
                    for (const req of parkedRequests) {
                        const s = awaitingSeries.find(x => x.metadataId === req.volumeId || x.id === req.volumeId);
                        // Prefer the matched issue's release year for a tighter search; fall back to the series year.
                        // 15D: the issue is found the way the upgrade sweep finds it (requested-release.ts) - its
                        // stored number, its lane's row (an annual volume's, a trade's), a Special by its name.
                        const reqNum = waitingIssueNumber(req);
                        let searchYear = s?.year ? String(s.year) : "";
                        if (s && !isNaN(parseFloat(reqNum))) {
                            const skel = requestedIssueRow(s.issues, reqNum, req.activeDownloadName || "", s.name || "", req);
                            if (skel?.releaseDate) searchYear = skel.releaseDate.split('-')[0];
                        }
                        // Reset retryCount so a fresh find gets the cron's full download-retry budget.
                        await prisma.request.update({ where: { id: req.id }, data: { status: 'PENDING', retryCount: 0, holdCount: 0, progress: 0 } });
                        searchAndDownload(req.id, req.activeDownloadName || "", searchYear, s?.publisher || "Unknown", requestIsManga(req, s), false, JOB_PRIORITY.BACKGROUND).catch(() => {});
                        parkedRetried++;
                    }
                    if (parkedRetried > 0) details += `[PARKED] Re-searched ${parkedRetried} parked request(s) (awaiting/manual/dead-stalled) after ${awaitingRetryDays}d.\n`;

                    // Phase 3c -- just-released issues no source had yet (calendar fix A, beta.040). A new
                    // issue is searched on its release date, and GetComics and the indexers usually post it
                    // a day or two later, so that first search often comes back NOT_FOUND - and the sweep
                    // above would then wait awaiting_retry_days (default 7) to look again. A NOT_FOUND
                    // request whose issue came out in the last FRESH_RELEASE_DAYS is searched again on every
                    // run instead, at most every FRESH_RETRY_HOURS (an hourly monitor must not hammer the
                    // sources). Only NOT_FOUND: a MANUAL_DDL hold would get the same link again, and a
                    // dateless AWAITING_RELEASE has no release to count from. The pool stops at the sweep's
                    // cutoff - anything older was just re-searched above.
                    let freshRetried = 0;
                    const freshCutoff = new Date(Date.now() - FRESH_RETRY_HOURS * 60 * 60 * 1000);
                    const freshPool = await prisma.request.findMany({
                        where: {
                            status: 'NOT_FOUND',
                            updatedAt: { lt: freshCutoff, gte: awaitingCutoff },
                            OR: [{ snoozedUntil: null }, { snoozedUntil: { lt: nowTs } }]
                        },
                        select: { id: true, volumeId: true, activeDownloadName: true, issueNumber: true, isAnnual: true, attachedVolumeId: true }
                    });
                    // The issue's own row (Specials included) gives the release date and the search year;
                    // a request with no row in the library, or no date, stays on the slow cadence.
                    const freshRows = await requestedIssueRows(freshPool);
                    for (const req of freshPool) {
                        const fresh = freshRows.get(req.id);
                        const releaseDate = fresh?.row.releaseDate;
                        if (!fresh || !releaseDate || !releasedWithinDays(releaseDate, FRESH_RELEASE_DAYS)) continue;
                        await prisma.request.update({ where: { id: req.id }, data: { status: 'PENDING', retryCount: 0, holdCount: 0, progress: 0 } });
                        searchAndDownload(req.id, req.activeDownloadName || "", releaseDate.split('-')[0], fresh.series.publisher || "Unknown", fresh.series.isManga, false, JOB_PRIORITY.BACKGROUND).catch(() => {});
                        freshRetried++;
                    }
                    if (freshRetried > 0) details += `[FRESH] Re-searched ${freshRetried} just-released request(s) not found yet (released in the last ${FRESH_RELEASE_DAYS}d).\n`;

                    await prisma.jobLog.create({
                        data: {
                            jobType: 'SERIES_MONITOR',
                            status: 'COMPLETED',
                            durationMs: Date.now() - startTime,
                            message: details + `\nFinal Summary: ${skeletonsCreated} calendar entries, ${newRequestsFound} new downloads, ${unreleasedUpgraded} upgrades, ${parkedRetried} parked re-searched, ${freshRetried} just-released re-searched, ${requestsClosed} closed (already in the library).`
                        }
                    });
                    break;
                }

                case 'DIAGNOSTICS': {
                    Logger.log(`[BullMQ] Forwarding Ghost File Check to Rust Engine...`, 'info');
                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/diagnostics/ghosts', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) throw new Error(`Rust returned status ${rustResponse.status}`);
                        Logger.log(`[BullMQ] Rust Engine successfully took over Ghost File Diagnostics!`, 'info');
                        // job_diagnostics now fires from the engine on completion (POST /api/internal/notify).
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload Diagnostics to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                case 'UPDATE_CHECK': {
                    const res = await axios.get('https://api.github.com/repos/hankscafe/omnibus/releases?per_page=1', {
                        headers: { 'User-Agent': 'Omnibus-App', 'Accept': 'application/vnd.github.v3+json' }, 
                        timeout: 10000
                    });

                    if (res.data && res.data.length > 0) {
                        const latestVersion = res.data[0].tag_name.replace(/^v/, '');
                        const notifiedSetting = await prisma.systemSetting.findUnique({ 
                            where: { key: 'last_notified_version' } 
                        });
                        const lastNotified = notifiedSetting?.value || "";

                        if (latestVersion !== lastNotified) {
                            const currentVersion = packageJson.version || "1.0.0";
                            if (isNewerVersion(latestVersion, currentVersion)) {
                                await SystemNotifier.sendAlert('update_available', { version: latestVersion });
                                await prisma.systemSetting.upsert({ 
                                    where: { key: 'last_notified_version' }, 
                                    update: { value: latestVersion }, 
                                    create: { key: 'last_notified_version', value: latestVersion } 
                                });
                            }
                        }
                    }
                    break;
                }

                case 'STORAGE_SCAN': {
                    await prisma.systemSetting.upsert({ 
                        where: { key: 'last_storage_scan' }, 
                        update: { value: nowStr }, 
                        create: { key: 'last_storage_scan', value: nowStr } 
                    });

                    Logger.log(`[BullMQ] Forwarding Deep Storage Scan to Rust Engine...`, 'info');
                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/diagnostics/storage', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) throw new Error(`Rust returned status ${rustResponse.status}`);
                        Logger.log(`[BullMQ] Rust Engine successfully took over Deep Storage Scan!`, 'info');
                        // job_diagnostics now fires from the engine on completion (POST /api/internal/notify).
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload Storage Scan to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                case 'DISCOVER_SYNC': {
                    // The Discover-feed rebuild (ComicVine + Metron fetch/filter/cache) is owned by the
                    // Rust engine (/api/discover/sync -> discover::run_discover_sync), which writes the
                    // discover_cache_new / discover_cache_popular caches and the COMPLETED/FAILED JobLog.
                    await prisma.systemSetting.upsert({
                        where: { key: 'last_popular_sync' },
                        update: { value: nowStr },
                        create: { key: 'last_popular_sync', value: nowStr }
                    });

                    Logger.log(`[BullMQ] Forwarding Discover Sync to Rust Engine...`, 'info');
                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/discover/sync', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) throw new Error(`Rust returned status ${rustResponse.status}`);
                        Logger.log(`[BullMQ] Rust Engine successfully took over the Discover Sync!`, 'info');
                        // beta.046: the titles it couldn't place are looked up once the sync has kept them.
                        const { queueMangaVerdictFill } = await import('@/lib/manga-verdict-fill');
                        await queueMangaVerdictFill(5 * 60_000);
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload Discover Sync to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                case 'FOR_YOU_SYNC': {
                    // Library-aware recommendations (Beta B): the engine ranks the SeriesCredit
                    // ledger against ComicVine (/api/discover/for-you -> recommendations::run_for_you_sync)
                    // and writes the discover_cache_for_you cache + the COMPLETED/FAILED JobLog.
                    await prisma.systemSetting.upsert({
                        where: { key: 'last_for_you_sync' },
                        update: { value: nowStr },
                        create: { key: 'last_for_you_sync', value: nowStr }
                    });

                    Logger.log(`[BullMQ] Forwarding For-You recommendations sync to Rust Engine...`, 'info');
                    try {
                        const rustResponse = await fetch(ENGINE_URL + '/api/discover/for-you', { method: 'POST', headers: engineHeaders() });
                        if (!rustResponse.ok) throw new Error(`Rust returned status ${rustResponse.status}`);
                        Logger.log(`[BullMQ] Rust Engine successfully took over the For-You sync!`, 'info');
                        const { queueMangaVerdictFill } = await import('@/lib/manga-verdict-fill');
                        await queueMangaVerdictFill(5 * 60_000);
                    } catch (e) {
                        Logger.log(`[BullMQ] Failed to offload For-You sync to Rust: ${getErrorMessage(e)}`, 'error');
                        throw e;
                    }
                    break;
                }

                case 'WEEKLY_DIGEST': {
                    await prisma.systemSetting.upsert({
                        where: { key: 'last_weekly_digest' }, 
                        update: { value: nowStr }, 
                        create: { key: 'last_weekly_digest', value: nowStr } 
                    });

                    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
                    // The week's arrivals (Issue.fileAddedAt, #206 follow-up) — a download filling an
                    // old placeholder is this week's news though its row was born earlier.
                    const candidateIssues = await prisma.issue.findMany({
                        where: { fileAddedAt: { gte: sevenDaysAgo }, filePath: { not: null } },
                        include: { series: true }, orderBy: { series: { name: 'asc' } }
                    });

                    if (candidateIssues.length === 0) break;

                    const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
                    await prisma.digestHistory.deleteMany({
                        where: { sentAt: { lt: fourteenDaysAgo } }
                    });

                    const digestHistory = await prisma.digestHistory.findMany({
                        select: { seriesId: true, issueNum: true } 
                    });
                    const sentSet = new Set(digestHistory.map(h => `${h.seriesId}_${h.issueNum}`));

                    const newIssues = [];
                    const recordsToSave = [];

                    for (const issue of candidateIssues) {
                        const key = `${issue.seriesId}_${issue.number}`;
                        if (!sentSet.has(key)) {
                            newIssues.push(issue);
                            recordsToSave.push({ seriesId: issue.seriesId, issueNum: issue.number });
                        }
                    }

                    if (newIssues.length === 0) break;

                    const comicsMap: Record<string, any> = {}; 
                    const mangaMap: Record<string, any> = {};

                    for (const issue of newIssues) {
                        const targetMap = issue.series.isManga ? mangaMap : comicsMap;
                        const sId = issue.series.id;
                        const issueTag = `#${parseFloat(issue.number)}`;
                        
                        if (!targetMap[sId]) {
                            targetMap[sId] = { 
                                name: issue.series.name, 
                                coverUrl: issue.series.coverUrl, 
                                publisher: issue.series.publisher || "Unknown", 
                                year: issue.series.year?.toString() || "????", 
                                description: issue.series.description || "No synopsis available.", 
                                issues: [] 
                            };
                        }
                        targetMap[sId].issues.push(issueTag);
                    }

                    const formatIssueList = (issuesArr: string[]) => {
                        let sorted = [...new Set(issuesArr)].sort((a: any, b: any) => parseFloat(a.replace('#','')) - parseFloat(b.replace('#','')));
                        if (sorted.length > 15) {
                            const remainder = sorted.length - 15;
                            sorted = sorted.slice(0, 15);
                            sorted.push(`...and ${remainder} more`);
                        }
                        return sorted;
                    };

                    for (const s in comicsMap) { 
                        comicsMap[s].issues = formatIssueList(comicsMap[s].issues); 
                    }
                    for (const s in mangaMap) { 
                        mangaMap[s].issues = formatIssueList(mangaMap[s].issues); 
                    }

                    let finalComics = Object.values(comicsMap); 
                    let finalManga = Object.values(mangaMap);
                    
                    if (finalComics.length + finalManga.length > 15) {
                        finalComics = finalComics.slice(0, 10);
                        finalManga = finalManga.slice(0, 5);
                    }

                    const users = await prisma.user.findMany({ 
                        where: { email: { not: '' }, isApproved: true }, 
                        select: { email: true } 
                    });
                    const toEmails = users.map(u => u.email);

                    if (toEmails.length > 0) {
                        try {
                            await Mailer.sendWeeklyDigest(toEmails, finalComics, finalManga);
                            if (recordsToSave.length > 0) {
                                // One INSERT for all rows so a mid-loop failure can't persist a partial set
                                // and re-email the unrecorded issues on the next run (duplicate digest).
                                await prisma.digestHistory.createMany({ data: recordsToSave });
                            }
                        } catch (mailErr) { 
                            throw mailErr; 
                        }
                    }

                    await prisma.jobLog.create({
                        data: { 
                            jobType: 'WEEKLY_DIGEST', 
                            status: 'COMPLETED', 
                            durationMs: Date.now() - startTime, 
                            message: `Sent weekly digest to ${toEmails.length} users containing ${newIssues.length} unique new issues.` 
                        }
                    });
                    break;
                }

                default: 
                    throw new Error(`Unknown job type: ${type}`);
            }

            await job.updateProgress(100);

        } catch (error) {
            await prisma.jobLog.create({ 
                data: { jobType: type, status: 'FAILED', message: getErrorMessage(error) } 
            });
            throw error; 
        }
    }, { connection, concurrency: 1 });

    worker.on('completed', (job: Job) => Logger.log(`[BullMQ] Job ${job?.id} (${job?.data.type}) completed successfully.`, "success"));
    worker.on('failed', (job: Job | undefined, err: Error) => Logger.log(`[BullMQ] Job ${job?.id} (${job?.data?.type || 'Unknown'}) failed: ${err.message}`, "error"));

    if (process.env.NODE_ENV !== 'production') globalForMQ.omnibusWorker = worker;
}
