// src/lib/cron.ts
import { prisma } from './db';
import { healStuckJobs } from './job-heal';
import { DownloadService } from './download-clients';
import { Logger } from './logger';
import { Importer } from './importer';
import { syncSchedules } from '@/lib/queue';
import { getErrorMessage, errorCode } from './utils/error';
import { extractIssueNumber } from '@/lib/utils/issue-parser';
import { JUNK_WORDS as junkWords } from '@/lib/utils/search-terms';
import { deleteUsenetSource } from '@/lib/utils/usenet-cleanup';
import { resolveRemotePath } from '@/lib/utils/path-resolver';
import path from 'path';

const globalForCron = globalThis as unknown as { _cronInitialized: boolean };

// In-process re-entrancy guard for the 60s download checker. A completed download triggers an in-process
// importRequest (copy + CBR→CBZ WebP conversion) that can run well past 60s for a large issue; without
// this, the next tick would re-fire the importer for the still-DOWNLOADING request and copy duplicate
// files. (The DB JobLock's 55s staleness window is shorter than a slow import, so it can't prevent this alone.)
let downloadCheckerRunning = false;

async function acquireLock(lockId: string, timeoutMs: number): Promise<boolean> {
    const cutoff = new Date(Date.now() - timeoutMs);
    try {
        const existing = await prisma.jobLock.findUnique({ where: { id: lockId } });
        if (!existing) {
            try {
                await prisma.jobLock.create({ data: { id: lockId, lockedAt: new Date() } });
                return true;
            } catch (e) {
                // P2002: Unique constraint failed. Another instance created the lock milliseconds before us.
                if (errorCode(e) === 'P2002') return false;
                throw e;
            }
        }

        const result = await prisma.jobLock.updateMany({
            where: {
                id: lockId,
                lockedAt: { lt: cutoff }
            },
            data: {
                lockedAt: new Date()
            }
        });

        return result.count > 0;
    } catch (e) {
        return false;
    }
}

// Links of held requests released by the download check, until their download is imported or fails.
const releasedLinks = new Set<string>();

/**
 * Whether a held request leaves its link to another request on it (beta.070): one that is downloading it now - this
 * one stays held and asks again next minute - or one that finished with it, which settles this one here. A request
 * merely parked at Downloading on the link (request-dedupe.ts) isn't downloading it: it waits for this one.
 */
async function waitsForItsLink(requestId: string, link: string): Promise<boolean> {
  if (releasedLinks.has(link)) return true;
  const running = await prisma.request.count({ where: { downloadLink: link, id: { not: requestId }, status: 'DOWNLOADING', directDownloadAt: { not: null } } });
  if (running > 0) return true;
  const { settleDuplicateOnLink } = await import('@/lib/request-dedupe');
  const verdict = await settleDuplicateOnLink(link, requestId);
  if (verdict.action === 'join') await prisma.request.update({ where: { id: requestId }, data: { status: 'IMPORTING', progress: 100 } });
  return verdict.action === 'join' || verdict.action === 'settle';
}

export function initCronJobs() {
  if (globalForCron._cronInitialized) return;
  globalForCron._cronInitialized = true;

  Logger.log("[Cron] Initializing background automation...", "info");

  // Sync BullMQ schedules on server boot
  syncSchedules().catch(err => Logger.log(`[Cron] Failed to sync schedules: ${getErrorMessage(err)}`, "error"));

  // Keep the 60-second Download Checker running independently
  setInterval(async () => {
    if (downloadCheckerRunning) return; // a prior cycle (e.g. a slow import) is still in flight
    downloadCheckerRunning = true;

    try {
      const locked = await acquireLock('CRON_DOWNLOAD_CHECKER', 55000);
      if (!locked) return;

      // Stuck-job auto-heal (moved off the 3s-polled job-logs GET — issue #183). Read-only when
      // nothing is stuck; best-effort, never blocks the download checks below.
      try {
        const healed = await healStuckJobs();
        if (healed > 0) Logger.log(`[Cron] Auto-healed ${healed} stuck job log(s) (server restart likely).`, 'warn');
      } catch { /* next tick retries */ }

      // beta.024: our own direct downloads that nothing runs any more (the app restarted mid-download)
      // are parked Stalled, so the retry below downloads them again instead of leaving them Downloading.
      try {
        const { reconcileStuckDirectDownloads } = await import('@/lib/stuck-downloads');
        await reconcileStuckDirectDownloads();
      } catch (e: unknown) {
        Logger.log(`[Cron] Stuck-download check failed: ${getErrorMessage(e)}`, 'warn');
      }

      // beta.070: a held request (below) spends no retry when it is tried again, so it is read whatever its count.
      // One held on its third and last try used to be left out, waiting for good.
      const stalledRequests = await prisma.request.findMany({
        where: { status: 'STALLED', OR: [{ retryCount: { lt: 3 } }, { heldFor: { not: null } }] }
      });

      // Release parked batch siblings stranded by a permanently-failed lead. A getcomics batch can
      // short-circuit duplicate requests (automation.ts), parking the siblings as DOWNLOADING against a
      // single lead download. If that lead exhausts its retries and goes terminally STALLED, the active-
      // torrent reconciler further down never touches the siblings (it only matches client torrents), so
      // they sit DOWNLOADING forever. Mark them STALLED too — and terminal, since re-downloading a pack
      // that already failed three times is pointless — so the whole pack reflects the failure consistently.
      const deadLeads = await prisma.request.findMany({
        where: { status: 'STALLED', heldFor: null, retryCount: { gte: 3 }, downloadLink: { startsWith: 'http' } },
        select: { downloadLink: true }
      });
      const deadLinks = [...new Set(deadLeads.map(r => r.downloadLink).filter((l): l is string => !!l))];
      if (deadLinks.length > 0) {
        const released = await prisma.request.updateMany({
          where: { status: 'DOWNLOADING', downloadLink: { in: deadLinks } },
          data: { status: 'STALLED', retryCount: 3, progress: 0 }
        });
        if (released.count > 0) {
          Logger.log(`[Cron] Released ${released.count} parked download(s) stranded by a failed batch lead.`, 'warn');
        }
      }

      if (stalledRequests.length > 0) {
        const retryDelaySetting = await prisma.systemSetting.findUnique({ where: { key: 'download_retry_delay' } });
        const retryDelayMinutes = parseInt(retryDelaySetting?.value || "5");

        // beta.035: a request HELD for a paused service (Request.heldFor, held-downloads.ts) waits for
        // the pause to end, not for the retry delay; then it is tried again with the hoster it waits on,
        // without spending a retry - at most PAUSE_RELEASE_PER_TICK per service each minute, oldest
        // first, since every held request at once is what brings the throttle back.
        const { readServicePauses, isPaused } = await import('@/lib/service-pause');
        const { servicesHeldOn, PAUSE_RELEASE_PER_TICK } = await import('@/lib/held-downloads');
        const pauses = await readServicePauses();
        const releasedThisTick = new Map<string, number>();
        const heldFirst = [...stalledRequests].sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
        for (const req of heldFirst) {
          if (!req.heldFor || !req.downloadLink?.startsWith('http')) continue;
          const services = servicesHeldOn(req.downloadLink, req.heldFor);
          if (services.some(s => isPaused(pauses[s]))) {
            Logger.log(`[Cron Debug] ${req.activeDownloadName || req.id} waits for ${services.join('/')} to be unpaused.`, 'debug');
            continue;
          }
          const released = releasedThisTick.get(services[0]) ?? 0;
          if (released >= PAUSE_RELEASE_PER_TICK) continue;
          // beta.070: one link, one download. Several requests can be held on the same link (a pack, one issue two
          // people asked for); each downloaded it, at the same time and to the same file.
          if (await waitsForItsLink(req.id, req.downloadLink)) continue;
          releasedThisTick.set(services[0], released + 1);
          Logger.log(`[Cron] Trying ${req.activeDownloadName || req.id} again: ${services.join('/')} is no longer paused (no retry spent).`, 'info');
          await prisma.jobLog.create({
              data: {
                  jobType: 'DOWNLOAD_RETRY',
                  status: 'IN_PROGRESS',
                  relatedItem: req.activeDownloadName || "Unknown",
                  message: `Tried again with ${req.heldFor} after its pause ended.`
              }
          });
          // The status write lets the hold go (status-note.ts); a held failure holds it again.
          await prisma.request.update({ where: { id: req.id }, data: { status: 'DOWNLOADING', progress: 0 } });
          const heldSettings = await prisma.systemSetting.findMany();
          const heldConfig = Object.fromEntries(heldSettings.map(s => [s.key, s.value]));
          const link = req.downloadLink;
          releasedLinks.add(link);
          DownloadService.downloadDirectFile(link, req.activeDownloadName || "comic", heldConfig.download_path, req.id, req.heldFor)
            .then(async (success) => {
                if (success) {
                    await new Promise(r => setTimeout(r, 2000));
                    await Importer.importRequest(req.id);
                }
            })
            .catch(() => {})
            .finally(() => { releasedLinks.delete(link); });
        }

        for (const req of stalledRequests) {
          if (req.heldFor) continue;
          if (req.downloadLink && req.downloadLink.startsWith('http')) {
            const timeSinceLastUpdate = Date.now() - req.updatedAt.getTime();
            Logger.log(`[Cron Debug] Evaluating stalled request ${req.id}. Time since last update: ${Math.round(timeSinceLastUpdate / 60000)}m (Threshold: ${retryDelayMinutes}m)`, 'debug');
            
            if (timeSinceLastUpdate >= retryDelayMinutes * 60 * 1000) {
              const attemptNum = (req.retryCount || 0) + 1;
              Logger.log(`[Cron] Retrying stalled download for ${req.activeDownloadName || req.id} (Attempt ${attemptNum}/3)`, 'info');
              
              await prisma.jobLog.create({
                  data: {
                      jobType: 'DOWNLOAD_RETRY',
                      status: 'IN_PROGRESS',
                      relatedItem: req.activeDownloadName || (req as any).name || "Unknown",
                      message: `Automatic retry triggered after ${retryDelayMinutes}m stall limit.`
                  }
              });

              await prisma.request.update({
                where: { id: req.id },
                data: { retryCount: attemptNum, status: 'DOWNLOADING', progress: 0 }
              });

              const settings = await prisma.systemSetting.findMany();
              const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
              
              DownloadService.downloadDirectFile(req.downloadLink, req.activeDownloadName || "comic", config.download_path, req.id)
                .then(async (success) => {
                    if (success) {
                        await new Promise(r => setTimeout(r, 2000));
                        await Importer.importRequest(req.id);
                    }
                })
                .catch(() => {});
            }
          }
        }
      }

      // --- NEW: Sync Progress across batch DDL downloads ---
      const activeDbRequests = await prisma.request.findMany({
          where: { 
              status: 'DOWNLOADING', 
              downloadLink: { not: null },
              NOT: [
                  { downloadLink: "" },
                  { downloadLink: "PENDING_MATCH" }
              ]
          }
      });

      const linkProgressMap = new Map<string, number>();
      for (const r of activeDbRequests) {
          const currentMax = linkProgressMap.get(r.downloadLink!) || 0;
          if (r.progress && r.progress > currentMax) {
              linkProgressMap.set(r.downloadLink!, r.progress);
          }
      }

      for (const r of activeDbRequests) {
          const maxProgress = linkProgressMap.get(r.downloadLink!);
          if (maxProgress !== undefined && maxProgress > (r.progress || 0)) {
              Logger.log(`[Cron Debug] Syncing batch progress for request ${r.id} to ${maxProgress}%`, 'debug');
              await prisma.request.update({
                  where: { id: r.id },
                  data: { progress: maxProgress }
              });
          }
      }
      // -----------------------------------------------

      const activeDownloads = await DownloadService.getAllActiveDownloads();

      if (activeDownloads.length > 0) {
          const downloadingRequests = await prisma.request.findMany({
              where: { status: 'DOWNLOADING' }
          });

          const reqMetadataIds = [...new Set(downloadingRequests.map(r => r.volumeId).filter(id => id !== "0"))];
          const relevantSeries = await prisma.series.findMany({
              where: { metadataId: { in: reqMetadataIds } },
              select: { metadataId: true, year: true }
          });
          const seriesYearMap = new Map(relevantSeries.map(s => [s.metadataId, s.year.toString()]));

          for (const torrent of activeDownloads) {
              let match = downloadingRequests.find(r => r.downloadLink && r.downloadLink.toLowerCase() === torrent.id.toLowerCase());
              
              if (!match) match = downloadingRequests.find(r => r.activeDownloadName === torrent.name);
              
              if (!match) {
                  match = downloadingRequests.find(r => {
                      if (!r.activeDownloadName) return false;
                      
                      const reqNameLower = r.activeDownloadName.toLowerCase();
                      const torNameLower = torrent.name.toLowerCase();
                      
                      Logger.log(`[Cron Debug] Evaluating active torrent "${torrent.name}" against DB Request "${r.activeDownloadName}"`, 'debug');

                      const reqNum = parseFloat(extractIssueNumber(reqNameLower));
                      const torNum = parseFloat(extractIssueNumber(torNameLower));

                      const reqYear = seriesYearMap.get(r.volumeId);
                      // #202: group 1 must capture the WHOLE year — /(19|20)\d{2}/ captured the
                      // literal "19"/"20", so every dated torrent failed this gate. Engine twin:
                      // search_engine.rs re_year_find.
                      const torYearMatch = torNameLower.match(/[\(\[]?((?:19|20)\d{2})[\)\]]?/);
                      const torYear = torYearMatch ? torYearMatch[1] : null;

                      if (reqYear && torYear && reqYear !== torYear) {
                          Logger.log(`[Cron Debug] Match failed: Year mismatch (Req: ${reqYear} vs Tor: ${torYear})`, 'debug');
                          return false;
                      }

                      if (reqNum !== null && torNum !== null) {
                          if (reqNum !== torNum) {
                              Logger.log(`[Cron Debug] Match failed: Issue number mismatch (Req: ${reqNum} vs Tor: ${torNum})`, 'debug');
                              return false; 
                          }
                      } else if (reqNum !== null && torNum === null) {
                          if (reqNum !== 1) {
                              Logger.log(`[Cron Debug] Match failed: Missing torrent issue number, but request is not #1 (Req: ${reqNum})`, 'debug');
                              return false; 
                          }
                      }

                      const cleanReqName = reqNameLower.replace(/[0-9]/g, '');
                      const cleanTorName = torNameLower.replace(/[0-9]/g, '');
                      
                      const reqWords = cleanReqName.replace(/[^a-z]/g, ' ').split(/\s+/).filter((w: string) => w.length > 2 && !junkWords.includes(w));
                      const torWords = cleanTorName.replace(/[^a-z]/g, ' ').split(/\s+/).filter((w: string) => w.length > 2 && !junkWords.includes(w));
                      
                      if (reqWords.length === 0 || torWords.length === 0) return false;

                      let matches = 0;
                      reqWords.forEach((w: string) => { if (torWords.includes(w)) matches++; });
                      
                      const maxLength = Math.max(reqWords.length, torWords.length);
                      const matchRatio = matches / maxLength;
                      
                      if (matchRatio < 0.7) {
                          Logger.log(`[Cron Debug] Match failed: Text similarity ratio too low (${matchRatio.toFixed(2)} < 0.7)`, 'debug');
                          return false;
                      }
                      
                      Logger.log(`[Cron Debug] Match SUCCESS! Ratio: ${matchRatio.toFixed(2)}`, 'debug');
                      return true; 
                  });
              }
              
              if (match) {
                  if (match.downloadLink !== torrent.id || match.activeDownloadName !== torrent.name) {
                      await prisma.request.update({
                          where: { id: match.id },
                          data: { activeDownloadName: torrent.name, downloadLink: torrent.id }
                      });
                      match.downloadLink = torrent.id;
                      match.activeDownloadName = torrent.name;
                  }

                  // --- NEW: Detect Failed Downloads ---
                  const isFailed = torrent.status?.toLowerCase() === 'failed' || 
                                   torrent.status?.toLowerCase() === 'failure' || 
                                   torrent.status?.toLowerCase().includes('error') || 
                                   torrent.status?.toLowerCase() === 'missingfiles';

                  if (isFailed) {
                      Logger.log(`[Cron] Client reported download failure for: ${torrent.name}. Executing try-next-release fallback...`, 'warn');
                      
                      // 1. Wipe the failed job from the external client
                      const clientConfig = await prisma.downloadClient.findFirst({ where: { name: torrent.clientName } });
                      if (clientConfig) {
                          await DownloadService.removeDownload(clientConfig, torrent.id).catch(() => {});

                          // Issue #198 companion fix: SAB/NZBGet report failures from HISTORY, where the
                          // queue-scoped wipe above can't delete files (SAB's history del_files only covers
                          // failed jobs it still knows; NZBGet's never touches disk) — clear the leftover
                          // job folder from the category folder ourselves. Torrents are excluded: their
                          // client-side delete already removed the payload.
                          if (['sab', 'nzbget'].includes(clientConfig.type)) {
                              try {
                                  const dlRoot = clientConfig.localPath
                                      || (await prisma.systemSetting.findUnique({ where: { key: 'download_path' } }))?.value
                                      || './downloads';
                                  const failedSource = await resolveRemotePath(path.join(dlRoot, torrent.name));
                                  await deleteUsenetSource({ clientType: clientConfig.type, clientRoot: dlRoot, sourcePath: failedSource, reason: 'failed' });
                              } catch (cleanupErr) {
                                  Logger.log(`[Cron] Failed-download cleanup skipped: ${getErrorMessage(cleanupErr)}`, 'debug');
                              }
                          }
                      }

                      // 2. Block the failed hash + release title and try the next release (or park
                      // STALLED after three tries) - shared with the importer's refusal of an
                      // unreadable archive (#240).
                      const req = await prisma.request.findUnique({ where: { id: match.id } });
                      if (req) {
                          const { requeueWithNextRelease } = await import('@/lib/requeue');
                          await requeueWithNextRelease(req as any, { title: torrent.name });
                      }
                      
                      const index = downloadingRequests.findIndex(r => r.id === match!.id);
                      if (index > -1) downloadingRequests.splice(index, 1);
                      continue;
                  }

                  if (parseFloat(torrent.progress) >= 100) {
                      Logger.log(`[Cron] Client download completed: ${torrent.name}. Triggering importer...`, 'info');
                      
                      const index = downloadingRequests.findIndex(r => r.id === match!.id);
                      if (index > -1) downloadingRequests.splice(index, 1);

                      await Importer.importRequest(match.id);
                  }
              }
          }
      }

      // #240 PR B: close the requests whose pack is sitting in the watched folder (IMPORTING) on
      // what the sweep actually imported, instead of announcing them when they were routed — and
      // re-check every request parked at NEEDS_REVIEW on the same pass (a review is a verdict about
      // a moment: the sweep behind it, or an import by another route, can land it afterwards). Own
      // lock so a slow cycle is never doubled up.
      try {
        if (await acquireLock('CRON_IMPORT_HANDOFF_RECONCILE', 55000)) {
          const { reconcileImportHandoffs } = await import('@/lib/import-handoff');
          const swept = await reconcileImportHandoffs();
          if (swept.completed > 0 || swept.review > 0) {
            Logger.log(`[Cron] Import handoff reconciled: ${swept.completed} completed (handoffs closed and reviews re-checked), ${swept.review} needs review, ${swept.waiting} still waiting on the sweep.`, 'info');
          }
        }
      } catch (e: unknown) {
        Logger.log(`[Cron] Import handoff reconciliation failed: ${getErrorMessage(e)}`, 'error');
      }

    } catch (error: unknown) {
      Logger.log(`[Cron] Download Checker Error: ${getErrorMessage(error)}`, 'error');
    } finally {
      downloadCheckerRunning = false;
    }
  }, 60000);
}