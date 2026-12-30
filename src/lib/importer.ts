// src/lib/importer.ts
import fs from 'fs-extra';
import path from 'path';
import { prisma } from '@/lib/db';
import { DownloadService } from './download-clients';
import { Logger } from './logger';
import { resolveRemotePath } from './utils/path-resolver'; 
import { SystemNotifier } from './notifications';
import { arrivalStamp } from './file-added';
import { detectManga } from './manga-detector';
import { isListImportSource } from './request-manga';
import { mangaVerdictKey } from './manga-verdict';
import AdmZip from 'adm-zip';
import { isSameIssue, extractIssueNumber, describeFilenameNumber, annualFlagAfterRunGuard } from '@/lib/utils/issue-parser';
import { issueNumberOf } from '@/lib/request-dedupe';
import { rowInRequestLane, laneLabel } from '@/lib/request-lane';
import { STOP_WORDS } from '@/lib/utils/search-terms';
import { COMIC_EXTENSIONS, COMIC_EXT_REGEX, IMAGE_EXT_REGEX } from '@/lib/utils/formats';
import { sanitizeFilename as sanitize } from '@/lib/utils/sanitize';
import { WATCHED_DIR, isInsideLibraryRoot } from '@/lib/utils/paths';
import { sharedFolder, sharedFolderReason } from '@/lib/series-folder';
import { ENGINE_URL, engineHeaders } from '@/lib/engine';
import { deleteUsenetSource } from '@/lib/utils/usenet-cleanup';
import { issueFileName, issuePaddingFromSetting, seriesFolderSegments, type NamingInput } from '@/lib/utils/naming';
import { ANNUAL_FILE_PATTERN, SPECIAL_FILE_PATTERN, filePatternForIssue, seriesTokenForIssue } from '@/lib/utils/file-pattern';
import { attachmentForFilename } from '@/lib/utils/attachment-name';
import { readZipEntryNames } from '@/lib/utils/archive-pages';
import { fixMagicNumberSync, signatureComicExt, SIGNATURE_BYTES } from '@/lib/utils/archive-signature';
import { resolveUniquePathSync } from '@/lib/utils/unique-path';
import { storedFolderProblem, storedFolderWriteProblem } from '@/lib/utils/stored-folder';
import { blockedReleases, requeueWithNextRelease } from '@/lib/requeue';
import { CLOSED_REQUEST_STATUSES } from '@/lib/request-guard';
import { dropPendingHandoff, newImportBatchId, recordImportHandoff, recordPendingHandoff, rekeyPendingHandoff, watchedRelativePath } from '@/lib/import-handoff';
import { getErrorMessage, errorCode } from '@/lib/utils/error';

// Engine nested-pack helper (list when destDir is omitted, extract when given). Returns null on any
// engine failure so callers fall back to the local AdmZip path — imports never break on a down engine.
async function engineNestedArchives(archivePath: string, destDir?: string): Promise<{ count: number, entries?: string[], files?: string[] } | null> {
    try {
        const res = await fetch(ENGINE_URL + '/api/importer/nested', {
            method: 'POST',
            headers: engineHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(destDir ? { path: archivePath, dest_dir: destDir } : { path: archivePath }),
        });
        if (!res.ok) return null;
        const data = await res.json();
        return typeof data?.count === 'number' ? data : null;
    } catch (e) {
        Logger.log(`[Importer] Engine nested-pack offload unavailable, using local AdmZip: ${getErrorMessage(e)}`, 'debug');
        return null;
    }
}

// The comic extension a file's first bytes say it has (RAR .cbr, ZIP .cbz, 7z .cb7), or null when
// they say none of those. Throws when the file can't be read; callers keep the extension's guess.
function readSignatureExtSync(filePath: string): string | null {
    const buffer = Buffer.alloc(SIGNATURE_BYTES);
    const fd = fs.openSync(filePath, 'r');
    try {
        const bytesRead = fs.readSync(fd, buffer, 0, SIGNATURE_BYTES, 0);
        return signatureComicExt(buffer.subarray(0, bytesRead));
    } finally {
        fs.closeSync(fd);
    }
}

// #240 follow-up: the one comic inside a wrapper (GetComics serves single issues as a .zip holding
// one .cbz), unpacked into `destDir` - engine first (RAR too, collision naming and magic fix
// included), then AdmZip for a ZIP. Returns the unpacked file, or null when it can't be had: the
// caller then hands the wrapper to the watched folder as before.
async function unwrapSingleComic(archivePath: string, destDir: string, isRar: boolean): Promise<string | null> {
    await fs.remove(destDir).catch(() => {}); // a retry starts from an empty folder
    await fs.ensureDir(destDir);
    const viaEngine = await engineNestedArchives(archivePath, destDir);
    if (viaEngine?.files?.length === 1) return viaEngine.files[0];
    if (isRar) return null; // no local RAR reader
    try {
        const comics = new AdmZip(archivePath).getEntries().filter(e => !e.isDirectory && COMIC_EXT_REGEX.test(e.entryName));
        if (comics.length !== 1) return null;
        const dest = path.join(destDir, path.basename(comics[0].entryName));
        fs.writeFileSync(dest, comics[0].getData());
        return fixMagicNumberSync(dest);
    } catch (e) {
        Logger.log(`[Importer] Couldn't read the one comic out of ${path.basename(archivePath)}: ${e instanceof Error ? e.message : String(e)}`, 'debug');
        return null;
    }
}

// Give a freshly imported series a real on-disk cover the instant the import lands, so the library
// and Discover ("Recently Added") grids don't show the OMNIBUS placeholder during the ~10-minute wait
// for the (delayed) METADATA_SYNC job whose resolve_cover is otherwise the only thing that writes a
// local cover. Mirrors the engine scanner's cover-backfill (scanner.rs §5C). Idempotent: an existing
// cover.* / folder.* file is reused, never overwritten. Returns the on-disk cover path, or null.
function ensureLocalCover(folder: string, archivePath: string): string | null {
    try {
        const existing = ['cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp', 'folder.jpg', 'Cover.jpg', 'Cover.png', 'folder.png'];
        for (const pc of existing) {
            const p = path.join(folder, pc);
            if (fs.existsSync(p)) return p;
        }

        // Only zip-based archives (CBR/RAR are converted to CBZ upstream before we reach here).
        if (!/\.(cbz|zip)$/i.test(archivePath)) return null;

        const zip = new AdmZip(archivePath);
        const first = zip.getEntries()
            .filter((e: any) => !e.isDirectory && !e.entryName.toLowerCase().includes('__macosx') && IMAGE_EXT_REGEX.test(e.entryName))
            // Natural sort so "10" sorts after "2" — the lowest-numbered page is the cover.
            .sort((a: any, b: any) => a.entryName.localeCompare(b.entryName, undefined, { numeric: true, sensitivity: 'base' }))[0];
        if (!first) return null;

        const srcExt = path.extname(first.entryName).toLowerCase();
        const outExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(srcExt) ? srcExt : '.jpg';
        const coverPath = path.join(folder, `cover${outExt}`);
        fs.writeFileSync(coverPath, first.getData());
        return coverPath;
    } catch (e) {
        Logger.log(`[Importer] Cover extraction failed for ${archivePath}: ${getErrorMessage(e)}`, 'warn');
        return null;
    }
}

// An import that can't run (no library, a Root Path the server can't use, a folder pattern that gives
// no folder) used to leave its request sitting at 100% with the reason only in the log (beta.008). The
// status is left alone so the next attempt still picks it up; the note says why, in Request Management.
async function noteImportBlocked(requestId: string, note: string): Promise<void> {
    try {
        await prisma.request.update({ where: { id: requestId }, data: { statusNote: note } });
    } catch { /* the note is a courtesy: never let it break the import's own bookkeeping */ }
}

// beta.022: an import that ran and failed. A client's download is imported again by the cron at every
// check while its request is DOWNLOADING, and each failure used to leave nothing on the request and
// send another "download failed" alert - its text the series' synopsis. Each failure now writes its
// reason as the request's note; the third in a row parks the request STALLED with retryCount 3 - out
// of the cron's import loop and its download retry, and counted by System Health - with one alert that
// says why. A download nothing imports again on its own (our own direct download, an admin's upload)
// is parked at its first failure: it would otherwise sit at DOWNLOADING with no one coming back to it.
export const IMPORT_FAILURE_LIMIT = 3;

type FailingRequest = {
    id: string;
    volumeId?: string | null;
    metadataSource?: string | null;
    activeDownloadName?: string | null;
    downloadLink?: string | null;
    imageUrl?: string | null;
    importFailures?: number | null;
    user?: { username?: string | null } | null;
};

// Whether the cron imports this request's download again on its own: a download client's job, which
// it checks every minute. Our own direct downloads and an admin's upload are imported once.
function importedAgainOnItsOwn(req: { downloadLink?: string | null }, opts?: { sourcePathOverride?: string }): boolean {
    return !!req.downloadLink && !req.downloadLink.startsWith('http') && !opts?.sourcePathOverride;
}

// What an import's error means, in words: a permission problem reached the log as a bare
// "EACCES: permission denied, mkdir ..." and the request not at all.
function importFailureReason(e: unknown): string {
    const err = e as { path?: unknown; dest?: unknown } | null;
    const target = typeof err?.dest === 'string' ? err.dest : typeof err?.path === 'string' ? err.path : null;
    const at = target ? ` (${target})` : '';
    switch (errorCode(e)) {
        case 'EACCES':
        case 'EPERM':
            return `permission denied${at}: the user Omnibus runs as can't write there. Give that user write access to the folder (in Docker, the user the container runs as).`;
        case 'EROFS': return `the folder is on a read-only file system${at}.`;
        case 'ENOSPC': return `the disk is full${at}.`;
        case 'EDQUOT': return `the disk quota is used up${at}.`;
        default: return getErrorMessage(e);
    }
}

async function recordImportFailure(req: FailingRequest, reason: string, importedAgain: boolean): Promise<void> {
    const failures = (req.importFailures ?? 0) + 1;
    const parked = !importedAgain || failures >= IMPORT_FAILURE_LIMIT;
    try {
        await prisma.request.update({
            where: { id: req.id },
            data: parked
                ? {
                    // The count is kept: Retry reads it as "the import stopped" and imports again.
                    status: 'STALLED', retryCount: 3, importFailures: failures,
                    statusNote: `${reason} The import was tried ${failures === 1 ? 'once' : `${failures} times`} and stopped: fix the cause, then use Retry.`,
                }
                : {
                    importFailures: failures,
                    statusNote: `${reason} (Import try ${failures} of ${IMPORT_FAILURE_LIMIT}: it is tried again at the next download check.)`,
                },
        });
    } catch (e) {
        Logger.log(`[Importer] Couldn't record the failed import of request ${req.id}: ${getErrorMessage(e)}`, 'warn');
    }
    if (!parked) return;
    try {
        const series = req.volumeId && req.volumeId !== '0'
            ? await prisma.series.findFirst({ where: { metadataId: req.volumeId, metadataSource: req.metadataSource || 'COMICVINE' } })
            : null;
        await SystemNotifier.sendAlert('download_failed', {
            title: req.activeDownloadName || series?.name || 'Unknown Comic',
            imageUrl: req.imageUrl,
            user: req.user?.username,
            description: reason,
            publisher: series?.publisher,
            year: series?.year?.toString(),
        });
    } catch (e) {
        Logger.log(`[Importer] Couldn't send the failed-import alert for request ${req.id}: ${getErrorMessage(e)}`, 'warn');
    }
}

// An import that lands starts the count over.
async function clearImportFailures(req: { id: string; importFailures?: number | null }): Promise<void> {
    if (!req.importFailures) return;
    try {
        await prisma.request.update({ where: { id: req.id }, data: { importFailures: 0 } });
    } catch { /* the count is a courtesy: the import itself landed */ }
}

// After a series folder moved from `from` to `to`, its issues' files are there too: each path under
// the old folder takes the new one.
async function repointSeriesFiles(seriesId: string, from: string, to: string): Promise<void> {
    const existingIssues = await prisma.issue.findMany({ where: { seriesId } });
    for (const issue of existingIssues) {
        if (issue.filePath && issue.filePath.startsWith(from)) {
            await prisma.issue.update({
                where: { id: issue.id },
                data: { filePath: issue.filePath.replace(from, to) }
            });
        }
    }
}

// A lane row that is not an annual: a Special's or a collected edition's book. An annual download
// may fill an annual lane's row; the run's downloads never take one of these.
function isNonAnnualLaneRow(row: { attachedVolumeId?: string | null; isAnnual?: boolean | null }): boolean {
    return !!row.attachedVolumeId && !row.isAnnual;
}

// 15D: the names of the attached volumes a held request's note names ("Batman '96 Annual #3"); none
// when they can't be read - the note then names the lane alone.
async function attachedVolumeNames(ids: (string | null | undefined)[]): Promise<Map<string, string | null>> {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (wanted.length === 0) return new Map();
    try {
        const volumes = await prisma.attachedVolume.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } });
        return new Map(volumes.map(v => [v.id, v.name]));
    } catch {
        return new Map();
    }
}

/** One of the series' attached volumes, as the importer files into it. */
type LaneVolume = { id: string; kind: string; name: string | null; metadataSource: string | null };
type LaneRow = { number: string; isAnnual?: boolean | null; attachedVolumeId?: string | null };

/**
 * 15D: the attached volume a download is filed in because its request asked for it - an annual volume's
 * issue, a Special's or a trade's book (request-lane.ts) - when the file says nothing against that; else
 * null, and the download is filed by what it says of itself, as before. Against it: a number other than
 * the request's; a ComicInfo issue id of one of the series' rows outside the lane; another Special, by
 * its id or its name; an Annual sign, for a Special's or a trade's book. An annual volume needs more - the
 * file must say it is an annual (an Annual sign, or a name that starts with the volume's own: the #203
 * name rule), since a plain "#3" is most likely the run's - and a row of its number to fill.
 */
function laneToFile(o: {
    volume: LaneVolume | null;
    request: { isAnnual?: boolean | null; attachedVolumeId?: string | null };
    requestedNum: string | null;
    issueNum: string;
    idRow: LaneRow | null;
    annualSign: boolean;
    specialId: string | null;
    names: string[];
    seriesName: string;
    rows: LaneRow[];
}): LaneVolume | null {
    const v = o.volume;
    if (!v || !o.requestedNum || !isSameIssue(o.requestedNum, o.issueNum)) return null;
    if (o.idRow && !rowInRequestLane(o.idRow, o.request)) return null;
    if (o.specialId && o.specialId !== v.id) return null;
    if (v.kind === 'ANNUAL') {
        const sign = o.annualSign || o.names.some(n => attachmentForFilename(n, o.seriesName, [v]) !== null);
        const row = o.rows.some(r => r.attachedVolumeId === v.id && isSameIssue(r.number, o.issueNum));
        return sign && row ? v : null;
    }
    return o.annualSign ? null : v;
}

// Whether a download's own ComicInfo issue id says it is a DIFFERENT issue than this row: both ids
// real, from the same provider, and not equal. Without ids on both sides nothing is proven.
function namesAnotherIssue(row: { metadataId?: string | null; metadataSource?: string | null }, embeddedIssueId: string | null, source: string | null | undefined): boolean {
    const own = row.metadataId;
    if (!embeddedIssueId || !own || own.startsWith('unmatched')) return false;
    return row.metadataSource === source && own !== embeddedIssueId;
}

export const Importer = {
  async importRequest(requestId: string, opts?: { sourcePathOverride?: string }) {
    // #240 follow-up: the comic out of a one-comic wrapper is unpacked into a scratch folder of our
    // own, which goes however the import ends - imported, refused, failed or thrown.
    const scratch: string[] = [];
    try {
      return await runImport(requestId, opts, scratch);
    } catch (e) {
      // beta.022: an error outside the import's own handling (a database write, a pack's routing) used
      // to go up to the caller - the cron's tick - and leave the request as it was. It is a failed
      // import like any other.
      Logger.log(`[Importer] Import Failed: ${getErrorMessage(e)}`, 'error');
      try {
        const req = await prisma.request.findUnique({ where: { id: requestId }, include: { user: true } });
        if (req) await recordImportFailure(req, `Downloaded, but the import failed: ${importFailureReason(e)}`, importedAgainOnItsOwn(req, opts));
      } catch { /* the failure is in the log; the request is read again at the next check */ }
      return false;
    } finally {
      for (const dir of scratch) await fs.remove(dir).catch(() => {});
    }
  }
};

async function runImport(requestId: string, opts: { sourcePathOverride?: string } | undefined, scratch: string[]) {
    const req = await prisma.request.findUnique({
        where: { id: requestId },
        include: { user: true } 
    });
    
    // Abort if the user cancelled the request while it was downloading. An IMPORTING request has
    // already been handed to the watched folder (#240 PR B) and is waiting on the sweep: importing
    // it again would look for a download that is gone and could fail a request that is fine.
    if (!req || req.status === 'COMPLETED' || req.status === 'IMPORTED' || req.status === 'IMPORTING' || req.status === 'CANCELLED') return false;

    Logger.log(`[Importer] Starting import for: ${req.activeDownloadName || requestId}`, 'info');
    Logger.log(`[Importer Debug] Resolving physical path for request [${requestId}]...`, 'debug');

    const settings = await prisma.systemSetting.findMany();
    const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
    const cvApiKey = config.cv_api_key;

    let sourcePath = "";
    let isFromClient = false;
    const downloadRoot = config.download_path || './downloads';
    const trackingHash = req.downloadLink && !req.downloadLink.startsWith('http') ? req.downloadLink : null;
    const importedAgain = importedAgainOnItsOwn(req, opts);
    const fail = (reason: string) => recordImportFailure(req, reason, importedAgain);

    // Issue #198: usenet downloads are COPIED into the library (the torrent seed-preservation
    // path), stranding the original in the client's category folder. When the toggle is on and
    // the source came from a tracked NZBGet/SAB item, the verified import deletes the original.
    // Only the tracked-client branch below fills these — the folder-search fallback can't prove
    // the source isn't a seeding torrent, so it never cleans up.
    const usenetDeleteAfterImport = config.usenet_delete_after_import === 'true';
    let sourceClientType: string | null = null;
    let sourceClientRoot: string | null = null;

    // Direct-to-request upload (2026-07-27): the admin handed us THE file for this request via
    // the gated-request "Upload File" button — no client/folder guessing, the exact path wins.
    // isFromClient stays false so the source is treated like a DDL temp (moved, never seeded).
    if (opts?.sourcePathOverride) {
        sourcePath = opts.sourcePathOverride;
        Logger.log(`[Importer] Using admin-uploaded file for request [${requestId}]: ${sourcePath}`, 'info');
    }

    if (!sourcePath && trackingHash) {
      try {
          const allActive = await DownloadService.getAllActiveDownloads();
          const downloadItem = allActive.find((t: any) => t.id === trackingHash || t.name === req.activeDownloadName);
          if (downloadItem) {
              isFromClient = true;
              
              // Fetch the specific client to check if it has a custom Local Path override
              const clientConfig = await prisma.downloadClient.findFirst({
                  where: { name: downloadItem.clientName }
              });
              
              const clientRoot = clientConfig?.localPath || downloadRoot;
              const rawPath = path.join(clientRoot, downloadItem.name);
              sourcePath = await resolveRemotePath(rawPath);
              sourceClientType = clientConfig?.type || null;
              sourceClientRoot = clientRoot;

              Logger.log(`[Importer Debug] Using client root path: ${clientRoot} for ${downloadItem.name}`, 'debug');
          } else {
              Logger.log("[Importer] Download not found in active client list. Falling back to folder search.", "warn");
          }
      } catch (e) {
          Logger.log(`[Importer] Failed to fetch client info: ${getErrorMessage(e)}`, "error");
      }
    }
    
    if (!sourcePath) {
      const rootRawPath = path.join(downloadRoot, req.activeDownloadName || "");
      const rootSourcePath = await resolveRemotePath(rootRawPath);
      
      const getComicsRawPath = path.join(downloadRoot, 'GetComics', req.activeDownloadName || "");
      const getComicsSourcePath = await resolveRemotePath(getComicsRawPath);

      if (fs.existsSync(rootSourcePath)) {
          sourcePath = rootSourcePath; 
          isFromClient = true; 
      } else if (fs.existsSync(getComicsSourcePath)) {
          sourcePath = getComicsSourcePath; 
          isFromClient = false; 
      } else {
          sourcePath = rootSourcePath; 
      }
    }

    await new Promise(r => setTimeout(r, 1000));

    if (!fs.existsSync(sourcePath)) {
        const extensions = COMIC_EXTENSIONS;
        for (const ext of extensions) {
            if (fs.existsSync(sourcePath + ext)) {
                sourcePath = sourcePath + ext;
                break;
            }
        }
    }

    if (!fs.existsSync(sourcePath)) {
      const parentDir = path.dirname(sourcePath);
      const isDriveOnline = fs.existsSync(parentDir) || fs.existsSync(downloadRoot);

      Logger.log(`[Importer] Source file not found at: ${sourcePath}. Check Path Mappings!`, "error");
      
      if (isDriveOnline) {
          const currentRetries = req.retryCount || 0;
          if (currentRetries > 20) { 
              Logger.log(`[Importer] Source file permanently missing for 20+ cycles. Marking request as STALLED.`, "warn");
              await prisma.request.update({
                  where: { id: req.id },
                  data: { status: 'STALLED', statusNote: `The downloaded file was never found at ${sourcePath} after 20 tries. Check the download client's path mappings.` }
              });
          } else {
              await prisma.request.update({
                  where: { id: req.id },
                  data: { retryCount: currentRetries + 1 }
              });
          }
      }
      return false;
    }

    if ((req.retryCount || 0) > 0) {
        await prisma.request.update({
            where: { id: req.id },
            data: { retryCount: 0 }
        });
    }

    // --- MAGIC NUMBER / FAKE EXTENSION FIXER (IN-MEMORY ONLY) ---
    // We only detect the true extension here to aid batch processing detection.
    // The actual file renaming is deferred until after the file has been copied/moved 
    // to its final destination to prevent breaking active torrent seeding.
    let inMemoryTrueExt = path.extname(sourcePath).toLowerCase();
    if (fs.existsSync(sourcePath) && !fs.statSync(sourcePath).isDirectory()) {
        try {
            // #276: a 7z counts too. Named .cbz, it was taken for a zip pack, its index couldn't be
            // read, and the download was refused as cut short (#240).
            inMemoryTrueExt = readSignatureExtSync(sourcePath) ?? inMemoryTrueExt;
        } catch (e) {
            Logger.log(`[Importer Debug] Failed to verify file signature for in-memory check: ${getErrorMessage(e)}`, 'warn');
        }
    }

    // --- BATCH DOWNLOAD DETECTION ---
    let actualSourceFile = sourcePath;
    let isBatchFolder = false;
    let isBatchArchive = false;
    let isRarContainer = false;
    let batchFiles: string[] = [];
    let nestedArchiveCount = 0;
    // #240: set when the archive can't be read at all - it is refused below, never imported.
    let unreadableReason: string | null = null;

    if (fs.statSync(sourcePath).isDirectory()) {
        async function getComicFilesInDir(dir: string) {
            let results: string[] = [];
            const items = await fs.promises.readdir(dir, { withFileTypes: true });
            for (const item of items) {
                const fullPath = path.join(dir, item.name);
                if (item.isDirectory()) {
                    results = results.concat(await getComicFilesInDir(fullPath));
                } else if (COMIC_EXT_REGEX.test(item.name)) {
                    results.push(fullPath);
                }
            }
            return results;
        }

        batchFiles = await getComicFilesInDir(sourcePath);

        if (batchFiles.length > 1) {
            isBatchFolder = true;
            Logger.log(`[Importer Debug] Detected multiple archives (${batchFiles.length}) in directory: ${sourcePath}`, 'debug');
        } else if (batchFiles.length === 1) {
            actualSourceFile = batchFiles[0];
            Logger.log(`[Importer] Extracted single archive from folder: ${path.basename(actualSourceFile)}`, "info");
        } else {
            Logger.log(`[Importer] No valid comic archive found inside folder: ${sourcePath}`, "error");
            await fail(`Downloaded "${req.activeDownloadName || path.basename(sourcePath)}", but its folder holds no comic file (.cbz, .cbr, .cb7, .zip, .rar, .epub): ${sourcePath}.`);
            return false;
        }
    }

    // Nested-pack inspection runs on the RESOLVED archive — the bare file, or the single archive
    // found inside a download client's job folder. SAB/qBit always deliver a folder, and this check
    // previously only ran on bare files, so a whole-run pack delivered by Usenet was NEVER split and
    // imported as one bogus "issue" (issue #174). RAR packs (the dominant scene container) are
    // engine-only: the engine lists/extracts via unrar; AdmZip cannot read them.
    if (!isBatchFolder) {
        let containerExt = inMemoryTrueExt;
        if (actualSourceFile !== sourcePath) {
            containerExt = path.extname(actualSourceFile).toLowerCase();
            try {
                containerExt = readSignatureExtSync(actualSourceFile) ?? containerExt;
            } catch (e) { /* keep the extension-derived guess */ }
        }
        const isZipContainer = containerExt === '.zip' || containerExt === '.cbz';
        isRarContainer = containerExt === '.cbr' || containerExt === '.rar';

        if (isZipContainer || isRarContainer) {
            // Engine-first: streams the central directory / unrar listing instead of loading a
            // multi-GB pack into the Node heap just to count its nested archives.
            const engineList = await engineNestedArchives(actualSourceFile);
            if (engineList) {
                if (engineList.count > 0) {
                    isBatchArchive = true;
                    nestedArchiveCount = engineList.count;
                    Logger.log(`[Importer Debug] Found ${nestedArchiveCount} nested archives inside ${path.basename(actualSourceFile)} (engine)`, 'debug');
                }
            } else if (isZipContainer) {
                // #240: the ZIP's own index (end record + central directory) - never the whole pack in
                // the Node heap. An index that can't be read means the archive can't be imported at
                // all; it used to be logged and then filed as ONE issue with 0 pages.
                try {
                    const comicFiles = (await readZipEntryNames(actualSourceFile))
                        .filter(name => !name.endsWith('/') && COMIC_EXT_REGEX.test(name));

                    if (comicFiles.length > 0) {
                        isBatchArchive = true;
                        nestedArchiveCount = comicFiles.length;
                        Logger.log(`[Importer Debug] Found ${nestedArchiveCount} nested archives inside ${path.basename(actualSourceFile)}`, 'debug');
                    }
                } catch(e) {
                    unreadableReason = getErrorMessage(e);
                }
            } else {
                Logger.log(`[Importer] Engine unavailable — cannot inspect ${path.basename(actualSourceFile)} (RAR) for nested archives; importing as a single file.`, 'debug');
            }
        }
    }

    // --- UNREADABLE ARCHIVE (#240) ---
    // Usually a download that was cut short. It is never imported: the release (its link and title)
    // is blocked and the request searches again - the same "try the next release" step the cron
    // takes when a client reports a failed download.
    if (unreadableReason) {
        const label = req.activeDownloadName || path.basename(actualSourceFile);
        Logger.log(`[Importer] Not importing "${label}": the archive can't be read (${unreadableReason}) - usually a download that was cut short.`, 'error');
        // An admin's upload is reported, never deleted or searched for on their behalf.
        if (opts?.sourcePathOverride) return false;
        // Our own direct-download temp file goes, so a folder search never picks it up again. A
        // client's file stays where it is: a torrent may be seeding it, and usenet cleanup (#198)
        // only ever follows a verified import.
        if (!isFromClient && !trackingHash) await fs.remove(sourcePath).catch(() => {});
        await requeueWithNextRelease(req as any, { title: req.activeDownloadName });
        return false;
    }

    // --- ONE COMIC IN A WRAPPER (#240 follow-up, conduit4731) ---
    // GetComics often serves a single issue as a .zip holding one .cbz. That is one comic, not a pack:
    // it is unpacked and imported straight into the request's own series, as a download folder holding
    // one archive already is (above). Handed to the watched folder it was matched by the file's own
    // name and year instead - "Action Comics #38 (2015)" against "Action Comics (2011)" landed in
    // /unmatched although the request knew its exact series. If it can't be unpacked, the watched
    // folder still takes it, as before.
    let unwrappedFrom: string | null = null;
    if (isBatchArchive && nestedArchiveCount === 1) {
        // One level, so nothing is left behind in the download folder once it is removed.
        const unwrapDir = path.join(downloadRoot, `.omnibus-unwrap-${requestId}`);
        scratch.push(unwrapDir);
        const unwrapped = await unwrapSingleComic(actualSourceFile, unwrapDir, isRarContainer);
        if (unwrapped) {
            Logger.log(`[Importer] "${path.basename(actualSourceFile)}" holds one comic - importing ${path.basename(unwrapped)} into the request's series.`, 'info');
            unwrappedFrom = actualSourceFile;
            actualSourceFile = unwrapped;
            inMemoryTrueExt = path.extname(unwrapped).toLowerCase();
            isBatchArchive = false;
        } else {
            Logger.log(`[Importer] Couldn't unpack the one comic in "${path.basename(actualSourceFile)}" - handing it to the watched folder instead.`, 'warn');
        }
    }

    // --- BATCH ROUTING EXECUTION ---
    if (isBatchFolder || isBatchArchive) {
        const totalItems = isBatchFolder ? batchFiles.length : nestedArchiveCount;
        Logger.log(`[Importer Debug] Detected batch payload. isBatchFolder: ${isBatchFolder}, isBatchArchive: ${isBatchArchive}. Total items: ${totalItems}`, 'debug');
        Logger.log(`[Importer] Batch download detected. Routing to WATCHED folder...`, 'info');
        
        const watchedDir = WATCHED_DIR;
        const packLabel = req.activeDownloadName || path.basename(actualSourceFile);
        try {
            await fs.ensureDir(watchedDir);
        } catch (e) {
            Logger.log(`[Importer] Can't route "${packLabel}": the watched folder ${watchedDir} can't be made (${getErrorMessage(e)}).`, 'error');
            await fail(`Downloaded "${packLabel}", a pack, but the watched folder it goes through (${watchedDir}) can't be made: ${importFailureReason(e)}`);
            return false;
        }
        let moveSuccessCount = 0;
        // The first file that couldn't be routed, for the note when none could.
        let firstRouteError: unknown = null;
        // The files this batch actually handed over, named relative to the watched folder
        // (#240 PR B): the engine stamps each one's outcome under exactly this key.
        const routedRelPaths: string[] = [];

        // The batch, and the requests it closes for, exist BEFORE its first file does (#240 review):
        // each row is written as its own file is routed, so a sweep starting mid-routing finds it.
        const batchId = newImportBatchId();
        // Every request this download was made for: the pack is shared, so the batch is closed for
        // all of them (and each one on its own issue, once the library can answer). Read once here
        // because the rows written during the routing need the ids — and again just before the
        // IMPORTING update, because a request can park on the link *while* the pack is being moved.
        const requestsOnTheLink = async () =>
            req.downloadLink && req.downloadLink !== "PENDING_MATCH"
                ? await prisma.request.findMany({
                    where: { downloadLink: req.downloadLink, status: { in: ['DOWNLOADING', 'IMPORTING'] } },
                    select: { id: true }
                })
                : [];
        const batchRequestIds = Array.from(new Set([requestId, ...(await requestsOnTheLink()).map(r => r.id)]));
        const handoffContext = {
            batchId,
            requestIds: batchRequestIds,
            volumeId: req.volumeId,
            metadataSource: req.metadataSource
        };

        if (isBatchFolder) {
            for (const file of batchFiles) {
                Logger.log(`[Importer Debug] Routing nested file to Watched: ${path.basename(file)}`, 'debug');
                // beta.023: a name already in the watched folder gets " (copy N)" - the one naming rule
                // (unique-path.ts). The timestamp prefix it got went into the file's name, where the
                // engine's parser read the leading number as part of the series name.
                let finalDest = resolveUniquePathSync(watchedDir, path.basename(file));
                // The row goes in BEFORE the file does (#240 review): a sweep that starts while the
                // pack is still being routed finds it and stamps it. The other order leaves the sweep
                // importing files whose row appears a moment later — and nothing ever settles it.
                const plannedRel = watchedRelativePath(watchedDir, finalDest);
                await recordPendingHandoff({ ...handoffContext, relativePath: plannedRel });
                try {
                    if (isFromClient || trackingHash) {
                        await fs.copy(file, finalDest, { overwrite: true });
                    } else {
                        await fs.move(file, finalDest, { overwrite: true });
                    }
                    
                    finalDest = fixMagicNumberSync(finalDest);
                    // A lying extension is corrected by a rename, so the row follows the name the
                    // engine will actually read.
                    const finalRel = watchedRelativePath(watchedDir, finalDest);
                    if (finalRel !== plannedRel) await rekeyPendingHandoff(batchId, plannedRel, finalRel);
                    routedRelPaths.push(finalRel);

                    moveSuccessCount++;
                } catch(err) {
                    // Nothing landed: withdraw the row rather than leave a PENDING one the sweep can
                    // never stamp (that is the "batch never reported back" verdict, over a file that
                    // was never handed over).
                    await dropPendingHandoff(batchId, plannedRel);
                    firstRouteError ??= err;
                    Logger.log(`[Importer Debug] Failed to route ${path.basename(file)} to Watched folder: ${getErrorMessage(err)}`, 'warn');
                }
            }
            if (!isFromClient && !trackingHash) {
                try { await fs.remove(sourcePath); } catch(e) {}
            }
        } else if (isBatchArchive) {
            // Engine-first: streams each nested archive straight to disk (collision naming +
            // magic-fix included) instead of buffering the whole pack through AdmZip.
            const engineExtract = await engineNestedArchives(actualSourceFile, watchedDir);
            if (engineExtract?.files) {
                moveSuccessCount = engineExtract.files.length;
                routedRelPaths.push(...engineExtract.files.map(f => watchedRelativePath(watchedDir, f)));
                // Known residual (#240 review): the engine names and writes these files itself, so
                // their rows can only follow the extraction. Closing it means the engine owning the
                // insert (it would need the batch context in the request), which is a change of its
                // own. Recorded as one bulk write so the batch is still fully handed over.
                await recordImportHandoff({ ...handoffContext, relativePaths: routedRelPaths });
                if (!isFromClient && !trackingHash) {
                    try { await fs.remove(sourcePath); } catch(e) {}
                }
            } else if (isRarContainer) {
                // No local fallback exists for RAR (AdmZip can't read it). Say what actually went
                // wrong — NOT a path-mapping/permissions red herring (issue #174) — and leave the
                // download in place so the next import cycle retries once the engine is back.
                Logger.log(`[Importer] Pack "${path.basename(actualSourceFile)}" downloaded but could not be split into issues (RAR extraction failed or engine unavailable). Leaving the download for the next import cycle.`, 'error');
                await fail(`Downloaded "${path.basename(actualSourceFile)}", a pack of ${nestedArchiveCount} comics, but it couldn't be split into issues: the engine couldn't extract the RAR (it may be down, or the archive damaged).`);
                return false;
            } else {
                try {
                    const zip = new AdmZip(actualSourceFile);
                    const entries = zip.getEntries();
                    for (const entry of entries) {
                        if (!entry.isDirectory && COMIC_EXT_REGEX.test(entry.entryName)) {
                            const fileName = path.basename(entry.entryName);
                            Logger.log(`[Importer Debug] Extracting nested archive from ZIP to Watched: ${fileName}`, 'debug');
                            // beta.023: " (copy N)" on a taken name, as the pack's folder above.
                            let finalDest = resolveUniquePathSync(watchedDir, fileName);
                            // Same rule as the folder path above: the row is in place before the file
                            // is, so a sweep that starts mid-extraction stamps it instead of importing
                            // a file whose row lands afterwards and is never settled.
                            const plannedRel = watchedRelativePath(watchedDir, finalDest);
                            await recordPendingHandoff({ ...handoffContext, relativePath: plannedRel });
                            try {
                                fs.writeFileSync(finalDest, entry.getData());

                                finalDest = fixMagicNumberSync(finalDest);
                                const finalRel = watchedRelativePath(watchedDir, finalDest);
                                if (finalRel !== plannedRel) await rekeyPendingHandoff(batchId, plannedRel, finalRel);
                                routedRelPaths.push(finalRel);

                                moveSuccessCount++;
                            } catch (writeErr: unknown) {
                                await dropPendingHandoff(batchId, plannedRel);
                                throw writeErr;
                            }
                        }
                    }
                    if (!isFromClient && !trackingHash) {
                        await fs.remove(sourcePath);
                    }
                } catch (err) {
                    // The batch did not make it: withdraw the rows of the files already written, so
                    // the requests are left to the download checker with nothing half-promised.
                    for (const rel of routedRelPaths) await dropPendingHandoff(batchId, rel);
                    Logger.log(`[Importer] Failed to extract batch archive: ${getErrorMessage(err)}`, 'error');
                    await fail(`Downloaded "${path.basename(actualSourceFile)}", a pack, but it couldn't be extracted into the watched folder: ${importFailureReason(err)}`);
                    return false;
                }
            }
        }

        // --- HANDOFF, NOT ARRIVAL (#240 PR B) ---
        // The pack is in the watched folder; that is all we know. The requests now wait at
        // IMPORTING until the sweep reports what each file became, and the reconciler in the cron
        // closes them: COMPLETED with the "available" alert only once the issue really is in the
        // library, NEEDS_REVIEW when the batch settled without it. Routing nothing is not a handoff
        // — leave the requests to the download checker rather than promise an import that is not
        // coming.
        if (moveSuccessCount === 0) {
            Logger.log(`[Importer] Batch of "${req.activeDownloadName || requestId}" routed 0 files — not handing anything to the watched folder.`, 'error');
            await fail(`Downloaded "${packLabel}", but none of its ${totalItems} comics could be moved into the watched folder (${watchedDir})${firstRouteError ? `: ${importFailureReason(firstRouteError)}` : '.'}`);
            return false;
        }

        // Read the link once more: a request that parked on it while the files were being moved is
        // not in the list taken at the start, and nothing else closes a parked request (#240 PR B) —
        // it would sit at DOWNLOADING, and for a torrent the cron's client loop could match the
        // finished torrent and route the pack a second time. They need no rows of their own: the
        // reconciler's joined-batch path waits on the newest batch on their link.
        const importingRequestIds = Array.from(new Set([
            ...batchRequestIds,
            ...(await requestsOnTheLink()).map(r => r.id)
        ]));

        await prisma.request.updateMany({
            where: { id: { in: importingRequestIds } },
            data: { status: 'IMPORTING', progress: 100, notified: false }
        });

        try {
            const { omnibusQueue } = await import('./queue');
            await omnibusQueue.add('WATCHED_FOLDER_SYNC', { type: 'WATCHED_FOLDER_SYNC' }, {
                jobId: batchId
            });
        } catch(e) {}

        Logger.log(`[Importer] Successfully routed ${moveSuccessCount} files to Watched folder. Batch ${batchId} handed off; ${importingRequestIds.length} request(s) stay IMPORTING until the sweep reports back.`, 'success');

        // CRITICAL: Only add trackingHash (Torrents) to the ignore list so DDLs can be re-downloaded later if needed!
        if (trackingHash) {
            try {
                const ignoredSetting = await prisma.systemSetting.findUnique({ where: { key: 'ignored_downloads' } });
                let ignored: string[] = [];
                if (ignoredSetting?.value) {
                    try { ignored = JSON.parse(ignoredSetting.value); } catch(e) {}
                }
                if (!ignored.includes(trackingHash)) {
                    ignored.push(trackingHash);
                    await prisma.systemSetting.upsert({
                        where: { key: 'ignored_downloads' },
                        update: { value: JSON.stringify(ignored) },
                        create: { key: 'ignored_downloads', value: JSON.stringify(ignored) }
                    });
                }
            } catch (ignoreErr) { }
        }

        // Issue #198: the whole batch is safely in the watched folder — delete the original job
        // from the usenet client's category folder. Partial routing keeps the source untouched so
        // the leftover files stay recoverable.
        const expectedBatchCount = isBatchFolder ? batchFiles.length : nestedArchiveCount;
        if (usenetDeleteAfterImport && sourceClientType && expectedBatchCount > 0 && moveSuccessCount >= expectedBatchCount) {
            await deleteUsenetSource({ clientType: sourceClientType, clientRoot: sourceClientRoot, sourcePath, reason: 'imported' });
        }

        await clearImportFailures(req);
        return true;
    }

    // --- DUAL PROVIDER METADATA FETCHING ---
    let series = await prisma.series.findFirst({ 
        where: { metadataId: req.volumeId, metadataSource: req.metadataSource || 'COMICVINE' } 
    });
    
    // Fetch missing Series record from ComicVine
    if (!series && cvApiKey && req.volumeId !== "0" && req.metadataSource !== 'METRON') {
        try {
            Logger.log(`[Importer] Fetching missing metadata for Volume ID: ${req.volumeId}`, 'info');
            const { cachedCvGet } = await import('./metadata/metadata-cache');
            const cvRes = await cachedCvGet(`https://comicvine.gamespot.com/api/volume/4050-${req.volumeId}/`, {
                params: { api_key: cvApiKey, format: 'json', field_list: 'id,publisher,name,start_year' },
                headers: { 'User-Agent': 'Omnibus/1.0' }
            });
            const data = cvRes.data.results;
            if (data) {
                // beta.040: the series' manga flag, decided from the same facts the request route used
                // (the provider's name, publisher and year, plus the file's ComicInfo) - before, it was
                // created without one, so a manga requested before its series existed filed as a comic.
                const year = parseInt(data.start_year) || 0;
                const prefetchManga = await detectManga({ name: data.name, publisher: { name: data.publisher?.name || '' }, year, verdictKey: mangaVerdictKey('COMICVINE', data.id) }, actualSourceFile);
                series = await prisma.series.create({
                    data: {
                        metadataId: data.id.toString(),
                        metadataSource: 'COMICVINE',
                        matchState: 'MATCHED',
                        name: data.name,
                        year,
                        publisher: data.publisher?.name || "Other",
                        isManga: prefetchManga,
                        isMangaSource: 'DETECTED', // beta.043: who set the flag
                        folderPath: "" 
                    }
                });
            }
        } catch (e) {
            Logger.log("[Importer] Metadata pre-fetch failed during import", "warn");
        }
    }

    // Fetch missing Series record from Metron
    if (!series && req.volumeId !== "0" && req.metadataSource === 'METRON') {
        try {
            Logger.log(`[Importer] Fetching missing metadata for Metron Series ID: ${req.volumeId}`, 'info');
            const { MetronProvider } = await import('./metadata/providers/metron');
            const metron = new MetronProvider({ pace: 'background' });
            const details = await metron.getSeriesDetails(req.volumeId);
            if (details) {
                // beta.040: the series' manga flag, as for ComicVine above.
                const prefetchManga = await detectManga({ name: details.name, publisher: { name: details.publisher || '' }, year: details.year || 0, verdictKey: mangaVerdictKey('METRON', details.sourceId) }, actualSourceFile);
                series = await prisma.series.create({
                    data: {
                        metadataId: details.sourceId,
                        metadataSource: 'METRON',
                        matchState: 'MATCHED',
                        name: details.name,
                        year: details.year || 0,
                        publisher: details.publisher || "Other",
                        isManga: prefetchManga,
                        isMangaSource: 'DETECTED', // beta.043: who set the flag
                        folderPath: "" 
                    }
                });
            }
        } catch (e) {
            Logger.log("[Importer] Metron metadata pre-fetch failed during import", "warn");
        }
    }

    let isManga = false;
    const cleanSeriesName = (req.activeDownloadName || path.basename(sourcePath))
        .replace(/\.[^/.]+$/, "") 
        // Added -? to strip negative signs so they don't pollute the series name
        .replace(/(?:#|issue\s*#?|vol(?:ume)?\s*\.?|v|ch(?:apter)?\s*\.?)\s*(-?\d+(?:\.\d+)?)/i, '') 
        .replace(/\[.*?\]/g, '') 
        .replace(/\(.*?\)/g, '') 
        .trim();

    if (series) {
        isManga = (series as any).isManga || false;
    } else if (isListImportSource(req.metadataSource)) {
        // beta.040: an AniList / MyAnimeList list import - everything on those lists is manga.
        isManga = true;
    } else {
        const seriesYearMatch = (req.activeDownloadName || path.basename(sourcePath)).match(/\((\d{4})\)/);
        const detectedYear = seriesYearMatch ? parseInt(seriesYearMatch[1]) : 0;
        isManga = await detectManga({ name: cleanSeriesName, publisher: { name: 'Other' }, year: detectedYear }, actualSourceFile);
    }

    // --- WRONG-DOWNLOAD GUARD (single-file imports only; batch payloads already returned above) ---
    // Automation can, on a broad/fallback indexer search, grab a file from the wrong series or issue (e.g.
    // an "X-Men: Outback #1" request that fell through to Prowlarr and pulled "X-Men 031"). Importing that
    // under the requested series silently fabricates a bogus issue and corrupts the Discover/request UI.
    // Refuse the import ONLY when BOTH signals agree it's wrong: the requested series' name words are absent
    // from the download AND its parsed issue isn't one this volume actually has. The double condition keeps
    // a legitimately new (not-yet-synced) issue of the CORRECT series importable.
    if (series?.id && req.volumeId && req.volumeId !== "0") {
        const downloadLabel = (req.activeDownloadName || path.basename(actualSourceFile) || "").toLowerCase();
        const seriesTokens = (series.name || "")
            .replace(/\b(19|20)\d{2}\b/g, ' ')
            .replace(/[^a-zA-Z0-9\s]/g, ' ')
            .toLowerCase()
            .split(/\s+/)
            .filter((t: string) => t.length > 2 && !STOP_WORDS.includes(t));
        const seriesNameMissing = seriesTokens.length > 0 && !seriesTokens.every((t: string) => downloadLabel.includes(t));

        if (seriesNameMissing) {
            const parsedIssue = extractIssueNumber(path.basename(actualSourceFile), series.name || undefined, { manga: isManga });
            const knownIssues = await prisma.issue.findMany({ where: { seriesId: series.id } });
            const issueInVolume = knownIssues.some((i: any) => isSameIssue(i.number, parsedIssue));

            if (knownIssues.length > 0 && !issueInVolume) {
                Logger.log(`[Importer] Aborting import: "${req.activeDownloadName}" does not match requested series "${series.name}" (series words missing and issue #${parsedIssue} not in this volume). Holding for manual review.`, 'warn');
                await prisma.request.update({
                    where: { id: req.id },
                    // beta.070: out of tries (the count was started over above): the retry job downloaded the same
                    // file again every few minutes, with an alert each time. A later search skips this release -
                    // not when a person picked the file: the request's own link and name aren't the file's.
                    data: {
                        status: 'STALLED', retryCount: 3,
                        ...(opts?.sourcePathOverride ? {} : { failedLinks: blockedReleases(req.failedLinks, req.downloadLink, req.activeDownloadName) }),
                        statusNote: `The downloaded file "${req.activeDownloadName}" doesn't match ${series.name}, so it wasn't imported. Grab the right release with Interactive Search.`,
                    }
                });
                await SystemNotifier.sendAlert('download_failed', {
                    title: series.name,
                    imageUrl: req.imageUrl ?? undefined,
                    user: req.user?.username,
                    email: req.user?.email,
                    description: `The downloaded file **${req.activeDownloadName}** doesn't appear to match **${series.name}**, so it was not imported. Please use Interactive Search to grab the correct release.`
                }).catch(() => {});
                return false;
            }
        }
    }

    const libraries = await prisma.library.findMany();
    let targetLibrary = null;

    if (series && series.libraryId) {
        targetLibrary = libraries.find(l => l.id === series.libraryId);
    }

    if (!targetLibrary) {
        if (isManga) {
            targetLibrary = libraries.find(l => l.isDefault && l.isManga) || libraries.find(l => l.isManga);
        }
        if (!targetLibrary) {
            targetLibrary = libraries.find(l => l.isDefault && !l.isManga) || libraries.find(l => !l.isManga) || libraries[0];
        }
    }

    Logger.log(`[Importer Debug] Library Resolution -> isManga: ${isManga}, Target Library: "${targetLibrary?.name}", Path: "${targetLibrary?.path}"`, 'debug');

    const libraryRoot = targetLibrary?.path;

    if (!libraryRoot) {
      Logger.log("[Importer] No Library Path found for this import! Please add a Library in Settings.", "error");
      await noteImportBlocked(req.id, 'Downloaded, but there is no library to import into. Add one in Settings → Library & Files.');
      return false;
    }

    // A Root Path saved before Settings checked it (a Windows path under Docker, a leading space, a
    // folder nothing is mounted at) used to surface only as a bare EACCES deep in the copy. Name the
    // library and the fix instead, and touch nothing (beta.018 follow-up).
    const rootProblem = storedFolderProblem(libraryRoot, { example: '/data/comics' });
    if (rootProblem) {
      Logger.log(`[Importer] Can't import into library "${targetLibrary.name || 'Unnamed'}": ${rootProblem} Fix its Root Path in Settings → Library & Files.`, "error");
      await noteImportBlocked(req.id, `Downloaded, but library "${targetLibrary.name || 'Unnamed'}" can't be used: ${rootProblem} Fix its Root Path in Settings → Library & Files.`);
      return false;
    }

    // beta.022: a Root Path that exists but can't be written to (the folder belongs to another user, a
    // volume mounted read-only) failed deep in the copy with a bare EACCES. Name it before anything moves.
    const writeProblem = storedFolderWriteProblem(libraryRoot);
    if (writeProblem) {
      Logger.log(`[Importer] Can't import into library "${targetLibrary.name || 'Unnamed'}": ${writeProblem}`, "error");
      await noteImportBlocked(req.id, `Downloaded, but library "${targetLibrary.name || 'Unnamed'}" can't be imported into: ${writeProblem}`);
      return false;
    }

    if (isManga && targetLibrary.isManga) {
        Logger.log(`[Importer] Auto-routed to Manga Library: ${targetLibrary.name}`, "info");
    }

    const folderPattern = config.folder_naming_pattern || "{Publisher}/{Series} ({Year})";
    const filePattern = config.file_naming_pattern || "{Series} #{Issue}";
    const mangaFilePattern = config.manga_file_naming_pattern || "{Series} Vol. {Issue}";

    // Read ComicInfo once before calculating the destination. Imprint is a series-level field, but
    // a new import may only have it in the archive; naming must use that value on the first move
    // and the later Series update below adopts it for future Standardize runs.
    let pageCount = 0;
    let xmlMeta: any = null;
    const isActualZip = inMemoryTrueExt === '.cbz' || inMemoryTrueExt === '.zip' || actualSourceFile.toLowerCase().match(/\.(cbz|zip|epub)$/i);
    if (isActualZip) {
        try {
            // Pages are counted after the move, from the archive's index (#240: this used to load the
            // whole file into the Node heap just to count its entries).
            const { parseComicInfo } = await import('./metadata-extractor');
            xmlMeta = await parseComicInfo(actualSourceFile);
        } catch(e) {}
    }

    const seriesYearFromMeta = series?.year || req.activeDownloadName?.match(/\((\d{4})\)/)?.[1] || "";
    const seriesNameFromMeta = series?.name || cleanSeriesName;
    const storedImprint = (series as any)?.imprint?.trim();
    const shouldAdoptImprint = !storedImprint && !(series as any)?.hasCustomMetadata && !!xmlMeta?.imprint;
    const imprintName = storedImprint || (shouldAdoptImprint ? xmlMeta.imprint : "");
    // Series Group is not supplied by ComicVine/Metron — the folder uses the value already stored on
    // the series record (set by a prior scan or a manual edit). A group found only in this file's
    // ComicInfo.xml is persisted to the series below so subsequent imports/renames pick it up.
    const seriesValues: NamingInput = {
        publisher: series?.publisher,
        series: seriesNameFromMeta,
        seriesYear: seriesYearFromMeta,
        universe: (series as any)?.universe,
        seriesGroup: (series as any)?.seriesGroup,
        imprint: imprintName,
    };
    const issuePadding = issuePaddingFromSetting(config.issue_number_padding);

    Logger.log(`[Importer Debug] Applying Folder Pattern: "${folderPattern}" | Variables -> Publisher: "${series?.publisher || ''}", Series: "${seriesNameFromMeta}", Year: "${seriesYearFromMeta}"`, 'debug');

    const folderParts = seriesFolderSegments(folderPattern, seriesValues);
    if (!folderParts) {
        Logger.log(`[Importer] The folder pattern "${folderPattern}" gives no folder inside the library for ${seriesNameFromMeta}. Check Settings > Library & Files.`, "error");
        await noteImportBlocked(req.id, `Downloaded, but the folder pattern "${folderPattern}" gives no folder for ${seriesNameFromMeta}. Check Settings → Library & Files.`);
        return false;
    }
    const idealDestFolder = path.join(libraryRoot, ...folderParts);

    let destFolder = "";
    // A stored folder that isn't strictly inside a library (a library root itself, or a folder
    // elsewhere on disk) is never this series' to move - the download goes to the pattern's folder.
    // beta.069: nor is one with other series' folders in it (a publisher's, for a comic loose in it).
    const libraryRoots = libraries.map(l => l.path);
    let storedFolderIsOurs = isInsideLibraryRoot(series?.folderPath, libraryRoots);
    if (series?.folderPath && storedFolderIsOurs && series.folderPath !== idealDestFolder && fs.existsSync(series.folderPath)) {
        const shared = await sharedFolder(series.folderPath, libraryRoots, [series.id]);
        if (shared) {
            Logger.log(`[Importer] "${series.folderPath}" stays where it is: ${sharedFolderReason(shared)}. ${series.name} is filed in ${idealDestFolder}.`, 'warn');
            storedFolderIsOurs = false;
        }
    }
    if (series?.folderPath && series.folderPath.trim() !== "" && storedFolderIsOurs) {
        if (series.folderPath !== idealDestFolder && fs.existsSync(series.folderPath)) {
            try {
                Logger.log(`[Importer] Standardizing folder to: ${idealDestFolder}`, "info");
                await fs.ensureDir(path.dirname(idealDestFolder));
                await fs.move(series.folderPath, idealDestFolder, { overwrite: false });
                
                await prisma.series.update({
                    where: { id: series.id },
                    data: { folderPath: idealDestFolder, libraryId: targetLibrary.id }
                });

                await repointSeriesFiles(series.id, series.folderPath, idealDestFolder);
                destFolder = idealDestFolder;
            } catch (moveErr) {
                // #286: where the folder really is decides. The move can work and a database write
                // after it fail; going back to the old path then re-created that folder beside the
                // moved one (a second folder). Moved: import there, and point the files there - the
                // series' own folderPath is written with the import below.
                if (!fs.existsSync(series.folderPath) && fs.existsSync(idealDestFolder)) {
                    Logger.log(`[Importer] The series folder moved to ${idealDestFolder}, but recording it failed (${getErrorMessage(moveErr)}) - importing there.`, 'warn');
                    destFolder = idealDestFolder;
                    await repointSeriesFiles(series.id, series.folderPath, idealDestFolder)
                        .catch(e => Logger.log(`[Importer] Couldn't point ${series.name}'s files at ${idealDestFolder}: ${getErrorMessage(e)} - the next library scan relinks them.`, 'warn'));
                } else {
                    Logger.log(`[Importer] Couldn't move the series folder to ${idealDestFolder} (${getErrorMessage(moveErr)}) - importing into ${series.folderPath}.`, 'warn');
                    destFolder = series.folderPath;
                }
            }
        } else if (series.folderPath !== idealDestFolder && !fs.existsSync(series.folderPath)) {
            destFolder = idealDestFolder;
        } else {
            destFolder = series.folderPath;
        }
    } else {
        destFolder = idealDestFolder;
    }

    Logger.log(`[Importer Debug] Evaluated Folder Pattern: Series="${seriesNameFromMeta}", Year="${seriesYearFromMeta}" -> Result: ${destFolder}`, 'debug');

    const rawFileName = path.basename(actualSourceFile);
    const ext = path.extname(rawFileName);
    // #291: the download is filed under ONE number - the file's own ComicInfo <Number>, else a
    // Special's (below), else the number its name carries, else the request's own (a name like
    // "Bellatrix.T03.2025.cbz" carries none), else "1" - and that number names the file too.
    // beta.037: a manga series' download is read in manga mode - "Kaiju No. 8 v01" is volume 1, not #8.
    // beta.055: and with its series' name, as a library scan reads it (scanner.rs), so digits that belong
    // to the title aren't its number: "Batman '66 Meets the Green Hornet (2014)" carries none, not #66.
    // Only a series row's own name - the fallback built from the download's name could hold its number.
    const named = describeFilenameNumber(rawFileName, series?.name || undefined, { manga: isManga });
    const nameNum = named.number;
    const requestedNum = issueNumberOf(req);
    const fallbackNum = nameNum || requestedNum || "1";
    Logger.log(`[Importer Debug] Extracted internal issue number as: ${nameNum ?? 'none'} from raw string: ${rawFileName}`, 'debug');

    // beta.037: a manga download whose name gives one chapter only ("Berserk c025", "Vol. 3 Ch. 25") and
    // whose ComicInfo gives no number is not a volume. Filed, it would read as the volume owned (or add a
    // stray row under the chapter's number): it waits for a person instead, not imported, and Request
    // Management's "Search again (skip this release)" looks for the volume. An admin's own upload is
    // filed as they chose.
    if (isManga && named.chapterOnly && !xmlMeta?.number && !opts?.sourcePathOverride) {
        const label = req.activeDownloadName || rawFileName;
        const want = requestedNum ? `Vol. ${requestedNum}` : 'a volume';
        const note = `The download "${label}" is a single chapter (Chapter ${nameNum}) by its name, not ${want}, so it wasn't imported. Use "Search again (skip this release)" to look for ${want}.`;
        Logger.log(`[Importer] ${rawFileName}: a single chapter (${nameNum}) by its name, not ${want} - holding request ${req.id} for review instead of filing it.`, 'warn');
        await prisma.request.update({ where: { id: req.id }, data: { status: 'NEEDS_REVIEW', statusNote: note } });
        await SystemNotifier.sendAlert('import_needs_review', {
            title: label,
            imageUrl: req.imageUrl ?? undefined,
            user: req.user?.username,
            email: req.user?.email,
            description: note,
            date: new Date().toLocaleString(),
        }).catch(() => {});
        return false;
    }

    const seriesRows = series?.id
        ? await prisma.issue.findMany({
            where: { seriesId: series.id },
            select: { number: true, isAnnual: true, releaseDate: true, attachedVolumeId: true, metadataId: true, metadataSource: true },
        }).catch(() => [] as Array<{ number: string; isAnnual: boolean; releaseDate: string | null; attachedVolumeId: string | null; metadataId: string | null; metadataSource: string | null }>)
        : [];
    const embeddedIssueId = xmlMeta?.metadataIssueId ? String(xmlMeta.metadataIssueId) : null;

    // #203 Phase 1: an imported annual lands under the Mylar-shaped name (engine parity:
    // renamer.rs / watched_sync.rs) so it reads correctly beside the main run from the first write.
    // #271: unless its only Annual sign is the <Format> and its ComicInfo id is the run's
    // same-number issue - then it is that run issue, and fills the run's row under the run's name.
    const isAnnualImport = annualFlagAfterRunGuard(
        { format: xmlMeta?.format, number: xmlMeta?.number, filename: rawFileName, source: xmlMeta?.metadataSource, issueId: embeddedIssueId },
        xmlMeta?.number || fallbackNum,
        seriesRows,
    );

    // #255: a Special is requested against its PARENT's volume under its own name (request-name.ts),
    // so the import lands in the parent — where its "#1" is not the run's #1. The download takes the
    // Special's pattern and its lane's row when the file's own ComicInfo carries the provider id of
    // one of the series' Special rows — whatever the names say: by now activeDownloadName is the
    // release's title, which needn't start with the Special's name ("Batman: Ark-M #1") — or else
    // when the release name (or the file's own) names the Special. Otherwise, the run.
    const specialLanes = series?.id && !isAnnualImport
        ? await prisma.attachedVolume.findMany({ where: { seriesId: series.id, kind: 'SPECIAL' }, select: { id: true, name: true, kind: true } })
            .catch(() => [] as Array<{ id: string; name: string | null; kind: string }>)
        : [];
    const specialIds = new Set(specialLanes.map(a => a.id));
    const specialById = embeddedIssueId
        ? seriesRows.find(r => r.attachedVolumeId && specialIds.has(r.attachedVolumeId)
            && r.metadataId === embeddedIssueId && r.metadataSource === xmlMeta.metadataSource) ?? null
        : null;
    const specialMatch = specialById
        ? { id: specialById.attachedVolumeId as string, kind: 'SPECIAL', number: specialById.number }
        : specialLanes.length > 0
            ? (attachmentForFilename(req.activeDownloadName || '', series?.name || '', specialLanes)
                ?? attachmentForFilename(rawFileName, series?.name || '', specialLanes))
            : null;
    const fileSpecialLane = specialMatch ? specialLanes.find(a => a.id === specialMatch.id) ?? null : null;
    const issueNum = xmlMeta?.number || specialMatch?.number || fallbackNum;
    if (!xmlMeta?.number && !specialMatch?.number && !nameNum && requestedNum) {
        Logger.log(`[Importer] ${rawFileName} carries no issue number of its own; filing it as the requested #${requestedNum}.`, 'info');
    }

    // 15D: the request's own lane, when it asked for one of the series' attached volumes - an annual
    // volume's issue, a Special's or a trade's book - is where the download goes, unless the file says
    // otherwise (laneToFile). Before, an annual filled the first annual of its number, a Special whose
    // release title didn't name it and a trade filled the run's issue of their number.
    const requestVolume = series?.id && req.attachedVolumeId
        ? (await prisma.attachedVolume.findMany({
            where: { id: { in: [req.attachedVolumeId] }, seriesId: series.id },
            select: { id: true, kind: true, name: true, metadataSource: true },
        }).catch(() => [] as LaneVolume[])).find(v => v.id === req.attachedVolumeId) ?? null
        : null;
    const idRow = embeddedIssueId
        ? seriesRows.find(r => r.metadataId === embeddedIssueId && r.metadataSource === xmlMeta?.metadataSource) ?? null
        : null;
    const laneVolume = laneToFile({
        volume: requestVolume, request: req, requestedNum, issueNum, idRow,
        annualSign: isAnnualImport, specialId: specialMatch?.id ?? null,
        names: [req.activeDownloadName || '', rawFileName], seriesName: series?.name || '', rows: seriesRows,
    });
    const annualLane = laneVolume?.kind === 'ANNUAL' ? laneVolume : null;
    const collectedLane = laneVolume?.kind === 'COLLECTED' ? laneVolume : null;
    const specialLane = laneVolume?.kind === 'SPECIAL' ? laneVolume : fileSpecialLane;
    const annualName = isAnnualImport || !!annualLane;

    // #243: {IssueYear} is THIS issue's year - its release date in the library (the year
    // Standardize writes), else the file's own ComicInfo <Year>, else the series year. A monitored
    // download already has its row (the monitor's placeholder), so look it up before naming -
    // same identity as the dedupe below: number + annual domain.
    let issueReleaseDate: string | null = null;
    if (series?.id) {
        const fileLane = specialLane ?? annualLane ?? collectedLane;
        issueReleaseDate = seriesRows.find(r => (fileLane
            ? r.attachedVolumeId === fileLane.id
            : ((r.isAnnual ?? false) === isAnnualImport) && !isNonAnnualLaneRow(r))
            && isSameIssue(r.number, issueNum))?.releaseDate ?? null;
    }
    // A trade's book is named the way Standardize names one (file-pattern.ts): the collected pattern, and
    // a local edition's own name for {Series}.
    const filePatToUse = collectedLane
        ? filePatternForIssue({ isCollected: true, filePattern, collectedFilePattern: config.collected_file_naming_pattern || null })
        : specialLane ? SPECIAL_FILE_PATTERN : annualName ? ANNUAL_FILE_PATTERN : (isManga ? mangaFilePattern : filePattern);
    const newFileName = issueFileName(filePatToUse, {
        ...seriesValues,
        ...(specialLane?.name?.trim() ? { series: specialLane.name.trim() } : {}),
        ...(collectedLane ? { series: seriesTokenForIssue({ isCollected: true, attachmentSource: collectedLane.metadataSource, attachmentName: collectedLane.name, seriesName: seriesNameFromMeta }) } : {}),
        issueNumber: issueNum,
        releaseDate: issueReleaseDate,
        comicInfoYear: xmlMeta?.issueYear,
        issueTitle: xmlMeta?.title,
        universe: xmlMeta?.universe,
        seriesGroup: xmlMeta?.seriesGroup || (series as any)?.seriesGroup,
    }, issuePadding) ?? sanitize(path.basename(rawFileName, ext));

    let fileName = `${newFileName}${ext}`;
    let finalPath = path.join(destFolder, fileName);
    
    Logger.log(`[Importer Debug] Evaluated File Pattern: Issue="${issueNum}" (padding ${issuePadding}) -> Result: ${fileName}`, 'debug');
    Logger.log(`[Importer Debug] Target move operation: [${actualSourceFile}] -> [${finalPath}]`, 'debug');

    try {
      // #295: the row this download fills is decided BEFORE anything is copied (#293's rule, on the
      // download path). Its number: the one the file is named by (#291).
      // #203: the annual domain is part of numbering identity, so "Annual #1" never pairs with the
      // plain #1 - signals: ComicInfo <Format> / <Number> shape / filename; #271: with the same run
      // guard as the naming above.
      const isAnnual = annualFlagAfterRunGuard(
          { format: xmlMeta?.format, number: xmlMeta?.number, filename: fileName, source: xmlMeta?.metadataSource, issueId: embeddedIssueId },
          issueNum,
          seriesRows,
      );
      const allSeriesIssues = series?.id ? await prisma.issue.findMany({ where: { seriesId: series.id } }) : [];
      // A Special's download fills its lane's own row; anything else never takes a Special's row
      // (#255). Not found: a new row, unbound, which the lane's name claim then binds. Nor a
      // collected edition's book: a run download is never "Vol. 1" of a trade. 15D: a download its
      // request's lane claims (laneToFile) fills that annual volume's or that trade's own row.
      const laneVolumeId = (annualLane ?? collectedLane)?.id;
      const sameNumberRow = laneVolumeId
          ? allSeriesIssues.find(i => i.attachedVolumeId === laneVolumeId && isSameIssue(i.number, issueNum))
          : specialLane
              ? allSeriesIssues.find(i => i.attachedVolumeId === specialLane.id && isSameIssue(i.number, issueNum))
              : allSeriesIssues.find(i => (((i as any).isAnnual ?? false) === isAnnual) && !isNonAnnualLaneRow(i) && isSameIssue(i.number, issueNum));
      // A trade's book with no row of its own in the series (an edition kept as its own series, a book
      // removed since) has nothing to fill: the run's issue of its number is not it. A person attaches it.
      if (collectedLane && !sameNumberRow) {
          const downloadAt = unwrappedFrom ?? actualSourceFile;
          const wanted = laneLabel(req, issueNum, collectedLane.name);
          const where = series?.name ?? 'the series';
          Logger.log(`[Importer] Not filing ${path.basename(downloadAt)}: ${wanted} has no entry in ${where} to file it under. The download stays where it is.`, 'warn');
          await prisma.request.update({
              where: { id: requestId },
              data: {
                  status: 'NEEDS_REVIEW',
                  statusNote: `${wanted} has no entry in ${where} to file this download under, so it wasn't filed: attach it in the Smart Matcher. It is still at ${downloadAt}.`,
              },
          });
          return false;
      }
      const rowFileOnDisk = !!sameNumberRow?.filePath && fs.existsSync(sameNumberRow.filePath);
      // Never orphan a file the library has: a row whose file is still on disk is filled by a
      // download that says it is ANOTHER issue (its ComicInfo id, same provider) only at the cost
      // of that file - left on disk with no row. The download gets a row of its own instead, and
      // the request waits for a person.
      const keptOtherFile = sameNumberRow && rowFileOnDisk && namesAnotherIssue(sameNumberRow, embeddedIssueId, xmlMeta?.metadataSource)
          ? sameNumberRow : null;
      // #295: any other download of an issue whose file is still on disk is a second copy - a stale
      // download folder, a duplicate request, a file that came in another way meanwhile (nothing in
      // Omnibus asks for an issue it has). The library's file wins: the download isn't copied or
      // moved anywhere and no row changes. Not imported, so an admin's upload falls back to the
      // watched folder, which parks it the same way.
      // Needs Review slice: when that file is the issue the request asked for (by its number and its
      // lane, as an import closes it; one that names no issue by what its download is), the request is
      // done - closed here, with a note that says where the download is and an alert that says the
      // issue was already there. It went to Needs Review, where the reconciler closed it a minute
      // later, its note wiped and its alert saying a pack had imported. A request for another issue
      // still waits for a person.
      if (sameNumberRow?.filePath && rowFileOnDisk && !keptOtherFile) {
          const downloadAt = unwrappedFrom ?? actualSourceFile;
          const where = series?.name ?? 'the series';
          const libraryFile = path.basename(sameNumberRow.filePath);
          const issueLabel = laneLabel(sameNumberRow, sameNumberRow.number, (annualLane ?? collectedLane ?? specialLane)?.name);
          Logger.log(`[Importer] Not filing ${path.basename(downloadAt)}: ${issueLabel} of ${where} already has a file (${sameNumberRow.filePath}). The download stays where it is.`, 'warn');
          const fulfils = !requestedNum || (isSameIssue(requestedNum, sameNumberRow.number) && rowInRequestLane(sameNumberRow, req));
          if (!fulfils) {
              await prisma.request.update({
                  where: { id: requestId },
                  data: {
                      status: 'NEEDS_REVIEW',
                      statusNote: `${issueLabel} already has a file in the library (${libraryFile}), so this download wasn't filed as a second copy. It is still at ${downloadAt}. The request is for ${laneLabel(req, requestedNum as string)}.`,
                  },
              });
              return false;
          }
          await prisma.request.update({
              where: { id: requestId },
              data: {
                  status: 'COMPLETED', progress: 100, notified: false,
                  statusNote: `${issueLabel} was already in the library (${libraryFile}), so this download wasn't filed as a second copy. It is still at ${downloadAt}.`,
              },
          });
          Logger.log(`[Importer] Request ${requestId} is COMPLETED: ${issueLabel} of ${where} was already in the library.`, 'info');
          await SystemNotifier.sendAlert('comic_available', {
              title: req.activeDownloadName || series?.name || 'Unknown Comic',
              imageUrl: req.imageUrl,
              user: req.user?.username,
              email: req.user?.email,
              description: `${issueLabel} of ${where} is already in your library and ready to read.`,
              publisher: series?.publisher,
              year: series?.year?.toString(),
              date: new Date().toLocaleString(),
          }).catch(() => {});
          return false;
      }

      await fs.ensureDir(destFolder);

      // beta.023: a file already at the name - not this issue's (that one returned above): left there
      // by hand, a file of another row, a copy no row links. Both are kept: the download is filed beside
      // it as " (copy N)" (the one naming rule, unique-path.ts) and linked, and the request waits for a
      // person to say which belongs. The download used to take a timestamp prefix and the request
      // closed as if nothing had happened, two files for one issue in the folder.
      let nameClash: string | null = null;
      const freePath = resolveUniquePathSync(destFolder, fileName);
      if (freePath !== finalPath) {
        nameClash = finalPath;
        finalPath = freePath;
        Logger.log(`[Importer] ${path.basename(nameClash)} is already in ${destFolder} and isn't this issue's file: filing the download beside it as ${path.basename(finalPath)}.`, 'warn');
      }
      
      let moveSuccess = false;
      let vanished = false;
      let lastLockError: unknown = null;
      for (let attempt = 1; attempt <= 5; attempt++) {
          try {
              if (!fs.existsSync(actualSourceFile)) {
                  Logger.log(`[Importer] Source file vanished before move: ${actualSourceFile}`, "error");
                  vanished = true;
                  break; 
              }

              if (isFromClient || trackingHash) {
                  Logger.log(`[Importer] Copying Torrent to Library (Preserving Seed): ${actualSourceFile} -> ${finalPath}`, "info");
                  await fs.copy(actualSourceFile, finalPath, { overwrite: true });
              } else {
                  Logger.log(`[Importer] Moving DDL to Library: ${actualSourceFile} -> ${finalPath}`, "info");
                  await fs.move(actualSourceFile, finalPath, { overwrite: true });
              }
              
              moveSuccess = true;
              break; 
          } catch (err) {
              // EPERM is a lock only on Windows (a file another program has open); on Linux it is a
              // permission refusal, and five tries 3 s apart changed nothing.
              const code = errorCode(err);
              if (code === 'ENOENT' || code === 'EBUSY' || (code === 'EPERM' && process.platform === 'win32')) {
                  lastLockError = err;
                  Logger.log(`[Importer] Network File Lock detected (Attempt ${attempt}/5). Retrying in 3s...`, "info");
                  await new Promise(r => setTimeout(r, 3000));
              } else {
                  throw err;
              }
          }
      }

      if (!moveSuccess) {
          throw new Error(vanished
              ? `the downloaded file disappeared before it could be moved into the library (${actualSourceFile})`
              : `the file stayed locked after 5 tries (${getErrorMessage(lastLockError)})`);
      }

      // #240 follow-up: the comic came out of a wrapper and is in the library now. Our own direct
      // download's wrapper goes with it (a plain download is moved, so it goes too); a download
      // client's stays where it is - a torrent may be seeding it.
      if (unwrappedFrom && !isFromClient && !trackingHash) {
          await fs.remove(unwrappedFrom).catch(() => {});
      }

      // Issue #198: verify the copy NOW, while finalPath still mirrors the source byte-for-byte
      // (conversion replaces it with a different-sized .cbz later). The actual delete waits until
      // the very end of the import — if any later step throws, the retry cycle still has its source.
      let usenetSourceVerified = false;
      if (usenetDeleteAfterImport && sourceClientType && (isFromClient || trackingHash)) {
          try {
              usenetSourceVerified = fs.statSync(finalPath).size === fs.statSync(actualSourceFile).size;
          } catch { usenetSourceVerified = false; }
      }

      finalPath = fixMagicNumberSync(finalPath);
      fileName = path.basename(finalPath);

      if (finalPath.toLowerCase().endsWith('.cbr') || finalPath.toLowerCase().endsWith('.rar') || finalPath.toLowerCase().endsWith('.cb7')) {
          const conversionEnabled = (await prisma.systemSetting.findUnique({ where: { key: 'cbr_conversion_enabled' } }))?.value !== 'false';
          if (conversionEnabled) {
              Logger.log(`[Import] CBR detected in library, converting to CBZ...`, 'info');
              const { convertCbrToCbz } = await import('./converter');
              const convertedPath = await convertCbrToCbz(finalPath);
              if (convertedPath) {
                  finalPath = convertedPath;
                  fileName = path.basename(finalPath);
              }
          } else {
              Logger.log(`[Import] CBR conversion disabled — keeping ${fileName} as-is (read natively via the engine).`, 'info');
          }
      }

      // Page count: every import is counted here, from the final file - a .cbz/.zip/.epub from its
      // index (never loaded whole), an unconverted .cbr/.rar/.cb7 via the engine's native listing - so
      // OPDS-PSE never advertises a fresh import as "0 pages" (an EPUB did until the next scan, beta.062).
      if (pageCount === 0 && /\.(cbz|zip|epub|cbr|rar|cb7)$/i.test(finalPath)) {
          const { countArchivePages, countArchivePagesViaEngine, isEngineCountable } = await import('./utils/archive-pages');
          pageCount = isEngineCountable(finalPath)
              ? await countArchivePagesViaEngine(finalPath)
              : await countArchivePages(finalPath);
      }

      if (series?.id) {
         const writersStr = xmlMeta?.writers?.length ? JSON.stringify(xmlMeta.writers) : null;
         const artistsStr = xmlMeta?.artists?.length ? JSON.stringify(xmlMeta.artists) : null;
         const charsStr = xmlMeta?.characters?.length ? JSON.stringify(xmlMeta.characters) : null;
         const coverArtistsStr = xmlMeta?.coverArtists?.length ? JSON.stringify(xmlMeta.coverArtists) : null;
         const coloristsStr = xmlMeta?.colorists?.length ? JSON.stringify(xmlMeta.colorists) : null;
         const letterersStr = xmlMeta?.letterers?.length ? JSON.stringify(xmlMeta.letterers) : null;
         const teamsStr = xmlMeta?.teams?.length ? JSON.stringify(xmlMeta.teams) : null;
         const locationsStr = xmlMeta?.locations?.length ? JSON.stringify(xmlMeta.locations) : null;
         const inkerStr = xmlMeta?.inker?.length ? JSON.stringify(xmlMeta.inker) : null;
         const editorStr = xmlMeta?.editor?.length ? JSON.stringify(xmlMeta.editor) : null;
         const translatorStr = xmlMeta?.translator?.length ? JSON.stringify(xmlMeta.translator) : null;
         const tagsStr = xmlMeta?.tags?.length ? JSON.stringify(xmlMeta.tags) : null;
         // #199 Call-3 Beta B: fill-blank per-issue remainder from the file's ComicInfo (typed
         // values pre-converted by the extractor; null = the file offered nothing).
         const restFill = {
             mainCharacterOrTeam: xmlMeta?.mainCharacterOrTeam ?? null,
             alternateSeries: xmlMeta?.alternateSeries ?? null,
             alternateNumber: xmlMeta?.alternateNumber ?? null,
             alternateCount: xmlMeta?.alternateCount ?? null,
             storyArcNumber: xmlMeta?.storyArcNumber ?? null,
             gtin: xmlMeta?.gtin ?? null,
             notes: xmlMeta?.notes ?? null,
             scanInformation: xmlMeta?.scanInformation ?? null,
             review: xmlMeta?.review ?? null,
             blackAndWhite: xmlMeta?.blackAndWhite ?? null,
             communityRating: xmlMeta?.communityRating ?? null,
         };

         // The row decided before the copy (above): the download's own row when it names another
         // issue, else the same-number row - whose file was gone, or which had none.
         const existingIssue = keptOtherFile ? undefined : sameNumberRow;
         const targetMetaId = xmlMeta?.metadataIssueId ? xmlMeta.metadataIssueId.toString() : `unmatched_${Math.random()}`;
         const targetMetaSource = xmlMeta?.metadataIssueId ? xmlMeta.metadataSource : 'LOCAL';
         const matchState = xmlMeta?.metadataIssueId ? 'MATCHED' : 'UNMATCHED';

         if (existingIssue) {
             await prisma.issue.update({
                 where: { id: existingIssue.id },
                 data: {
                     status: 'DOWNLOADED',
                     filePath: finalPath,
                     pageCount,
                     // #206 follow-up: filling a placeholder is an arrival (its createdAt is the
                     // skeleton's); replacing a file the row already had is not.
                     ...arrivalStamp(existingIssue),
                     name: existingIssue.name || xmlMeta?.title || null,
                     description: existingIssue.description || xmlMeta?.summary || null,
                     writers: existingIssue.writers && existingIssue.writers !== "[]" ? existingIssue.writers : writersStr,
                     artists: existingIssue.artists && existingIssue.artists !== "[]" ? existingIssue.artists : artistsStr,
                     characters: existingIssue.characters && existingIssue.characters !== "[]" ? existingIssue.characters : charsStr,
                     coverArtists: (existingIssue as any).coverArtists && (existingIssue as any).coverArtists !== "[]" ? (existingIssue as any).coverArtists : coverArtistsStr,
                     colorists: (existingIssue as any).colorists && (existingIssue as any).colorists !== "[]" ? (existingIssue as any).colorists : coloristsStr,
                     letterers: (existingIssue as any).letterers && (existingIssue as any).letterers !== "[]" ? (existingIssue as any).letterers : letterersStr,
                     teams: (existingIssue as any).teams && (existingIssue as any).teams !== "[]" ? (existingIssue as any).teams : teamsStr,
                     locations: (existingIssue as any).locations && (existingIssue as any).locations !== "[]" ? (existingIssue as any).locations : locationsStr,
                     inker: (existingIssue as any).inker && (existingIssue as any).inker !== "[]" ? (existingIssue as any).inker : inkerStr,
                     editor: (existingIssue as any).editor && (existingIssue as any).editor !== "[]" ? (existingIssue as any).editor : editorStr,
                     translator: (existingIssue as any).translator && (existingIssue as any).translator !== "[]" ? (existingIssue as any).translator : translatorStr,
                     tags: (existingIssue as any).tags && (existingIssue as any).tags !== "[]" ? (existingIssue as any).tags : tagsStr,
                     ...Object.fromEntries(Object.entries(restFill).map(([k, v]) => [k, (existingIssue as any)[k] ?? v])),
                     metadataId: existingIssue.metadataId?.startsWith('unmatched') ? targetMetaId : existingIssue.metadataId,
                     metadataSource: existingIssue.metadataSource === 'LOCAL' ? targetMetaSource : existingIssue.metadataSource,
                     matchState: existingIssue.matchState === 'UNMATCHED' ? matchState : existingIssue.matchState
                 }
             });
         } else {
             await prisma.issue.create({
                 data: {
                     seriesId: series.id, 
                     metadataId: targetMetaId,
                     metadataSource: targetMetaSource,
                     matchState: matchState,
                     number: issueNum,
                     isAnnual,
                     status: 'DOWNLOADED',
                     filePath: finalPath,
                     pageCount,
                     ...arrivalStamp(null),
                     name: xmlMeta?.title || null,
                     description: xmlMeta?.summary || null,
                     writers: writersStr,
                     artists: artistsStr,
                     characters: charsStr,
                     coverArtists: coverArtistsStr,
                     colorists: coloristsStr,
                     letterers: letterersStr,
                     teams: teamsStr,
                     locations: locationsStr,
                     inker: inkerStr,
                     editor: editorStr,
                     translator: translatorStr,
                     tags: tagsStr,
                     ...restFill
                 } as any
             });
         }

         try {
             await prisma.series.update({
                 where: { id: series.id },
                 data: {
                     folderPath: destFolder,
                     libraryId: targetLibrary.id,
                     // Capture a Series Group embedded in the file's ComicInfo.xml so future
                     // imports/renames can place this series under its umbrella folder. Only
                     // fills a blank — never clobbers an existing (e.g. manually set) group.
                     ...((xmlMeta?.seriesGroup && !(series as any).seriesGroup) ? { seriesGroup: xmlMeta.seriesGroup } : {}),
                     // Imprint follows the same fill-blank rule, while a curated series remains
                     // authoritative when ComicInfo from a new download disagrees.
                     ...(shouldAdoptImprint ? { imprint: imprintName } : {})
                 }
             });
         } catch (e) { }

         // Immediate local cover — don't wait for the delayed metadata sync (or depend on the server
         // being able to proxy a remote provider URL) to have a real cover in the grids. A custom
         // cover is respected; the later provider sync upgrades this to the official cover art.
         if (!(series as any).hasCustomCover) {
             const coverFile = ensureLocalCover(destFolder, finalPath);
             if (coverFile) {
                 try {
                     await prisma.series.update({
                         where: { id: series.id },
                         data: { coverUrl: `/api/library/cover?path=${encodeURIComponent(coverFile)}` }
                     });
                 } catch (e) { }
             }
         }
      }

      try {
          if (req.volumeId !== "0" && series?.id) {
              Logger.log("[Importer] Queuing deduplicated metadata sync...", "info");
              const { omnibusQueue } = await import('./queue');
              
              // 10-minute rolling window: a batch download of many issues of the SAME series collapses
              // (via the bucketed jobId) into ONE sync instead of one per import — cutting redundant
              // full-series provider fetches. The matching delay lets the batch finish before it runs.
              const SYNC_DEDUP_WINDOW_MS = 600000;
              const timeWindow = Math.floor(Date.now() / SYNC_DEDUP_WINDOW_MS);

              await omnibusQueue.add('METADATA_SYNC', {
                  type: 'METADATA_SYNC',
                  seriesIds: [series.id]
              }, {
                  jobId: `METADATA_SYNC_MATCH_${series.id}_${timeWindow}`,
                  delay: SYNC_DEDUP_WINDOW_MS,
                  removeOnComplete: true,
                  removeOnFail: true
              });
          }
      } catch (syncErr) {
          Logger.log(`[Importer] Metadata sync queue failed: ${getErrorMessage(syncErr)}`, "warn");
      }

      // 15D: the lane of the row the file went to - the same-number row it filled, else the new one
      // (a Special's, which its lane's name claim binds, is its lane's). Unused when keptOtherFile.
      const filed = sameNumberRow
          ? { isAnnual: sameNumberRow.isAnnual, attachedVolumeId: sameNumberRow.attachedVolumeId }
          : { isAnnual, attachedVolumeId: specialLane?.id ?? null };

      // Safely clear the queue for anything sharing the link (Except missing match placeholders)
        if (keptOtherFile) {
            // Not done: what came down is another issue by its own ComicInfo. A person decides.
            Logger.log(`[Importer] ${fileName} names a different issue than #${keptOtherFile.number} already in the library - added as its own entry, the existing file kept.`, "warn");
            await prisma.request.update({
                where: { id: requestId },
                data: {
                    status: 'NEEDS_REVIEW',
                    statusNote: `The download's ComicInfo names a different issue than the #${keptOtherFile.number} already in the library, so it was added as its own entry and that issue's file was kept. Check which one belongs: ${fileName}.`,
                    // beta.023: the issue is in the library, so nothing automatic may close this.
                    reviewHeld: true,
                },
            });
        } else {
            // #291: what shares this download's link shared the download, but only a request for
            // the issue it turned out to be is done (or one that names no number). A request for
            // another number waits for a person: its issue is still missing.
            // 15D: and only in the lane it asked for (request-lane.ts) - a request for Annual #3 isn't
            // done by the run's #3, nor the run's by an annual. A request with no lane: its number.
            const onLink = req.downloadLink && req.downloadLink !== "PENDING_MATCH"
                ? await prisma.request.findMany({ where: { downloadLink: req.downloadLink, status: 'DOWNLOADING' }, include: { user: true } })
                : [];
            // beta.070: and the request the import is for, wherever it stood. "Link to request" and an upload
            // import for one that is Not Found, Stalled or a manual download, and only Downloading ones closed:
            // the comic was filed and its request stayed open. Not one closed while this ran.
            let sharing = onLink;
            if (!onLink.some(r => r.id === req.id)) {
                const now = await prisma.request.findUnique({ where: { id: req.id }, select: { status: true } });
                if (now && !CLOSED_REQUEST_STATUSES.includes(now.status)) sharing = [req, ...onLink];
            }
            let volumeNames: Map<string, string | null> | null = null;
            // beta.023: the file is filed and linked, but beside another of the same name: a person says
            // which one belongs, and nothing automatic closes the request meanwhile (reviewHeld).
            const clashNote = nameClash
                ? `"${path.basename(nameClash)}" was already in the series folder and isn't linked to this issue, so the download was filed beside it as "${fileName}" and linked to the issue. Both are in ${destFolder}: check which one belongs.`
                : null;
            for (const r of sharing) {
                const asked = issueNumberOf(r);
                if (!asked || (isSameIssue(asked, issueNum) && rowInRequestLane(filed, r))) {
                    if (clashNote) {
                        await prisma.request.update({ where: { id: r.id }, data: { status: 'NEEDS_REVIEW', statusNote: clashNote, reviewHeld: true } });
                        await SystemNotifier.sendAlert('import_needs_review', {
                            title: r.activeDownloadName || series?.name || 'Unknown Comic',
                            imageUrl: r.imageUrl,
                            user: r.user?.username,
                            email: r.user?.email,
                            description: clashNote,
                            date: new Date().toLocaleString(),
                        }).catch(() => {});
                        continue;
                    }
                    await prisma.request.update({ where: { id: r.id }, data: { status: 'COMPLETED', progress: 100, notified: false } });
                    continue;
                }
                volumeNames ??= await attachedVolumeNames([filed.attachedVolumeId, ...sharing.map(x => x.attachedVolumeId)]);
                const got = laneLabel(filed, issueNum, volumeNames.get(filed.attachedVolumeId ?? ''));
                const want = laneLabel(r, asked, volumeNames.get(r.attachedVolumeId ?? ''));
                const note = `The download was ${got}, not the ${want} this request asked for, so it was filed as ${got} (${fileName}) and ${want} is still missing.`;
                Logger.log(`[Importer] ${fileName}: the download was ${got}, but request ${r.id} asked for ${want} - holding it for review.`, 'warn');
                await prisma.request.update({ where: { id: r.id }, data: { status: 'NEEDS_REVIEW', statusNote: note } });
                await SystemNotifier.sendAlert('import_needs_review', {
                    title: r.activeDownloadName || `Issue #${asked}`,
                    imageUrl: r.imageUrl,
                    user: r.user?.username,
                    email: r.user?.email,
                    description: note,
                    date: new Date().toLocaleString(),
                }).catch(() => {});
            }
        }

      // CRITICAL: Only add trackingHash (Torrents) to the ignore list so DDLs can be re-downloaded later if needed!
      if (trackingHash) {
          try {
              const ignoredSetting = await prisma.systemSetting.findUnique({ where: { key: 'ignored_downloads' } });
              let ignored: string[] = [];
              if (ignoredSetting?.value) {
                  try { ignored = JSON.parse(ignoredSetting.value); } catch(e) {}
              }
              if (!ignored.includes(trackingHash)) {
                  ignored.push(trackingHash);
                  await prisma.systemSetting.upsert({
                      where: { key: 'ignored_downloads' },
                      update: { value: JSON.stringify(ignored) },
                      create: { key: 'ignored_downloads', value: JSON.stringify(ignored) }
                  });
              }
          } catch (ignoreErr) { }
      }

      // A request held for review (#291, 15D) isn't "available" either. beta.022: the alert goes when the
      // issue lands. It used to be held while the same user had any other request open in the volume -
      // and nothing sent it later, so one stuck request muted the volume's alerts for good.
      // beta.023: nor one filed beside a file of the same name: its review alert went above.
      const shouldNotify = !keptOtherFile && !nameClash && (!requestedNum || (isSameIssue(requestedNum, issueNum) && rowInRequestLane(filed, req)));

      if (shouldNotify) {
          // --- UPDATED: USING UNIFIED SYSTEM NOTIFIER ---
          await SystemNotifier.sendAlert('comic_available', {
              title: req.activeDownloadName || series?.name || "Unknown Comic",
              imageUrl: req.imageUrl,
              user: req.user?.username,
              email: req.user?.email,
              description: series?.description,
              publisher: series?.publisher,
              year: series?.year?.toString(),
              date: new Date().toLocaleString()
          });
      }

      // Issue #198: import fully landed (file, DB rows, request status) — now the original usenet
      // download is safe to delete.
      if (usenetSourceVerified) {
          await deleteUsenetSource({ clientType: sourceClientType, clientRoot: sourceClientRoot, sourcePath, reason: 'imported' });
      }

      await clearImportFailures(req);
      Logger.log(`[Importer] Successfully imported to: ${destFolder}`, "success");
      return true;

    } catch (e) {
      Logger.log(`[Importer] Import Failed: ${getErrorMessage(e)}`, "error");
      await fail(`Downloaded, but the import failed: ${importFailureReason(e)}`);
      return false;
    }
}
