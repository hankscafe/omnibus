// src/app/api/library/match-series/route.ts
import { revalidatePath, revalidateTag } from 'next/cache';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { detectManga } from '@/lib/manga-detector';
import { DiscordNotifier } from '@/lib/discord';
import { getErrorMessage } from '@/lib/utils/error';
import { Logger } from '@/lib/logger'; 
import { MetronProvider } from '@/lib/metadata/providers/metron';
import { AuditLogger } from '@/lib/audit-logger';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { getServerSession } from 'next-auth/next';
import { omnibusQueue } from '@/lib/queue';
import { describeIssueFromFilename, normalizeFractionNumbers, isSameIssue } from '@/lib/utils/issue-parser';
import { closeRequestsFulfilledBySeries } from '@/lib/request-fulfilment';
import { COMIC_EXTENSIONS } from '@/lib/utils/formats';
import { sanitizeFilename } from '@/lib/utils/sanitize';
import { UNMATCHED_DIR, CONFIG_DIR, isPathWithinRoots, serverPathProblem } from '@/lib/utils/paths';
import { sharedFolder, sharedFolderReason } from '@/lib/series-folder';
import { safeRelocateFolder, moveFileSafe, ensureLibraryDir } from '@/lib/utils/safe-fs';
import { comicInfoDefaultsUpdateFragment } from '@/lib/utils/comicinfo-fields';
import { countArchivePages } from '@/lib/utils/archive-pages';
import { carriedStamp } from '@/lib/file-added';
import { cachedCvGet } from '@/lib/metadata/metadata-cache';
import { findLocalCoverBasename } from '@/lib/utils/cover-plan';
import { parseComicVineCredits } from '@/lib/utils';
import { folderOwner, suggestFreeFolderName, attachAsCollected } from '@/lib/match-collision';
import { issueFileName, issuePaddingFromSetting, issueTitleForName, seriesFolderSegments, type NamingInput } from '@/lib/utils/naming';
import { ANNUAL_FILE_PATTERN } from '@/lib/utils/file-pattern';
import { correctedComicExt, SIGNATURE_BYTES } from '@/lib/utils/archive-signature';
import type { MatchSeriesFailure, MatchSeriesOk } from '@/types/api/smart-match';
import { mergedMangaType } from '@/lib/manga-type';
import { mergedMangaLink } from '@/lib/manga-link';
import { mangaVerdictKey } from '@/lib/manga-verdict';

// One place on disk however it's spelled (slash form, a trailing separator, case), the way this
// route compares paths elsewhere.
const samePlace = (a: string, b: string): boolean =>
    path.normalize(a).replace(/[\\/]+$/, '').toLowerCase() === path.normalize(b).replace(/[\\/]+$/, '').toLowerCase();

// #199 round 4 Beta B: only non-empty credit groups become columns (never write a literal '[]' —
// issue #179), stringified to the Issue JSON-array convention.
const creditColumns = (groups: Record<string, string[] | undefined>): Record<string, string> =>
    Object.fromEntries(
        Object.entries(groups)
            .filter(([, v]) => Array.isArray(v) && v.length > 0)
            .map(([k, v]) => [k, JSON.stringify(v)])
    );

// #199 round 4 Beta B: the lock-pairs-with-credits rule. An admin-titled issue gets locked so
// syncs can't overwrite the title — but a row-level lock also excludes the issue from credit
// enrichment, so the credits must land IN THE SAME WRITE. Returns the credit columns on success
// (possibly {} when the provider genuinely has none — locking is then harmless), or null when the
// fetch failed — the caller then writes the title WITHOUT the lock rather than starving the issue.
async function fetchIssueCreditsForImport(provider: string, issueMetaId: string): Promise<Record<string, string> | null> {
    try {
        if (provider === 'METRON') {
            const detail = await new MetronProvider().getIssueDetails(issueMetaId);
            return creditColumns({
                writers: detail.writers, artists: detail.artists, coverArtists: detail.coverArtists,
                colorists: detail.colorists, letterers: detail.letterers, inker: detail.inker,
                editor: detail.editor, translator: detail.translator, characters: detail.characters,
                teams: detail.teams, locations: detail.locations, storyArcs: detail.storyArcs,
            });
        }
        const setting = await prisma.systemSetting.findUnique({ where: { key: 'cv_api_key' } });
        if (!setting?.value || setting.value === '********') return null;
        const res = await cachedCvGet(`https://comicvine.gamespot.com/api/issue/4000-${issueMetaId}/`, {
            params: {
                api_key: setting.value, format: 'json',
                field_list: 'person_credits,character_credits,team_credits,location_credits,story_arc_credits,concepts',
            },
        });
        const d = res.data?.results;
        if (!d) return null;
        const p = parseComicVineCredits(d.person_credits, d.character_credits, d.concepts, d.story_arc_credits, d.team_credits, d.location_credits);
        return creditColumns({
            writers: p.writers, artists: p.artists, coverArtists: p.coverArtists, colorists: p.colorists,
            letterers: p.letterers, inker: p.inkers, editor: p.editors, translator: p.translators,
            characters: p.characters, teams: p.teams, locations: p.locations, storyArcs: p.storyArcs,
        });
    } catch (e) {
        Logger.log(`[Match Series] Issue-credit fetch failed for ${provider} ${issueMetaId}: ${getErrorMessage(e)} — the title will be written unlocked.`, 'warn');
        return null;
    }
}

export async function POST(request: Request) {
  try {
    // Smart Matcher: provider re-match, folder relocate/merge, file renames, DB mutation, job enqueues.
    // Middleware only role-gates /api/admin/*, so enforce admin here before any destructive work.
    const session = await getServerSession(await getAuthOptions());
    if (session?.user?.role !== 'ADMIN') return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
    const req = (await request.json()) as any;
    const { oldFolderPath, cvId, metadataId, metadataSource, name, year, publisher, exactIssueId, exactIssueNumber,
            universe, seriesGroup, imprint, description, lockMetadata, writeToFile, coverImageBase64, issueCoverImageBase64, issueCoverEmbed,
            dataMode, issueTitle } = req;

    const targetMetaId = metadataId ? metadataId.toString() : (cvId ? cvId.toString() : null);
    const targetSource = metadataSource || 'COMICVINE';

    if (!oldFolderPath || !targetMetaId) {
        return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    // 15C: the open requests the admin ticked in the Smart Matcher's picker close with the match, in
    // their name (request-fulfilment.ts checks each is still open). Ids alone, once each.
    const requestIds: string[] = Array.isArray(req.requestIds)
        ? [...new Set((req.requestIds as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0))]
        : [];
    const closeRequests = (seriesId: string): Promise<number> => requestIds.length > 0
        ? closeRequestsFulfilledBySeries(seriesId, { ids: requestIds, by: session?.user?.name || 'an admin', metadataSource: targetSource, volumeId: targetMetaId })
        : closeRequestsFulfilledBySeries(seriesId);

    Logger.log(`[Match Series Debug] Starting manual match. ID: ${targetMetaId} | Source: ${targetSource} | Path: ${oldFolderPath}`, 'debug');

    const libraries = await prisma.library.findMany();
    const unmatchedDir = UNMATCHED_DIR;

    // Separator-safe containment so a sibling-prefix path can't pass (consistency with cover/reader routes).
    if (!isPathWithinRoots(oldFolderPath, [...libraries.map(l => l.path), unmatchedDir])) {
        return NextResponse.json({ error: "Unauthorized path access" }, { status: 403 });
    }
    if (!fs.existsSync(oldFolderPath)) return NextResponse.json({ error: "File/Folder not found." }, { status: 404 });

    let realPublisher = publisher && publisher !== 'Unknown' && publisher !== 'Other' ? publisher : '';
    let realName = name && name !== 'Unknown Series' ? name : '';
    let realYear = year ? parseInt(year) : 0;
    let imageUrl = null;
    let status = 'Ongoing'; 
    
    try {
        if (targetSource === 'METRON') {
            Logger.log(`[Match Series Debug] Routing API request to Metron.Cloud for Series ID: ${targetMetaId}...`, 'debug');
            const metron = new MetronProvider();
            const details = await metron.getSeriesDetails(targetMetaId);
            if (details) {
                Logger.log(`[Match Series Debug] Metron Fetch Success: Found "${details.name}" (${details.year})`, 'debug');
                if (!realPublisher) realPublisher = details.publisher;
                if (!realName) realName = details.name;
                if (!realYear) realYear = details.year;
                imageUrl = details.coverUrl;
                status = details.status;
            } else {
                Logger.log(`[Match Series Debug] Metron Fetch Failed: Series ID ${targetMetaId} returned null.`, 'warn');
            }
        } else {
            Logger.log(`[Match Series Debug] Routing API request to ComicVine for Volume ID: ${targetMetaId}...`, 'debug');
            const cvKeySetting = await prisma.systemSetting.findUnique({ where: { key: 'cv_api_key' } });
            const cvApiKey = cvKeySetting?.value;
            if (cvApiKey) {
                const cvVolRes = await cachedCvGet(`https://comicvine.gamespot.com/api/volume/4050-${targetMetaId}/`, {
                    params: { api_key: cvApiKey, format: 'json', field_list: 'publisher,name,start_year,image,end_year' },
                    headers: { 'User-Agent': 'Omnibus/1.0' },
                    timeout: 4000
                });
                if (cvVolRes.data?.results) {
                    const vol = cvVolRes.data.results;
                    Logger.log(`[Match Series Debug] ComicVine Fetch Success: Found "${vol.name}" (${vol.start_year})`, 'debug');
                    if (!realPublisher && vol.publisher?.name) realPublisher = vol.publisher.name;
                    if (!realName && vol.name) realName = vol.name;
                    if (!realYear && vol.start_year) realYear = parseInt(vol.start_year) || 0;
                    imageUrl = vol.image?.medium_url || vol.image?.super_url;
                    if (vol.end_year) status = 'Ended'; 
                } else {
                    Logger.log(`[Match Series Debug] ComicVine Fetch Failed: No results returned for ID ${targetMetaId}.`, 'warn');
                }
            } else {
                Logger.log(`[Match Series Debug] Skipped ComicVine fetch due to missing API key.`, 'warn');
            }
        }
    } catch(e: unknown) {
        Logger.log(`[Match Series Debug] Metadata Fetch Exception: ${getErrorMessage(e)}`, 'error');
    }

    if (!realName) realName = path.basename(oldFolderPath).replace(/\s\(\d{4}\)$/, "").trim(); 
    if (!realPublisher) realPublisher = 'Other';

    const safeName = sanitizeFilename(realName);
    
    // The records are fetched BEFORE the manga decision — they carry the prior signals.
    let existingRecord = await prisma.series.findUnique({
        where: {
            metadataSource_metadataId: {
                metadataSource: targetSource,
                metadataId: targetMetaId
            }
        }
    });

    const unmatchedRecord = await prisma.series.findFirst({
        where: { folderPath: oldFolderPath }
    });

    // Imprint is a series-level ComicInfo field. An explicit request value, including an empty
    // value, wins; an omitted value preserves the existing matched/unmatched series value so a
    // routine re-match cannot silently remove an imprint folder tier.
    const storedImprint = existingRecord?.imprint?.trim()
        ? existingRecord.imprint
        : (unmatchedRecord?.imprint ?? existingRecord?.imprint ?? '');
    const effectiveImprint = imprint !== undefined ? imprint : storedImprint;
    // A merge deletes the source row. Retain any imprint adopted from it on the surviving
    // series so subsequent Standardize runs use the same value as this move.
    const adoptedImprint = imprint === undefined && existingRecord && !existingRecord.imprint?.trim()
        ? unmatchedRecord?.imprint?.trim()
        : undefined;

    // NEVER-DEMOTE manga resolution (2026-07-25 worklist item 5): a context-free re-detection from
    // name+publisher+year used to overwrite isManga and physically move manga-library series into
    // the Comics library on every match. The admin's library placement and any existing DB rows are
    // stronger signals than a detection run with no file in hand — detection now runs only when no
    // prior signal exists, so it can PROMOTE but never demote.
    const sourceLibrary = libraries.find(l => l.id === (unmatchedRecord?.libraryId || existingRecord?.libraryId));
    const priorMangaSignal = !!(existingRecord?.isManga || unmatchedRecord?.isManga || sourceLibrary?.isManga);
    // beta.043: an admin's flag (isMangaSource ADMIN: the series dialog or the bulk action) stands over
    // everything here - detection and library placement alike, either way.
    const adminRow = [existingRecord, unmatchedRecord].find(r => r?.isMangaSource === 'ADMIN') ?? null;
    const isManga = adminRow
        ? adminRow.isManga
        : priorMangaSignal || await detectManga({ name: safeName, publisher: { name: realPublisher }, year: realYear, verdictKey: mangaVerdictKey(targetSource, targetMetaId) });
    // Who set it: the admin's stays; a row's own manga flag keeps its source; the library; else detection.
    const isMangaSource = adminRow ? 'ADMIN'
        : existingRecord?.isManga ? (existingRecord.isMangaSource ?? null)
        : unmatchedRecord?.isManga ? (unmatchedRecord.isMangaSource ?? null)
        : sourceLibrary?.isManga ? 'LIBRARY'
        : 'DETECTED';

    // Library placement: when the series already lives in a library of the right type, KEEP it there
    // (a re-match must not shuttle it between same-type libraries); move only on promotion or when it
    // has no library yet.
    let targetLib = (sourceLibrary && sourceLibrary.isManga === isManga)
        ? sourceLibrary
        : (isManga
            ? libraries.find(l => l.isDefault && l.isManga) || libraries.find(l => l.isManga)
            : libraries.find(l => l.isDefault && !l.isManga) || libraries.find(l => !l.isManga));

    if (!targetLib) targetLib = libraries[0];
    if (!targetLib) return NextResponse.json({ error: "No libraries configured." }, { status: 400 });
    // A Root Path saved before saves were checked (e.g. `C:\Comics` under Docker) would fail below as a
    // bare "EACCES: permission denied, mkdir 'C:'" - name the library and the fix instead.
    const rootProblem = serverPathProblem(targetLib.path);
    if (rootProblem) {
        return NextResponse.json({ error: `Root Path of library "${targetLib.name}": ${rootProblem} Change it in Settings > Library & Files.` }, { status: 400 });
    }

    const settings = await prisma.systemSetting.findMany();
    const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
    const folderPattern = config.folder_naming_pattern || "{Publisher}/{Series} ({Year})";

    // {UniverseName}/{SeriesGroup} are admin-supplied (the Smart Matcher metadata editor) — providers
    // don't reliably expose them.
    const seriesValues: NamingInput = { publisher: realPublisher, series: realName, seriesYear: realYear, universe, seriesGroup, imprint: effectiveImprint };
    const folderParts = seriesFolderSegments(folderPattern, seriesValues);
    if (!folderParts) {
        return NextResponse.json({ error: "The folder naming pattern doesn't produce a folder inside the library for this series. Check Settings > Library & Files." }, { status: 400 });
    }
    let newFolderPath = path.join(targetLib.path, ...folderParts).replace(/\\/g, '/');
    const resolution = req.collision && typeof req.collision === 'object' ? req.collision : null;
    const oldStat = await fs.promises.stat(oldFolderPath);
    const isFile = oldStat.isFile();

    // #285 (Tobechukwu-Njoku): the volume is already in the library as ANOTHER series, filed in a
    // folder of its own that is still there. The match used to repoint that series at this folder
    // with no warning, its own issue rows left pointing at its old folder. Nothing is written now
    // until the admin answers: merge this folder (or file) into that series, which keeps its folder,
    // or cancel (and fix that series' match first if it's the wrong volume). Not "another series":
    // the series whose folder IS the one being matched (its own Fix Match, however the path is
    // spelled), one whose folder IS the computed one (the everyday merge), and one whose folder is
    // gone (it takes the new one).
    const volumeHome = existingRecord && existingRecord.folderPath?.trim()
        && !samePlace(existingRecord.folderPath, oldFolderPath)
        && !samePlace(existingRecord.folderPath, newFolderPath)
        && fs.existsSync(existingRecord.folderPath)
        ? existingRecord.folderPath : null;
    if (existingRecord && volumeHome) {
        const ownerLabel = existingRecord.year ? `${existingRecord.name} (${existingRecord.year})` : existingRecord.name;
        if (resolution?.mode !== 'merge') {
            Logger.log(`[Match Series] ${targetSource} ${targetMetaId} is already ${ownerLabel} in "${volumeHome}"; nothing was written for "${oldFolderPath}" (merge it in, or cancel).`, 'info');
            return NextResponse.json({
                error: `"${realName}" is already in your library as ${ownerLabel}, in its own folder "${path.basename(volumeHome)}". Accept it on its own to merge it into that series, or fix that series' match first if it's the wrong volume.`,
                collision: {
                    kind: 'volume', sourceIsFile: isFile,
                    seriesId: existingRecord.id, seriesName: existingRecord.name, year: existingRecord.year ?? null, publisher: existingRecord.publisher ?? null,
                    metadataSource: existingRecord.metadataSource || targetSource, metadataId: existingRecord.metadataId ?? null, folderPath: volumeHome,
                    suggestedFolderName: '', volumeName: realName, volumeYear: realYear || null,
                },
            } satisfies MatchSeriesFailure, { status: 409 });
        }
        Logger.log(`[Match Series] Merging "${oldFolderPath}" into ${ownerLabel}, which already has ${targetSource} ${targetMetaId}; it keeps its folder "${volumeHome}".`, 'info');
        newFolderPath = volumeHome.replace(/\\/g, '/');
    }

    // Folder collision (field report by robotshavehearts2, "Image does it a lot"): a run and its
    // collected editions are separate provider volumes that often share a name AND a year, so the
    // pattern computes the SAME folder for both — and this route used to repoint the second series
    // at the first one's folder and merge the files in. Two series never own one folder. If another
    // series owns this one, nothing is written: the caller is told who, and what it can do — attach
    // the volume to that series as a collected edition (the usual answer), or take a folder name of
    // its own. The rows this match legitimately repoints are not "another series".
    const excludeIds = [unmatchedRecord?.id, existingRecord?.id].filter((x): x is string => !!x);
    if (resolution?.mode === 'rename') {
        const folderName = typeof resolution.folderName === 'string' ? resolution.folderName.trim() : '';
        if (!folderName || /[\\/]/.test(folderName) || folderName === '.' || folderName === '..') {
            return NextResponse.json({ error: "That folder name can't be used — one name, no slashes." }, { status: 400 });
        }
        const safeFolderName = sanitizeFilename(folderName).trim();
        if (!safeFolderName) return NextResponse.json({ error: "That folder name can't be used." }, { status: 400 });
        newFolderPath = `${path.dirname(newFolderPath)}/${safeFolderName}`.replace(/\\/g, '/');
    }
    const owner = await folderOwner(newFolderPath, excludeIds);
    if (owner && resolution?.mode === 'attach') {
        const attached = await attachAsCollected({
            owner,
            source: oldFolderPath,
            sourceSeriesId: unmatchedRecord?.id ?? null,
            metadataSource: targetSource,
            volumeId: targetMetaId,
            volumeName: realName,
            volumeYear: realYear,
            config,
            libraryRoots: [...libraries.map(l => l.path), unmatchedDir],
        });
        if (attached.error) {
            Logger.log(`[Match Series] Attach-as-collected did not complete for volume ${targetMetaId}: ${attached.error}`, 'warn');
            return NextResponse.json({ error: attached.error, attachmentId: attached.attachmentId }, { status: 502 });
        }
        // series.json is half of the zero-API restore; fire-and-forget, never gating the answer.
        try {
            void Promise.resolve(omnibusQueue.add('EXPORT_SERIES_JSON', { type: 'EXPORT_SERIES_JSON', seriesId: owner.id }, { jobId: `EXPORT_SJ_COLLISION_${owner.id}_${Date.now()}` }))
                .catch(e => Logger.log(`[Match Series] Couldn't queue the series.json export: ${getErrorMessage(e)}`, 'warn'));
        } catch (e) {
            Logger.log(`[Match Series] Couldn't queue the series.json export: ${getErrorMessage(e)}`, 'warn');
        }
        const actorId = session?.user?.id;
        if (actorId) {
            await AuditLogger.log('MATCH_SERIES_AS_COLLECTED', {
                oldPath: oldFolderPath, attachedTo: owner.id, attachedToName: owner.name, metadataSource: targetSource, volumeId: targetMetaId,
                moved: attached.moved, absorbed: attached.absorbed, claimed: attached.claimed, skeletonsReplaced: attached.skeletonsReplaced, conflicts: attached.conflicts,
            }, actorId);
        }
        if (attached.conflicts > 0) {
            Logger.log(`[Match Series] Attached "${realName}" to ${owner.name} with ${attached.conflicts} file(s) left in place (name already taken).`, 'warn');
        }
        // 15C: the collected edition's books are in the library now, under the owner (whose attached
        // volumes the rule answers for), so the requests they fulfil close as a plain match's do.
        let requestsClosed = 0;
        try {
            requestsClosed = await closeRequests(owner.id);
        } catch (e) {
            Logger.log(`[Match Series] Couldn't close the requests this attach fulfilled: ${getErrorMessage(e)}`, 'warn');
        }
        revalidateTag('library'); revalidatePath('/library'); revalidatePath('/library/series');
        return NextResponse.json({
            success: true, newPath: owner.folderPath, metadataId: targetMetaId,
            attachedTo: { id: owner.id, name: owner.name, folderPath: owner.folderPath },
            attachmentId: attached.attachmentId, moved: attached.moved, absorbed: attached.absorbed, claimed: attached.claimed,
            skeletonsReplaced: attached.skeletonsReplaced, conflicts: attached.conflicts, requestsClosed,
        } satisfies MatchSeriesOk);
    }
    if (owner) {
        const suggestedFolderName = await suggestFreeFolderName(newFolderPath, excludeIds);
        const ownerLabel = owner.year ? `${owner.name} (${owner.year})` : owner.name;
        return NextResponse.json({
            error: `"${realName}" would be filed as "${path.basename(newFolderPath)}", which already belongs to ${ownerLabel}. Two series can't share a folder — accept it on its own to choose what to do.`,
            collision: {
                seriesId: owner.id, seriesName: owner.name, year: owner.year, publisher: owner.publisher,
                metadataSource: owner.metadataSource, metadataId: owner.metadataId, folderPath: owner.folderPath,
                suggestedFolderName, volumeName: realName, volumeYear: realYear || null,
            },
        } satisfies MatchSeriesFailure, { status: 409 });
    }

    // beta.069: a folder that isn't one series' alone (a library's main folder, a publisher's with other series
    // in it - a loose comic there is filed under it) would take everything in it along. Nothing is written.
    if (!isFile && !samePlace(oldFolderPath, newFolderPath)) {
        const shared = await sharedFolder(oldFolderPath, [...libraries.map(l => l.path), unmatchedDir], excludeIds);
        if (shared) {
            Logger.log(`[Match Series] Not moving "${oldFolderPath}" for "${realName}": ${sharedFolderReason(shared)}.`, 'warn');
            return NextResponse.json({
                error: `"${oldFolderPath}" can't be moved for this match: ${sharedFolderReason(shared)}. Put the comic in a folder of its own, or in the awaiting-match folder, scan again and match it there.`,
            } satisfies MatchSeriesFailure, { status: 409 });
        }
    }

    const pubDir = path.dirname(newFolderPath);
    // ensureLibraryDir = mkdir + the operator's UMASK-derived folder mode (#199 read-only folders).
    if (!fs.existsSync(pubDir)) await ensureLibraryDir(pubDir);

    // Cover precedence: an admin can supply a custom cover in the Smart Matcher editor (hasNewCustomCover);
    // otherwise an already-custom series keeps its cover (keepExistingCustomCover) — a manual re-match must
    // not overwrite cover.jpg or repoint coverUrl at the provider art.
    const hasNewCustomCover = typeof coverImageBase64 === 'string' && coverImageBase64.length > 0;
    const keepExistingCustomCover = !hasNewCustomCover && !!(existingRecord?.hasCustomCover || unmatchedRecord?.hasCustomCover);

    // cover_source policy (issue #194 follow-up): in 'archive' mode an existing local/extracted
    // cover file wins over provider art — the same gate the engine's resolve_cover applies, which
    // this route used to bypass by always stamping the provider image over cover.jpg. Probe the
    // target folder first (a merge keeps its files), then the source (its cover travels with the
    // move; a loose-file source path simply never matches).
    const coverSource = config.cover_source || 'metadata';
    const localCoverBasename = coverSource === 'archive' ? findLocalCoverBasename(newFolderPath, oldFolderPath) : null;
    const archiveKeepsLocalCover = !hasNewCustomCover && !!localCoverBasename;

    const updateData = {
        cvId: targetSource === 'COMICVINE' ? parseInt(targetMetaId) : null,
        metadataId: targetMetaId,
        metadataSource: targetSource,
        matchState: 'MATCHED',
        // DB keeps the RAW provider/admin name — sanitizeFilename is for path building only.
        // Writing the sanitized copy here stripped characters like ':' that the next provider
        // sync restored, so the series name flip-flopped between forms (issue #194).
        name: realName,
        year: realYear,
        publisher: realPublisher,
        folderPath: newFolderPath,
        isManga: isManga,
        isMangaSource,
        status: status,
        libraryId: targetLib.id,
        ...(hasNewCustomCover
            ? { coverUrl: `/api/library/cover?path=${encodeURIComponent(path.join(newFolderPath, 'cover.jpg'))}&v=${Date.now()}`, hasCustomCover: true }
            : keepExistingCustomCover
                ? {}
                : archiveKeepsLocalCover
                    ? { coverUrl: `/api/library/cover?path=${encodeURIComponent(path.join(newFolderPath, localCoverBasename!))}` }
                    : { coverUrl: imageUrl ? `/api/library/cover?path=${encodeURIComponent(path.join(newFolderPath, 'cover.jpg'))}` : null }),
        // Admin-supplied descriptive metadata from the Smart Matcher editor. Stored raw (paths use the
        // sanitized copies above). lockMetadata sets hasCustomMetadata so the post-match provider sync
        // can't revert the admin's entries — same contract as the rich metadata editor (library/update).
        ...(universe !== undefined ? { universe: universe || null } : {}),
        ...(seriesGroup !== undefined ? { seriesGroup: seriesGroup || null } : {}),
        ...(description !== undefined ? { description: description || null } : {}),
        // #199 ComicInfo defaults — the shared fragment (also used by the series editor's
        // library/update) applies the undefined-means-untouched contract, list-to-JSON-array
        // conversion, number validation, and the two-way B&W semantics in one place.
        ...(adoptedImprint ? { imprint: adoptedImprint } : {}),
        ...comicInfoDefaultsUpdateFragment(req),
        ...(lockMetadata ? { hasCustomMetadata: true } : {})
    };

    // #275 (CaptainEpix): the files move BEFORE the series row is written. The row used to be
    // repointed at the new folder first, so a move that failed (EACCES on a bind mount, a full disk)
    // left the series pointing at a folder that isn't there. A failed move now saves nothing and the
    // answer says why. (A merge into a folder that already exists goes file by file, so one that fails
    // part-way may have moved some files; the error names both folders.)

    // Count duplicate files we refuse to overwrite (parity with the Standardize-names route). A non-zero
    // count is returned + logged so a dupe is preserved instead of silently clobbered.
    let conflicts = 0;
    // True when a loose file couldn't be placed because a same-named file was already in the target —
    // the matching file in the folder is then NOT ours, so the rename loop must leave it alone.
    let looseFileConflict = false;
    // #293: the matched issue's own file, when it already had one on disk and this copy wasn't filed.
    let duplicateOf: { issueNumber: string; filePath: string } | undefined;

    let activeFolderPath = oldFolderPath;
    // A whole folder moved: the series' issue rows follow it once the row is written (below).
    let relocatedFolder = false;
    try {
        if (isFile) {
            if (!fs.existsSync(newFolderPath)) {
                await ensureLibraryDir(newFolderPath);
            }
            activeFolderPath = newFolderPath;
            const targetFilePath = path.join(newFolderPath, path.basename(oldFolderPath));
            // Never overwrite a different file already sitting at the destination — leave the loose file where it is.
            if (fs.existsSync(targetFilePath) && path.normalize(targetFilePath).toLowerCase() !== path.normalize(oldFolderPath).toLowerCase()) {
                Logger.log(`[Match Series] Conflict: "${path.basename(targetFilePath)}" already exists in the target folder; left the source file in place: ${oldFolderPath}`, 'warn');
                conflicts++;
                looseFileConflict = true;
            } else {
                // Cross-device-safe: /unmatched and the library are separate mounts in most Docker setups,
                // where a raw rename dies with EXDEV (discussion #169).
                await moveFileSafe(oldFolderPath, targetFilePath);
            }
        } else if (path.normalize(oldFolderPath).toLowerCase() !== path.normalize(newFolderPath).toLowerCase()) {
            // Non-destructive folder relocate/merge: a pre-existing target is merged into, never deleted, and
            // any colliding file is left in place + counted (safeRelocateFolder also handles a plain move when
            // the destination doesn't exist, and cleans up the emptied source folder).
            const srcRoot = [...libraries.map(l => l.path), unmatchedDir]
                .find(r => path.normalize(oldFolderPath).toLowerCase().startsWith(path.normalize(r).toLowerCase()))
                || path.dirname(oldFolderPath);
            const { conflicts: folderConflicts } = await safeRelocateFolder(oldFolderPath, newFolderPath, srcRoot);
            conflicts += folderConflicts;
            activeFolderPath = newFolderPath;
            relocatedFolder = true;
        }
    } catch (moveError) {
        const reason = getErrorMessage(moveError);
        Logger.log(`[Match Series] Couldn't move "${oldFolderPath}" to "${newFolderPath}": ${reason} - the match wasn't saved.`, 'error');
        return NextResponse.json({
            error: `Couldn't move "${oldFolderPath}" to "${newFolderPath}": ${reason}. The match wasn't saved. Check that Omnibus can write to the library folder, then match again.`,
        }, { status: 500 });
    }

    if (existingRecord) {
        // beta.041: the folder's row is merged into the series' row and deleted - its manga type goes with
        // the merge when it was set more firmly than the kept row's (an admin's pick over AniList's answer).
        const carriedType = unmatchedRecord && unmatchedRecord.id !== existingRecord.id ? mergedMangaType(existingRecord, unmatchedRecord) : {};
        // beta.045: and its MangaUpdates link, the same way.
        const carriedLink = unmatchedRecord && unmatchedRecord.id !== existingRecord.id ? mergedMangaLink(existingRecord, unmatchedRecord) : {};
        if (unmatchedRecord && unmatchedRecord.id !== existingRecord.id) {
            await prisma.issue.updateMany({
                where: { seriesId: unmatchedRecord.id },
                data: { seriesId: existingRecord.id }
            });
            await prisma.series.delete({ where: { id: unmatchedRecord.id } }).catch(() => {});
        }
        
        existingRecord = await prisma.series.update({
            where: { id: existingRecord.id },
            data: { ...updateData, ...carriedType, ...carriedLink }
        });
    } else if (unmatchedRecord) {
        existingRecord = await prisma.series.update({
            where: { id: unmatchedRecord.id },
            data: updateData
        });
    } else {
        existingRecord = await prisma.series.create({ data: updateData });
    }

    DiscordNotifier.sendAlert('metadata_match', {
        title: realName, publisher: realPublisher, year: realYear.toString(), imageUrl: imageUrl, user: "Admin"
    }).catch(() => {});

    if (relocatedFolder) {
        // FIX (comicinfo-embed-stale-path): safeRelocateFolder only moves files on disk. The per-file
        // loop below only updates Issue.filePath for the single "clicked" target file (isTargetFile
        // guard) -- every sibling issue in a folder-level match is left with a filePath pointing at
        // oldFolderPath, which no longer exists. inject_xml_into_zip's path.exists() check then
        // silently no-ops the embed for every one of them. Repoint every affected row's filePath
        // prefix now that the physical move already happened -- pure DB correction, no filesystem writes.
        if (existingRecord?.id) {
            // A bare prefix match (no trailing separator) also catches an unrelated sibling series
            // whose own folder name starts with this one's — "Comics/Marvel/X" is a startsWith-prefix
            // of "Comics/Marvel/X (2016)", so merging the former into a new home would otherwise also
            // rewrite the LATTER series' own issues. Normalize both sides and require the separator.
            const normOld = path.normalize(oldFolderPath).replace(/\\/g, '/').replace(/\/+$/, '');
            const normNew = path.normalize(newFolderPath).replace(/\\/g, '/').replace(/\/+$/, '');
            const oldPrefix = normOld + '/';
            const staleIssues = await prisma.issue.findMany({
                where: { seriesId: existingRecord.id, filePath: { startsWith: oldPrefix } },
                select: { id: true, filePath: true }
            });
            // Async probes: a big series on a network share would otherwise block the event loop
            // with two sync stats per issue.
            const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);
            const probes = await Promise.all(staleIssues.map(async (issue) => {
                if (!issue.filePath) return null;
                const movedPath = normNew + '/' + issue.filePath.slice(oldPrefix.length);
                // The stored path is probed as-is: on Linux "\" is an ordinary filename character, so
                // normalising it would miss a file that never left and repoint its row.
                const [atNew, atOld] = await Promise.all([exists(movedPath), exists(issue.filePath)]);
                return { id: issue.id, movedPath, atNew, atOld };
            }));
            const pathUpdates = [];
            let leftAtOld = 0;
            let missing = 0;
            for (const probe of probes) {
                if (!probe) continue;
                // safeRelocateFolder leaves a same-name collision at the OLD path rather than
                // overwriting the destination (see its own conflict handling) -- repointing that row
                // would point it at the file that's actually sitting in the collision's spot, not the
                // file this row has always described. Only repoint when the move actually happened.
                if (probe.atOld) {
                    leftAtOld++;
                } else if (probe.atNew) {
                    pathUpdates.push(prisma.issue.update({ where: { id: probe.id }, data: { filePath: probe.movedPath } }));
                } else {
                    missing++;
                }
            }
            const notes = [
                ...(leftAtOld > 0 ? [`${leftAtOld} left at the old path (usually a same-named file already at the destination)`] : []),
                ...(missing > 0 ? [`${missing} not found at the old or the new path`] : []),
            ];
            const level = missing > 0 ? 'warn' : 'info';
            if (pathUpdates.length > 0) {
                const committed = await prisma.$transaction(pathUpdates).then(() => true, (err) => {
                    Logger.log(`[Match Series] Repoint filePath transaction failed; ${pathUpdates.length} issue(s) still point at the old folder: ${getErrorMessage(err)}`, 'error');
                    return false;
                });
                if (committed) {
                    Logger.log(`[Match Series] Repointed filePath for ${pathUpdates.length} issue(s) after folder relocate.`
                        + (notes.length > 0 ? ` (${notes.join('; ')})` : ''), level);
                }
            } else if (notes.length > 0) {
                Logger.log(`[Match Series] No filePath repointed after folder relocate: ${notes.join('; ')}.`, level);
            }
        }
    }

    try {
        const files = await fs.promises.readdir(activeFolderPath);
        
        for (const file of files) {
            const rawExt = path.extname(file);
            if (COMIC_EXTENSIONS.includes(rawExt.toLowerCase())) {
                let finalExt = rawExt.toLowerCase();
                let issueNumStr = "";
                let targetIssueMetaId = null;

                // 1. Identify if this is the EXACT file we clicked in the UI
                const isTargetFile = path.basename(file) === path.basename(oldFolderPath);
                
                // Skip adjacent files to prevent accidental ghost records
                if (!isTargetFile) {
                    continue;
                }

                // The loose file was left in place due to a name collision — the file matching this name
                // in the folder is the pre-existing one, so never touch it.
                if (looseFileConflict) {
                    continue;
                }

                // The file's first bytes, not its name, say what it is: a ZIP named .cbr is filed as
                // .cbz, and (#276) a RAR or 7z named .cbz as .cbr / .cb7, so Auto-Convert below makes
                // it a real .cbz (it used to keep the .cbz name and fail every ComicInfo.xml write).
                try {
                    const head = Buffer.alloc(SIGNATURE_BYTES);
                    const fd = await fs.promises.open(path.join(activeFolderPath, file), 'r');
                    try {
                        await fd.read(head, 0, SIGNATURE_BYTES, 0);
                    } finally {
                        await fd.close();
                    }
                    const trueExt = correctedComicExt(head, finalExt);
                    if (trueExt) {
                        Logger.log(`[Match Series] ${file} is really a ${trueExt} archive - filing it as ${trueExt}.`, 'info');
                        finalExt = trueExt;
                    }
                } catch { /* unreadable here: keep the name it has */ }

                Logger.log(`[Match Series Debug] Evaluating exact target file for rename: "${file}"`, 'debug');
                
                // Proceed with exact overrides
                // #203: the annual domain comes from the FILE either way — an admin's exact-number
                // override says which number, never which domain ("Annual 3" is still an annual when
                // the admin corrects it to 3).
                // beta.037: a manga series' files are read in manga mode, as the scanner reads them.
                const fileDescriptor = describeIssueFromFilename(file, realName, { manga: isManga });
                const isAnnualFile = fileDescriptor.isAnnual;

                if (exactIssueNumber) {
                    issueNumStr = exactIssueNumber;
                    targetIssueMetaId = exactIssueId || null;
                    Logger.log(`[Match Series Debug] Using exact issue override: ${issueNumStr}`, 'debug');
                } else {
                    issueNumStr = fileDescriptor.number;
                    Logger.log(`[Match Series Debug] Extracted issue '${issueNumStr}'${isAnnualFile ? ' (annual)' : ''} via auto-extraction.`, 'debug');
                }
                
                if (issueNumStr) {
                    // Issue #200: the DB row says "0.5", never "½".
                    issueNumStr = normalizeFractionNumbers(issueNumStr);

                    // #203 Phase 1: an annual keeps the Mylar-shaped name wherever it's named.
                    const filePatternToUse = isAnnualFile
                        ? ANNUAL_FILE_PATTERN
                        : isManga
                            ? (config.manga_file_naming_pattern || "{Series} Vol. {Issue}")
                            : (config.file_naming_pattern || "{Series} #{Issue}");

                    // The series' rows in this file's domain, read before naming: the matched row's
                    // release date is the file's {IssueYear} (#243 - this used the series' year), and
                    // the adopt-or-create below reuses the same rows.
                    // #203: find within the SAME domain — "Annual #1" must never adopt the main run's "#1" row.
                    let domainRows: Array<{ id: string; number: string; name: string | null; releaseDate: string | null; filePath: string | null }> = [];
                    if (existingRecord) {
                        try {
                            domainRows = await prisma.issue.findMany({
                                // #255: a run file never adopts an attached lane's row (a Special's "#1", a trade's "Vol. 1").
                                where: isAnnualFile
                                    ? { seriesId: existingRecord.id, isAnnual: true }
                                    : { seriesId: existingRecord.id, isAnnual: false, attachedVolumeId: null },
                                select: { id: true, number: true, name: true, releaseDate: true, filePath: true },
                            });
                        } catch (e) {
                            Logger.log(`[Match Series] Could not read the series' issues for ${file}: ${getErrorMessage(e)}`, 'warn');
                        }
                    }
                    const matchedRow = domainRows.find(r => isSameIssue(r.number, issueNumStr)) ?? null;

                    // Use finalExt so the rename applies the verified extension. The title is the one
                    // this match sets on the row, else the row's own - what Standardize will name it.
                    const newFileName = (issueFileName(filePatternToUse, {
                        ...seriesValues,
                        seriesYear: existingRecord?.year || realYear,
                        issueNumber: issueNumStr,
                        releaseDate: matchedRow?.releaseDate,
                        issueTitle: issueTitleForName(String(issueTitle ?? '').trim() || matchedRow?.name, realName, issueNumStr),
                    }, issuePaddingFromSetting(config.issue_number_padding)) ?? path.basename(file, path.extname(file))) + finalExt;

                    const oldFilePath = path.join(activeFolderPath, file);
                    const newFilePath = path.join(activeFolderPath, newFileName);

                    // #293 (Tobechukwu-Njoku): the issue already holds its own file, under another name
                    // than this one would get (a year token, an older pattern). Only the new name was
                    // checked, so the row was repointed at this copy and its file lost its row, with 0
                    // conflicts reported. It's a duplicate now: the row keeps its file, this copy isn't
                    // filed (a loose file goes back where it came from) and the reply names the file.
                    const heldFile = matchedRow?.filePath;
                    if (matchedRow && heldFile && ![oldFilePath, newFilePath, oldFolderPath].some(p => samePlace(p, heldFile)) && fs.existsSync(heldFile)) {
                        Logger.log(`[Match Series] Conflict: issue #${matchedRow.number} of "${realName}" already has a file, "${heldFile}"; "${file}" was not filed as a second copy${isFile ? ' and went back to the awaiting-match folder' : ''}.`, 'warn');
                        conflicts++;
                        duplicateOf = { issueNumber: matchedRow.number, filePath: heldFile };
                        if (isFile) { try { await moveFileSafe(oldFilePath, oldFolderPath); } catch (e) {} }
                        continue;
                    }

                    // 1. Handle OS Rename — never overwrite a different existing file (case-only differences
                    //    are treated as already-correct). On a real collision, leave the duplicate in place,
                    //    restore a loose file to /unmatched so nothing is half-imported, and skip the DB write.
                    if (path.normalize(oldFilePath).toLowerCase() !== path.normalize(newFilePath).toLowerCase()) {
                        if (fs.existsSync(newFilePath)) {
                            Logger.log(`[Match Series] Conflict: "${newFileName}" already exists in the target folder; not overwriting.`, 'warn');
                            conflicts++;
                            if (isFile) { try { await moveFileSafe(oldFilePath, oldFolderPath); } catch (e) {} }
                            continue;
                        }
                        Logger.log(`[Match Series Debug] Executing OS File Rename: ${file} -> ${newFileName}`, 'debug');
                        await moveFileSafe(oldFilePath, newFilePath);
                    }

                    // 2. Inline Database Update (No more silent transaction rollbacks!)
                    if (existingRecord) {
                        // #206 follow-up: matching is a re-home, not an arrival. The row that already
                        // held this file (still under its original path — rows move below) was
                        // announced when the scan found it; its time carries over, so a bulk matching
                        // session never floods Recently Added, the Updates feed or the digest.
                        const originalPath = isFile ? oldFolderPath : path.join(oldFolderPath, file);
                        const sourceRow = await prisma.issue.findFirst({
                            where: { filePath: { in: [...new Set([originalPath, originalPath.replace(/\\/g, '/')])] } },
                            select: { fileAddedAt: true, createdAt: true },
                        });
                        const updatePayload: any = {
                            filePath: newFilePath,
                            // #205: an adopted skeleton (WANTED) now holds a file — it is downloaded,
                            // as the scanner and the series page both record it.
                            status: 'DOWNLOADED',
                            number: issueNumStr,
                            // #203: the domain is part of numbering identity — a matched annual has
                            // to BE an annual row, or it collides with the main run's same number.
                            isAnnual: isAnnualFile,
                            seriesId: existingRecord.id,
                            // Persist the page total so OPDS (pse:count) can stream this issue.
                            pageCount: await countArchivePages(newFilePath),
                            fileAddedAt: carriedStamp(sourceRow),
                        };
                        
                        if (isTargetFile && targetIssueMetaId) {
                            updatePayload.metadataId = targetIssueMetaId.toString(); // Force string to prevent DB crashes
                            updatePayload.metadataSource = targetSource; 
                            updatePayload.matchState = 'MATCHED';
                        }

                        try {
                            // #205: by issue IDENTITY, never the raw string — the provider's row may
                            // read "13½" while the file and the admin say "13.5". Looked up as a
                            // string, that row was missed and Accept created a twin beside it.
                            // (domainRows / matchedRow were read before naming, in the file's domain.)
                            const existingIssue = matchedRow;

                            let finalIssueId;

                            if (existingIssue) {
                                // The row's number is its identity (#194): an adopted "13½" stays
                                // "13½" — only the file, the link and the domain are written.
                                const adoptPayload = { ...updatePayload };
                                delete adoptPayload.number;
                                const updated = await prisma.issue.update({
                                    where: { id: existingIssue.id },
                                    data: adoptPayload
                                });
                                finalIssueId = updated.id;
                                Logger.log(`[Match Series Debug] DB Updated successfully for Issue ${issueNumStr}`, 'debug');
                            } else {
                                const created = await prisma.issue.create({
                                    data: {
                                        ...updatePayload,
                                        name: `Issue ${issueNumStr}`
                                    }
                                });
                                finalIssueId = created.id;
                                Logger.log(`[Match Series Debug] DB Created successfully for Issue ${issueNumStr}`, 'debug');
                            }

                            // --- Trigger the Auto-Converter for genuine CBRs and CB7s (unless disabled —
                            //     native RAR reading serves unconverted .cbr/.rar via the engine) ---
                            if ((finalExt === '.cbr' || finalExt === '.cb7' || finalExt === '.rar') && finalIssueId) {
                                const conversionEnabled = (await prisma.systemSetting.findUnique({ where: { key: 'cbr_conversion_enabled' } }))?.value !== 'false';
                                if (conversionEnabled) {
                                    Logger.log(`[Match Series Debug] Convertible archive detected. Queueing conversion for Issue ${finalIssueId}...`, 'debug');

                                    await omnibusQueue.add('CBR_CONVERSION',
                                        { type: 'CBR_CONVERSION', issueId: finalIssueId },
                                        { jobId: `CBR_CONVERSION_${finalIssueId}_${Date.now()}` }
                                    );
                                } else {
                                    Logger.log(`[Match Series Debug] CBR conversion disabled — keeping ${finalExt} for native reading.`, 'debug');
                                }
                            }

                            // #199 round 4 Beta B: the issue's own title (file-prefilled in keep mode,
                            // or admin-typed). Lock pairs with credits: with an exact provider id the
                            // credits land in the same write and the row locks (syncs then preserve
                            // everything, and the locked row never needed enrichment). Without an id —
                            // or when the credit fetch fails — the title writes UNLOCKED so the issue
                            // can still be enriched; the name-precedence guard (beta.007) keeps list
                            // composites from clobbering a real title either way.
                            if (issueTitle && String(issueTitle).trim() && finalIssueId) {
                                const titleVal = String(issueTitle).trim();
                                const credits = targetIssueMetaId
                                    ? await fetchIssueCreditsForImport(targetSource, targetIssueMetaId.toString())
                                    : null;
                                await prisma.issue.update({
                                    where: { id: finalIssueId },
                                    data: { name: titleVal, ...(credits !== null ? { hasCustomMetadata: true, ...credits } : {}) },
                                }).catch(e => Logger.log(`[Match Series] Failed to write the issue title: ${getErrorMessage(e)}`, 'warn'));
                                Logger.log(`[Match Series] Issue title "${titleVal}" written${credits !== null ? ` + locked with ${Object.keys(credits).length} provider credit group(s)` : ' (unlocked — no exact id or the credit fetch failed)'}.`, 'info');
                            }

                            // --- Per-issue custom cover from the Smart Matcher — written keyed by issue id
                            //     (in CONFIG/uploads, like avatars) + hasCustomCover so the sync never clobbers it.
                            if (issueCoverImageBase64 && finalIssueId) {
                                try {
                                    const coversDir = path.join(CONFIG_DIR, 'uploads', 'issue-covers');
                                    await fs.promises.mkdir(coversDir, { recursive: true });
                                    const b64 = issueCoverImageBase64.replace(/^data:image\/\w+;base64,/, '');
                                    await fs.promises.writeFile(path.join(coversDir, `${finalIssueId}.jpg`), Buffer.from(b64, 'base64'));
                                    await prisma.issue.update({
                                        where: { id: finalIssueId },
                                        data: { coverUrl: `/api/uploads/issue-covers/${finalIssueId}.jpg?t=${Date.now()}`, hasCustomCover: true }
                                    });
                                    Logger.log(`[Match Series Debug] Wrote custom issue cover for ${finalIssueId}`, 'debug');
                                    // Issue #189 follow-up: bake the matcher's cover into the archive as
                                    // page 0 when asked (insert-only; shared core = same fixups/audit as
                                    // the series-page upload). Never aborts the match on failure — the
                                    // sidecar cover above is already saved for display.
                                    if (issueCoverEmbed === true) {
                                        const { embedUploadedCoverIntoArchive } = await import('@/lib/pages/insert-cover-core');
                                        const embedOutcome = await embedUploadedCoverIntoArchive(finalIssueId, session?.user?.id, 'matcher');
                                        if (!embedOutcome.ok) {
                                            Logger.log(`[Match Series] Cover saved but embedding into the archive failed for ${finalIssueId}: ${embedOutcome.error}`, 'warn');
                                        }
                                    }
                                } catch (coverErr) {
                                    Logger.log(`[Match Series] Failed to write issue cover for ${finalIssueId}: ${getErrorMessage(coverErr)}`, 'warn');
                                }
                            }

                        } catch (dbErr) {
                            Logger.log(`[Match Series Debug] CRITICAL DB ERROR for Issue ${issueNumStr}: ${dbErr}`, 'error');
                        }
                    }
                }
            }
        }

        if (hasNewCustomCover) {
            // Admin supplied a cover in the Smart Matcher editor — write it (already flagged custom above).
            try {
                const b64 = coverImageBase64.replace(/^data:image\/\w+;base64,/, '');
                await fs.promises.writeFile(path.join(activeFolderPath, 'cover.jpg'), Buffer.from(b64, 'base64'));
            } catch(e) {}
        } else if (imageUrl && !keepExistingCustomCover && !archiveKeepsLocalCover) {
            try {
                const imgRes = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 3000, headers: { 'User-Agent': 'Omnibus/1.0' } });
                await fs.promises.writeFile(path.join(activeFolderPath, 'cover.jpg'), Buffer.from(imgRes.data));
            } catch(e) {}
        }
    } catch (err) {}

    // How many it closed goes back to the Smart Matcher's Accept toast (beta.010).
    let requestsClosed = 0;
    try {
        // The match is what finally puts a requested issue on disk, so it closes the requests that
        // were waiting for it (#240 review: the NEEDS_REVIEW one a review asked for, found by the
        // number it stored rather than a pack title). beta.009: in every waiting state, made against
        // either provider, and the alert rings once per requester - request-fulfilment.ts. 15C: with the
        // ones the admin picked.
        if (existingRecord?.id) requestsClosed = await closeRequests(existingRecord.id);
    } catch (e) {
        Logger.log(`[Match Series] Couldn't close the requests this match fulfilled: ${getErrorMessage(e)}`, 'warn');
    }
    
    try {
        if (isFile) {
            // Include specificPath inside the payload
            await omnibusQueue.add('LIBRARY_SCAN', { 
                type: 'LIBRARY_SCAN', 
                specificPath: activeFolderPath 
            }, { 
                jobId: `LIBRARY_SCAN_${Date.now()}` 
            });
        }
        
        if (existingRecord?.id) {
            // #251 (#230 item 7): the match's ComicInfo.xml embed rides on this sync (see the race note
            // below), so the dialog's "Write to file" toggle travels with it - it used to be read and
            // dropped. No toggle sent: the engine follows "Write metadata to ComicInfo.xml".
            await omnibusQueue.add('METADATA_SYNC', {
                type: 'METADATA_SYNC',
                seriesIds: [existingRecord.id],
                ...(typeof writeToFile === 'boolean' ? { writeComicInfo: writeToFile } : {}),
            }, { jobId: `METADATA_SYNC_MATCH_${existingRecord.id}_${Date.now()}` });

            // #199 round 4 Beta B (replace mode): the admin explicitly chose a provider rewrite —
            // regenerate this series' series.json NOW instead of waiting for the scheduled export
            // sweep (the job forwards a targeted series_ids list to the engine's Mylar-spec writer).
            if (dataMode === 'replace') {
                await omnibusQueue.add('EXPORT_SERIES_JSON',
                    { type: 'EXPORT_SERIES_JSON', seriesId: existingRecord.id },
                    { jobId: `EXPORT_SJ_REPLACE_${existingRecord.id}_${Date.now()}` }
                ).catch(e => Logger.log(`[Match Series] Couldn't queue the series.json regeneration: ${getErrorMessage(e)}`, 'warn'));
            }
        }

        // FIX (comicinfo-embed-race): this used to also queue a standalone EMBED_METADATA job here,
        // alongside the METADATA_SYNC job queued a few lines above for the same series. The engine
        // can run both at once. Until v1.4.7-beta.003 both embed jobs wrote through the SAME temp file
        // for a given archive ("X.cbz.tmp") and could corrupt each other's output; temp files are now
        // unique per write (temp_sibling in converter.rs), but two concurrent embeds still race for
        // the final rename and the last one wins. METADATA_SYNC already embeds on its own,
        // synchronously, right after its fetch completes, so the standalone job was never adding
        // anything; it only added a second writer to race against. Removed rather than locked.
        //
        // Cost of removing it: this admin edit (SeriesGroup/Universe/Description/etc.) now only
        // reaches the files on METADATA_SYNC's own embed -- which doesn't happen if that fetch fails;
        // the edit is then saved in the DB but waits for the next successful sync/embed to land in
        // the files. A sync for this series already in flight no longer swallows this one (#275):
        // metadata.rs's in-progress guard queues it, and it runs once the running sync ends, reading
        // the series fresh and carrying this match's "Write to file" choice.
    } catch (e) {
        Logger.log(`[Match Series] Failed to queue jobs: ${getErrorMessage(e)}`, 'warn');
    }

    if (conflicts > 0) {
        Logger.log(`[Match Series] Completed with ${conflicts} duplicate-file conflict(s) — left in place, not overwritten.`, 'warn');
    }

    const userId = session?.user?.id;
    if (userId) {
        await AuditLogger.log('MATCH_SERIES', { oldPath: oldFolderPath, newPath: activeFolderPath, conflicts }, userId);
    }

    revalidateTag('library'); revalidatePath('/library'); revalidatePath('/library/series');
    return NextResponse.json({ success: true, newPath: activeFolderPath, metadataId: targetMetaId, conflicts, requestsClosed, ...(duplicateOf ? { duplicateOf } : {}) } satisfies MatchSeriesOk);

  } catch (error: unknown) {
    Logger.log(`[Match Series API] Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
  }
}
