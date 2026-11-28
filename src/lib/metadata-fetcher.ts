// src/lib/metadata-fetcher.ts
import { apiClient as axios } from '@/lib/api-client';
import { prisma } from '@/lib/db';
import fs from 'fs-extra';
import path from 'path';
import { Logger } from './logger';
import { parseComicVineCredits, stripGenreNoise } from '@/lib/utils';
import { getErrorMessage, errorMessageOr, errorResponseStatus } from './utils/error';
import { MetronProvider } from './metadata/providers/metron';
import { omnibusQueue } from './queue';
import { markSystemFlag, countApiUsage } from './utils/system-flags';
import { metronOptionalBudgetExhausted } from '@/lib/metron/client';
import { metronCreditCandidatesWhere, metronDetailCreditsEnabled } from '@/lib/metron/credit-candidates';
import { cachedCvGet } from './metadata/metadata-cache';
import { isSameIssue } from '@/lib/utils/issue-parser';
import { resolveSyncedName, detailNameWrite } from '@/lib/utils/synced-name';
import { findLocalCoverBasename, providerCoverBlocked } from '@/lib/utils/cover-plan';
import { CV_VOLUME_CREDIT_FIELDS, parseVolumeCredits, persistSeriesCredits } from '@/lib/utils/volume-credits';
import { syncedReleaseDate } from '@/lib/utils/synced-release-date';
import { comicInfoWritesEnabled } from '@/lib/comicinfo-writes';
import { bookTypeFromEvidence, bookTypeFromGuess } from '@/lib/book-type';
import { claimLocalAttachments } from '@/lib/local-attachment-claim';
import { randomUUID } from 'crypto';

// ComicVine signals its velocity/burst block with HTTP 420 (not 429) -- a separate throttle from
// the documented 200/hr quota that can trip even well under it. Engine parity: metadata.rs
// is_cv_rate_limited.
export function isCvRateLimited(status: number | undefined): boolean {
    return status === 429 || status === 420;
}

// Providers rarely report when a series ends, so Omnibus guesses: no new issue
// within the admin-configured window (months) = Ended. Returns null when the
// guess is disabled (window of 0 / "Never").
async function getSeriesEndedCutoff(): Promise<{ cutoffMs: number, months: number } | null> {
    const setting = await prisma.systemSetting.findUnique({ where: { key: 'series_ended_months' } });
    const parsed = parseInt(setting?.value || '18', 10);
    const months = isNaN(parsed) ? 18 : parsed;
    if (months <= 0) return null;
    return { cutoffMs: Date.now() - Math.round(months * 30.44 * 24 * 60 * 60 * 1000), months };
}

/**
 * ComicVine has no format field, so book type is a conservative guess: an explicit format word in
 * the volume name, or a single-issue volume = one-shot. ComicVine leaves end_year null on nearly
 * every volume, so it can't be the "finished" signal; instead the volume must have started at
 * least two calendar years back, since a series that just launched also has one issue until #2
 * ships (one year would pass a December launch synced in January), and bookType is only ever
 * filled when blank. Engine twin: guess_book_type_from_cv_volume.
 */
export function guessBookTypeFromCvVolume(
    volData: { name?: string | null; count_of_issues?: number | null; start_year?: string | number | null },
    currentYear: number,
): string | null {
    const volName = volData.name || '';
    if (/graphic novel|\bOGN\b/i.test(volName)) return 'GN';
    if (/\bTPB\b|trade paperback|\bHC\b|hardcover/i.test(volName)) return 'TPB';
    if (volData.count_of_issues === 1) {
        const startYear = parseInt(String(volData.start_year ?? ''), 10);
        return startYear > 0 && startYear <= currentYear - 2 ? 'OneShot' : null;
    }
    return null;
}

/** A stored metadataId that is a real provider issue id: not missing, not a scan's `unmatched_*`. Engine twin: holds_provider_id. */
export function holdsProviderId(id: string | null | undefined): boolean {
    const t = (id ?? '').trim();
    return t !== '' && !t.startsWith('unmatched_');
}

/**
 * The number-anchored pairing's heal step (#194): the first unclaimed row with this number. #275
 * (Ark-M): when rows share the number, an unlinked one goes first - a row holding another real id
 * is a leftover of an earlier match, and taking it gave the leftover's file this issue while the run's
 * own file stayed unmatched. Engine twin: resolve_pair_target step 2.
 */
function pairByNumber<T extends { id: string; number: string; metadataId: string | null }>(rows: T[], num: string, claimedIds: Set<string>): T | undefined {
    const candidates = rows.filter(i => isSameIssue(i.number, num) && !claimedIds.has(i.id));
    return candidates.find(i => !holdsProviderId(i.metadataId)) ?? candidates[0];
}

/** #275: a listing is the whole volume only when the walk reached its end and holds the reported count. Engine twin: listing_is_complete. */
export function listingIsComplete(listed: number, reportedTotal: number, walkedToEnd: boolean): boolean {
    return walkedToEnd && reportedTotal > 0 && listed >= reportedTotal;
}

/**
 * #275 (Ark-M, CaptainEpix): after a COMPLETE listing of the series' own volume, a file-backed run row
 * still holding a provider id the volume doesn't list is a leftover of an earlier match; it goes back
 * to an unmatched placeholder (fresh `unmatched_` id, the series' source, the provider's text, cover
 * and credits cleared, the file and release date kept). Left alone: locked rows, rows with no file,
 * annuals and this series' attached lanes. Engine twin: unlink_unlisted_run_rows.
 */
async function unlinkUnlistedRunRows(series: { id: string; name: string }, source: 'COMICVINE' | 'METRON', listed: Set<string>): Promise<number> {
    const rows = await prisma.issue.findMany({
        where: { seriesId: series.id, isAnnual: false, OR: [{ attachedVolumeId: null }, { attachedVolume: { seriesId: { not: series.id } } }] },
        select: { id: true, number: true, metadataId: true, metadataSource: true, filePath: true, coverUrl: true, hasCustomMetadata: true, hasCustomCover: true },
        orderBy: { id: 'asc' },
    });
    let unlinked = 0;
    for (const row of rows) {
        if (!holdsProviderId(row.metadataId) || !row.filePath?.trim() || row.hasCustomMetadata) continue;
        if (row.metadataSource === source && listed.has(String(row.metadataId).trim())) continue;
        await prisma.issue.update({
            where: { id: row.id },
            data: {
                metadataId: `unmatched_${randomUUID()}`, metadataSource: source, matchState: 'UNMATCHED',
                name: null, description: null, coverUrl: row.hasCustomCover ? row.coverUrl : null, genres: null,
                writers: null, artists: null, coverArtists: null, colorists: null, letterers: null, characters: null,
                teams: null, locations: null, storyArcs: null, inker: null, editor: null, translator: null,
            },
        });
        unlinked++;
        Logger.log(`[Metadata] Unlinked issue #${row.number} of "${series.name}": it still held ${row.metadataSource} issue ${row.metadataId}, which this volume doesn't list (left from an earlier match). Its file stays, as an unmatched issue (#275).`, 'warn');
    }
    return unlinked;
}

/** The unlink after a sync's walk; never fails the sync. */
async function unlinkAfterListing(series: { id: string; name: string }, source: 'COMICVINE' | 'METRON', listed: Set<string>) {
    try {
        await unlinkUnlistedRunRows(series, source, listed);
    } catch (e: unknown) {
        Logger.log(`[Metadata] Couldn't unlink "${series.name}"'s rows left from an earlier match: ${getErrorMessage(e)}`, 'warn');
    }
}

/**
 * What a sync does to a series' files once its rows are refreshed (#251): the ComicInfo.xml embed
 * while "Write metadata to ComicInfo.xml" is on, otherwise series.json alone - it is its own setting,
 * and it used to ride inside the embed. Delayed 5 minutes to let the whole batch finish downloading,
 * one job per series per 15-minute window. Engine twin: metadata_writer.rs refresh_files_after_sync.
 */
async function queueFilesAfterSync(series: { id: string; name: string }) {
    try {
        const ioTimeWindow = Math.floor(Date.now() / 900000);
        const opts = { delay: 300000, removeOnComplete: true, removeOnFail: true };
        if (await comicInfoWritesEnabled()) {
            await omnibusQueue.add('EMBED_METADATA', { type: 'EMBED_METADATA', seriesId: series.id },
                { jobId: `EMBED_META_${series.id}_${ioTimeWindow}`, ...opts });
            Logger.log(`[Metadata] Queued XML injection for ${series.name}`, 'info');
        } else {
            await omnibusQueue.add('EXPORT_SERIES_JSON', { type: 'EXPORT_SERIES_JSON', seriesId: series.id },
                { jobId: `EXPORT_SJ_SYNC_${series.id}_${ioTimeWindow}`, ...opts });
        }
    } catch {}
}

export async function syncSeriesMetadata(metadataId: string, folderPath: string, metadataSource: string = 'COMICVINE') {
    const series = await prisma.series.findFirst({ 
        where: { metadataId, metadataSource } 
    });
    if (!series) throw new Error("Series not found in database.");

    // Update this line:
    Logger.log(`[Metadata] Fetching data for: "${series.name}" (ID: ${metadataId} via ${metadataSource})`, 'info');

    // #257: the LOCAL editions claim their books by name before the pairing below, so an unbound
    // "Vol. 1" of one is never taken for the run's #1 (engine parity: metadata.rs, before run_rows).
    try {
        const claimed = await claimLocalAttachments(series.id, series.name || '');
        if (claimed > 0) Logger.log(`[Metadata] ${claimed} book(s) of "${series.name}" joined their local edition before the sync.`, 'info');
    } catch (e) {
        Logger.log(`[Metadata] Local edition claim failed for "${series.name}": ${getErrorMessage(e)}`, 'warn');
    }

    // cover_source policy, parity with the engine's resolve_cover (issue #194 follow-up): a custom
    // cover is never overwritten; in 'archive' mode an existing local/extracted cover file wins.
    // This Node fallback path used to download provider art unconditionally.
    const coverSource = (await prisma.systemSetting.findUnique({ where: { key: 'cover_source' } }))?.value || 'metadata';
    // file_metadata_priority: ComicInfo-derived values only get filled, never replaced. Read once —
    // the name resolver (both provider branches) and the Metron detail pass all honor it.
    const fillOnly = (await prisma.systemSetting.findUnique({ where: { key: 'file_metadata_priority' } }))?.value === 'true';

    if (metadataSource === 'METRON') {
        try {
            const metron = new MetronProvider({ pace: 'background' });
            const details = await metron.getSeriesDetails(metadataId);
            
            if (!details) {
                Logger.log(`[Metadata] Details could not be fetched for ${series.name}. Skipping issue sync.`, 'warn');
                return { success: false, count: 0, skipped: true };
            }

            let metronFallbackCover = details.coverUrl || series.coverUrl;

            // --- FIX: Ensure folder exists so we can save the series cover locally ---
            if (folderPath && folderPath.trim() !== '' && !fs.existsSync(folderPath)) {
                fs.mkdirSync(folderPath, { recursive: true });
            }
            const metronLocalCover = findLocalCoverBasename(folderPath);
            if (metronLocalCover) {
                metronFallbackCover = `/api/library/cover?path=${encodeURIComponent(path.join(folderPath, metronLocalCover))}`;
            }

            let metronFinalCover = metronFallbackCover;

            const metronCoverBlocked = providerCoverBlocked({
                hasCustomCover: !!series.hasCustomCover, coverSource, localCoverExists: !!metronLocalCover
            });

            if (!metronCoverBlocked && details.coverUrl && folderPath && fs.existsSync(folderPath)) {
                try {
                    const imgRes = await axios.get<ArrayBuffer>(details.coverUrl, { responseType: 'arraybuffer' });
                    const contentType = String(imgRes.headers['content-type'] || '').toLowerCase();
                    const byteLength = imgRes.data.byteLength;
                    
                    if (contentType.includes('text/html') || byteLength < 1000) {
                        throw new Error(`Invalid image payload. Type: ${contentType}, Size: ${byteLength} bytes.`);
                    }

                    let ext = '.jpg';
                    if (contentType.includes('image/png')) ext = '.png';
                    if (contentType.includes('image/webp')) ext = '.webp';

                    const coverFileName = `cover${ext}`;
                    await fs.writeFile(path.join(folderPath, coverFileName), Buffer.from(imgRes.data));
                    metronFinalCover = `/api/library/cover?path=${encodeURIComponent(path.join(folderPath, coverFileName))}`;
                    
                } catch (e: unknown) {
                    Logger.log(`[Metadata] Failed to save new cover, keeping existing fallback: ${getErrorMessage(e)}`, 'warn');
                }
            }
            
            await prisma.series.update({
                where: { id: series.id },
                data: {
                    name: details.name,
                    publisher: details.publisher,
                    year: details.year || series.year,
                    universe: details.universe,
                    description: details.description,
                    // A custom cover's stored URL is preserved verbatim — recomputing it here could
                    // repoint it, regardless of where the custom file lives.
                    coverUrl: series.hasCustomCover ? series.coverUrl : metronFinalCover,
                    // Keep the remote URL for external consumers (series.json) — coverUrl is a local path
                    ...(details.coverUrl ? { remoteCoverUrl: details.coverUrl } : {}),
                    // Metron's series_type is evidence: it fills a blank and replaces a Print nobody
                    // chose, never the admin's choice (book-type.ts).
                    ...bookTypeFromEvidence(series, details.bookType, 'METRON'),
                    status: details.status
                }
            });

            const issues = await metron.getSeriesIssues(metadataId);
            let syncedCount = 0;
            
            // #203: annual rows are NEVER pairing candidates for the parent volume — their issues
            // belong to a different provider volume (linked through AttachedVolume in Phase 1), so a
            // number match here would steal an annual's identity. #255: nor is a book on one of this
            // series' attached lanes — a Special's "#1" or a trade's "Vol. 1" is the lane's (a #239
            // stray carrying another series' lane id still pairs; the rule is matkozera's, #258).
            // Engine parity: metadata.rs run_rows.
            const allSeriesIssues = await prisma.issue.findMany({
                where: { seriesId: series.id, isAnnual: false, OR: [{ attachedVolumeId: null }, { attachedVolume: { seriesId: { not: series.id } } }] },
                orderBy: { id: 'asc' },
            });

            let latestDateMs = 0;
            // Number-anchored pairing (issue #194, engine resolve_pair_target parity — see the CV
            // branch below for the full contract).
            const claimedIds = new Set<string>();
            const insertedNums: string[] = [];

            for (const issue of issues) {
                const issueNumStr = issue.issueNumber;

                const issueDate = issue.releaseDate;
                if (issueDate) {
                    const ts = new Date(issueDate).getTime();
                    if (!isNaN(ts) && ts > latestDateMs) latestDateMs = ts;
                }

                const inSeriesById = allSeriesIssues.find(i =>
                    i.metadataId === issue.sourceId && isSameIssue(i.number, issueNumStr) && !claimedIds.has(i.id));
                const inSeriesByNum = inSeriesById || pairByNumber(allSeriesIssues, issueNumStr, claimedIds);
                let targetRecord = inSeriesByNum;
                let crossSeries = false;
                if (!targetRecord) {
                    if (allSeriesIssues.some(i => isSameIssue(i.number, issueNumStr)) ||
                        insertedNums.some(n => isSameIssue(n, issueNumStr))) {
                        Logger.log(`[Metadata] Duplicate provider number #${issueNumStr} (${issue.sourceId}) for "${series.name}" — first listing wins, skipping.`, 'info');
                        continue;
                    }
                    // Never an attached lane's skeleton (#239) — see the ComicVine twin below.
                    const global = await prisma.issue.findFirst({
                        where: { metadataId: issue.sourceId, metadataSource: 'METRON', seriesId: { not: series.id }, isAnnual: false, attachedVolumeId: null }
                    });
                    if (global && isSameIssue(global.number, issueNumStr)) { targetRecord = global; crossSeries = true; }
                }
                const healId = !!targetRecord && targetRecord.metadataId !== issue.sourceId;
                const isLocked = (targetRecord as any)?.hasCustomMetadata || false;
                // file_metadata_priority keeps a filed issue's own release date; a placeholder keeps
                // taking the store date (review of #232 - the shared policy, engine twin).
                const releaseVal = syncedReleaseDate(targetRecord?.releaseDate, issue.releaseDate, isLocked, fillOnly, !!targetRecord?.filePath);

                const issueDataPayload = {
                    // #199 round 3: Metron list names are composites ("X-Men (1991) #154") — the
                    // shared resolver lets them fill blanks but never clobber a real story title
                    // (detail-fetched or ComicInfo-read), and honors lock + file priority.
                    name: resolveSyncedName(targetRecord?.name, issue.name, issueNumStr, isLocked, fillOnly),
                    releaseDate: releaseVal,
                    description: issue.description,
                    coverUrl: issue.coverUrl,
                    // Metron's issue_list carries no per-issue credits — the old unconditional
                    // JSON.stringify wrote literal '[]' and wiped ComicInfo.xml-derived credits on
                    // every re-sync (issue #179; engine parity: columns left untouched when empty).
                    ...(issue.writers?.length ? { writers: JSON.stringify(issue.writers) } : {}),
                    ...(issue.artists?.length ? { artists: JSON.stringify(issue.artists) } : {}),
                    ...(issue.characters?.length ? { characters: JSON.stringify(issue.characters) } : {}),
                    // A healed row drops DEEP_SYNCED (its deep data belonged to the old id); otherwise
                    // enrichment-completed issues keep DEEP_SYNCED (engine parity: next_match_state).
                    matchState: !healId && targetRecord?.matchState === 'DEEP_SYNCED' ? 'DEEP_SYNCED' : 'MATCHED'
                };
                if (healId && !isLocked) {
                    Logger.log(`[Metadata] Healing issue #${issueNumStr} of "${series.name}" — stored id disagreed with its number, re-linking to ${issue.sourceId} (issue #194).`, 'info');
                    Object.assign(issueDataPayload, {
                        writers: null, artists: null, coverArtists: null, colorists: null,
                        letterers: null, characters: null, teams: null, locations: null, storyArcs: null
                    });
                }

                if (targetRecord) {
                    await prisma.issue.update({
                        where: { id: targetRecord.id },
                        data: { seriesId: series.id, metadataId: issue.sourceId, metadataSource: 'METRON', ...issueDataPayload }
                    });
                    claimedIds.add(targetRecord.id);
                    if (crossSeries) Logger.log(`[Metadata] Adopted issue #${issueNumStr} (${issue.sourceId}) into "${series.name}" from another series (id+number agree).`, 'info');
                } else {
                    await prisma.issue.create({
                        data: {
                            seriesId: series.id,
                            metadataId: issue.sourceId,
                            metadataSource: 'METRON',
                            number: issueNumStr,
                            status: 'WANTED',
                            ...issueDataPayload
                        }
                    });
                    insertedNums.push(issueNumStr);
                }
                syncedCount++;
            }

            // #275: getSeriesIssues always walks the whole series (no modified_gt top-up here), so a
            // non-empty walk is the full listing and its own count stands in for the series' count.
            const listedMetronIds = new Set(issues.map(i => String(i.sourceId)));
            if (listingIsComplete(listedMetronIds.size, listedMetronIds.size, true)) {
                await unlinkAfterListing(series, 'METRON', listedMetronIds);
            }

            if (details.status !== 'Ended' && latestDateMs > 0) {
                const endedWindow = await getSeriesEndedCutoff();
                if (endedWindow && latestDateMs < endedWindow.cutoffMs) {
                    await prisma.series.update({
                        where: { id: series.id },
                        data: { status: 'Ended' }
                    });
                    Logger.log(`[Metadata] Series "${series.name}" marked as Ended after ${endedWindow.months}+ months without a new issue.`, 'info');
                }
            }

            // Per-issue title + credit enrichment: the issue_list carries no credits and no story
            // titles, so each issue costs one /issue/{id}/ detail call. Budgeted against the account's
            // daily Metron window with a reserve — leftovers stay non-DEEP_SYNCED and resume on the next
            // sync. Engine parity: metadata.rs metron_detail_credit_pass. Runs before the EMBED_METADATA
            // queue below so the fetched values reach the archives too. Metron beta 4: only with the
            // "per-issue credits" setting on (this request-time sync used to run it every time - #199
            // round 3), and only for issues on disk (metronCreditCandidatesWhere); a new request's
            // missing issues get their details when they're downloaded or opened.
            if (await metronDetailCreditsEnabled()) {
                const candidates = await prisma.issue.findMany({ where: metronCreditCandidatesWhere(series.id) });
                // Never-wipe merge (issue #179): undefined = leave the column untouched. An empty
                // provider list never overwrites; file_metadata_priority only fills blanks.
                const mergeCredits = (existing: string | null, fetched: string[] | undefined): string | undefined => {
                    if (!fetched || fetched.length === 0) return undefined;
                    const existingHasData = !!existing && existing.trim() !== '' && existing.trim() !== '[]';
                    return (fillOnly && existingHasData) ? undefined : JSON.stringify(fetched);
                };
                let enriched = 0;
                for (const candidate of candidates) {
                    // The account's real daily window (Metron's Sustained headers - the limit varies by
                    // donor tier), keeping a reserve for normal syncing; our own count only as a fallback.
                    if (await metronOptionalBudgetExhausted(await countApiUsage('metron'))) {
                        Logger.log(`[Metadata] Metron daily budget nearly used — deferring credit enrichment for ${candidates.length - enriched} issue(s) of "${series.name}" to the next sync.`, 'info');
                        break;
                    }
                    try {
                        const detail = await metron.getIssueDetails(candidate.metadataId!);
                        await prisma.issue.update({
                            where: { id: candidate.id },
                            data: {
                                // The issue's own story title finally lands (#199 round 3):
                                // undefined leaves the column untouched, same as the credits below.
                                name: detailNameWrite(candidate.name, detail.storyTitle, candidate.number, fillOnly) ?? undefined,
                                writers: mergeCredits(candidate.writers, detail.writers),
                                artists: mergeCredits(candidate.artists, detail.artists),
                                coverArtists: mergeCredits(candidate.coverArtists, detail.coverArtists),
                                colorists: mergeCredits(candidate.colorists, detail.colorists),
                                letterers: mergeCredits(candidate.letterers, detail.letterers),
                                inker: mergeCredits((candidate as any).inker, detail.inker),
                                editor: mergeCredits((candidate as any).editor, detail.editor),
                                translator: mergeCredits((candidate as any).translator, detail.translator),
                                characters: mergeCredits(candidate.characters, detail.characters),
                                teams: mergeCredits(candidate.teams, detail.teams),
                                storyArcs: mergeCredits(candidate.storyArcs, detail.storyArcs),
                                matchState: 'DEEP_SYNCED'
                            }
                        });
                        enriched++;
                    } catch (e) {
                        if ((e as { status?: unknown } | null)?.status === 404 || errorResponseStatus(e) === 404) {
                            // Gone from Metron — promote anyway so we never re-pay for the lookup.
                            await prisma.issue.update({ where: { id: candidate.id }, data: { matchState: 'DEEP_SYNCED' } }).catch(() => {});
                            continue;
                        }
                        if (errorMessageOr(e, '').includes('FATAL_RATE_LIMIT') || errorResponseStatus(e) === 429) await markSystemFlag('metron_rate_limit_time');
                        // The series sync itself already succeeded — stop enriching, retry next sync.
                        Logger.log(`[Metadata] Metron credit enrichment stopped early for "${series.name}": ${getErrorMessage(e)} — remaining issues retry next sync.`, 'warn');
                        break;
                    }
                }
                if (enriched > 0) Logger.log(`[Metadata] Enriched ${enriched} Metron issue(s) of "${series.name}" with detail-call credits.`, 'info');
            }

            await queueFilesAfterSync(series);

            Logger.log(`[Metadata] Successfully synced ${syncedCount} Metron issues.`, 'success');
            return { success: true, count: syncedCount };

        } catch (e) {
            if (errorResponseStatus(e) === 429) await markSystemFlag('metron_rate_limit_time');
            throw e;
        }
    }

    const setting = await prisma.systemSetting.findUnique({ where: { key: 'cv_api_key' } });
    if (!setting?.value) throw new Error("No ComicVine API Key configured.");

    Logger.log(`[Metadata Fetcher Debug] Requesting ComicVine Volume: https://comicvine.gamespot.com/api/volume/4050-${metadataId}/`, 'debug');
    
    let volRes;
    try {
        // Cache-aware (metadata_cache_enabled): usage logging happens inside cachedCvGet for real
        // upstream calls only.
        volRes = await cachedCvGet(`https://comicvine.gamespot.com/api/volume/4050-${metadataId}/`, {
            // `people,characters` are the VOLUME resource's credit fields (the old
            // person_credits/character_credits are issue-resource names the volume ignored).
            params: { api_key: setting.value, format: 'json', field_list: `image,description,deck,publisher,start_year,name,${CV_VOLUME_CREDIT_FIELDS},concepts,end_year,count_of_issues` },
            headers: { 'User-Agent': 'Omnibus/1.0' },
            timeout: 15000
        });
    } catch (e) {
        if (isCvRateLimited(errorResponseStatus(e))) await markSystemFlag('cv_rate_limit_time');
        throw e;
    }

    const volData = volRes.data.results;
    if (!volData) throw new Error("Volume data not found on ComicVine.");

    const imageUrl = volData.image?.medium_url || volData.image?.super_url;

    const { genres: volGenres } = parseComicVineCredits(undefined, undefined, volData.concepts || undefined);
    
    let cvFallbackCover = imageUrl || series.coverUrl;

    // --- FIX: Ensure folder exists so we can save the series cover locally ---
    if (folderPath && folderPath.trim() !== '' && !fs.existsSync(folderPath)) {
        fs.mkdirSync(folderPath, { recursive: true });
    }
    const cvLocalCover = findLocalCoverBasename(folderPath);
    if (cvLocalCover) {
        cvFallbackCover = `/api/library/cover?path=${encodeURIComponent(path.join(folderPath, cvLocalCover))}`;
    }

    let cvFinalCover = cvFallbackCover;

    const cvCoverBlocked = providerCoverBlocked({
        hasCustomCover: !!series.hasCustomCover, coverSource, localCoverExists: !!cvLocalCover
    });

    if (!cvCoverBlocked && imageUrl && folderPath && fs.existsSync(folderPath)) {
        try {
            const imgRes = await axios.get<ArrayBuffer>(imageUrl, { responseType: 'arraybuffer' });
            const contentType = String(imgRes.headers['content-type'] || '').toLowerCase();
            const byteLength = imgRes.data.byteLength;
            
            if (contentType.includes('text/html') || byteLength < 1000) {
                throw new Error(`Invalid image payload. Type: ${contentType}, Size: ${byteLength} bytes.`);
            }

            let ext = '.jpg';
            if (contentType.includes('image/png')) ext = '.png';
            if (contentType.includes('image/webp')) ext = '.webp';

            const coverFileName = `cover${ext}`;
            await fs.writeFile(path.join(folderPath, coverFileName), Buffer.from(imgRes.data));
            cvFinalCover = `/api/library/cover?path=${encodeURIComponent(path.join(folderPath, coverFileName))}`;
            
        } catch (e: unknown) {
            Logger.log(`[Metadata] Failed to save new cover, keeping existing fallback: ${getErrorMessage(e)}`, 'warn');
        }
    }

    const guessedBookType = guessBookTypeFromCvVolume(volData, new Date().getFullYear());

    await prisma.series.update({
        where: { id: series.id },
        data: {
            name: volData.name,
            publisher: volData.publisher?.name || 'Other',
            year: parseInt(volData.start_year || "0") || series.year,
            description: volData.description || volData.deck || null,
            // A custom cover's stored URL is preserved verbatim — recomputing it here could
            // repoint it, regardless of where the custom file lives.
            coverUrl: series.hasCustomCover ? series.coverUrl : cvFinalCover,
            // Keep the remote URL for external consumers (series.json) — coverUrl is a local path
            ...(imageUrl ? { remoteCoverUrl: imageUrl } : {}),
            // Heuristic only fills a blank — never clobber a manual categorization
            ...bookTypeFromGuess(series, guessedBookType),
            // Genre noise an earlier sync stored stays forever otherwise; removing it only takes
            // junk out, so it applies to a locked series too (engine parity).
            ...(stripGenreNoise(series.genres) !== (series.genres ?? null) ? { genres: stripGenreNoise(series.genres) } : {}),
            status: volData.end_year ? 'Ended' : 'Ongoing'
        }
    });

    // Library-aware recommendations (Beta A): the volume's people/characters, with appearance
    // counts, go to SeriesCredit — provider facts in a side table, written regardless of the
    // curation locks above, and only REPLACED when the payload actually carried the arrays (an
    // older cached payload without them leaves the rows alone). Never fatal to the sync. Runs
    // before the issue pagination so an early return below still leaves the credits written.
    const volCredits = parseVolumeCredits(volData);
    if (volCredits) {
        try {
            await persistSeriesCredits(series.id, 'COMICVINE', volCredits);
        } catch (e: unknown) {
            Logger.log(`[Metadata] Credits write failed for ${series.name}: ${getErrorMessage(e)}`, 'warn');
        }
    }

    await new Promise(r => setTimeout(r, 3000));

    let offset = 0;
    let totalResults = 1;
    let loopCount = 0;
    let syncedCount = 0;

    Logger.log(`[Metadata Fetcher Debug] Fetching issues for volume "${series.name}" (ID: ${metadataId}, Offset: ${offset}, Limit: 100)`, 'debug');
    let latestDateMs = 0;
    // Claim set + same-batch insert-number guard (issue #194): one write per row per sync, and a
    // duplicate provider number can't insert a second row or overwrite an earlier pairing.
    const claimedIds = new Set<string>();
    const insertedNums: string[] = [];
    // #275: every issue id the volume lists, across the pages, for the unlink after the walk.
    const listedCvIds = new Set<string>();
    while (offset < totalResults && loopCount < 20) {
        Logger.log(`[Metadata Fetcher Debug] Fetching issues for volume "${series.name}" (ID: ${metadataId}, Offset: ${offset}, Limit: 100)`, 'debug');
        let issueRes;
        try {
            // Cache-aware: each page is its own cache entry (offset is in the key); real calls are
            // usage-logged inside cachedCvGet, so the old aggregate call counter is gone.
            issueRes = await cachedCvGet(`https://comicvine.gamespot.com/api/issues/`, {
                params: {
                    api_key: setting.value, format: 'json', filter: `volume:${metadataId}`, sort: 'issue_number:asc', limit: 100, offset: offset,
                    field_list: 'id,name,issue_number,store_date,cover_date,image,deck,description'
                },
                headers: { 'User-Agent': 'Omnibus/1.0' },
                timeout: 15000
            });
        } catch (e) {
            if (isCvRateLimited(errorResponseStatus(e))) await markSystemFlag('cv_rate_limit_time');
            throw e;
        }

        const data = issueRes.data;
        if (offset === 0) totalResults = data.number_of_total_results || 0;
        
        const cvIssues = data.results || [];
        for (const listedIssue of cvIssues) {
            if (listedIssue?.id != null) listedCvIds.add(String(listedIssue.id));
        }

        // #203 safety rule (see the Metron branch above): annual rows — and (#255) every book on
        // one of this series' attached lanes — are excluded from the parent volume's pairing
        // snapshot outright.
        const allSeriesIssuesForCv = await prisma.issue.findMany({
            where: { seriesId: series.id, isAnnual: false, OR: [{ attachedVolumeId: null }, { attachedVolume: { seriesId: { not: series.id } } }] },
            orderBy: { id: 'asc' },
        });

        for (const cvIssue of cvIssues) {
            const issueNumStr = cvIssue.issue_number?.toString() || "0";
            const cvIdStr = cvIssue.id.toString();

            const issueDate = cvIssue.store_date || cvIssue.cover_date || null;
            if (issueDate) {
                const ts = new Date(issueDate).getTime();
                if (!isNaN(ts) && ts > latestDateMs) latestDateMs = ts;
            }

            // Number-anchored pairing (issue #194, parity with the engine's resolve_pair_target):
            // within the series the row's number is the identity anchor; a stored id is honored only
            // when the number agrees, otherwise the number wins and the id is HEALED. The claimed
            // set gives one write per row per sync, and number is never rewritten by an id match.
            const inSeriesById = allSeriesIssuesForCv.find(i =>
                i.metadataId === cvIdStr && isSameIssue(i.number, issueNumStr) && !claimedIds.has(i.id));
            const inSeriesByNum = inSeriesById || pairByNumber(allSeriesIssuesForCv, issueNumStr, claimedIds);
            let targetRecord = inSeriesByNum;
            let crossSeries = false;
            if (!targetRecord) {
                if (allSeriesIssuesForCv.some(i => isSameIssue(i.number, issueNumStr)) ||
                    insertedNums.some(n => isSameIssue(n, issueNumStr))) {
                    Logger.log(`[Metadata] Duplicate provider number #${issueNumStr} (${cvIdStr}) for "${series.name}" — first listing wins, skipping.`, 'info');
                    continue;
                }
                // Cross-series adoption only when id AND number agree (a mispaired global id match
                // is never a steal target), and never a row bound to an attached volume (#239): that
                // skeleton is the parent's lane's, and taking it carried the parent's attachment id
                // into this series. Twin of the engine's cross_series_candidates (metadata.rs).
                const global = await prisma.issue.findFirst({
                    where: { metadataId: cvIdStr, metadataSource: 'COMICVINE', seriesId: { not: series.id }, isAnnual: false, attachedVolumeId: null }
                });
                if (global && isSameIssue(global.number, issueNumStr)) { targetRecord = global; crossSeries = true; }
            }
            const healId = !!targetRecord && targetRecord.metadataId !== cvIdStr;
            const isLocked = (targetRecord as any)?.hasCustomMetadata || false;
            // file_metadata_priority keeps a filed issue's own release date; a placeholder keeps
            // taking the store date (review of #232 - the shared policy, engine twin).
            const releaseVal = syncedReleaseDate(targetRecord?.releaseDate, cvIssue.store_date || cvIssue.cover_date || null,
                isLocked, fillOnly, !!targetRecord?.filePath);

            const issueDataPayload = {
                // Shared resolver (#199 round 3): keeps lock + file-priority semantics and stops a
                // null/generic provider name from wiping a real story title (engine parity).
                name: resolveSyncedName(targetRecord?.name, cvIssue.name, issueNumStr, isLocked, fillOnly),
                releaseDate: releaseVal,
                description: cvIssue.description || cvIssue.deck || null,
                coverUrl: cvIssue.image?.medium_url || cvIssue.image?.small_url || null,
                matchState: 'MATCHED'
            };

            const dynamicPayload: any = { ...issueDataPayload };
            // An unlocked issue sheds stored genre noise; a list that was all noise counts as blank
            // and refills from the filtered volume list below (engine parity).
            const storedGenres: string | null = (targetRecord as any)?.genres ?? null;
            const keptGenres = isLocked ? storedGenres : stripGenreNoise(storedGenres);
            if (keptGenres !== storedGenres) dynamicPayload.genres = keptGenres;
            if (volGenres.length > 0 && (!targetRecord || !keptGenres || healId)) {
                dynamicPayload.genres = JSON.stringify(volGenres);
            }
            // A healed row's enrichment-era fields belonged to the WRONG issue — reset the credit
            // columns (the guarded view-time enrichment refills them for the correct id) and drop
            // DEEP_SYNCED via the MATCHED matchState above. A locked row keeps curated content.
            if (healId && !isLocked) {
                Logger.log(`[Metadata] Healing issue #${issueNumStr} of "${series.name}" — stored id disagreed with its number, re-linking to ${cvIdStr} (issue #194).`, 'info');
                Object.assign(dynamicPayload, {
                    writers: null, artists: null, coverArtists: null, colorists: null,
                    letterers: null, characters: null, teams: null, locations: null, storyArcs: null
                });
            }

            if (targetRecord) {
                await prisma.issue.update({
                    where: { id: targetRecord.id },
                    data: {
                        seriesId: series.id,
                        metadataId: cvIdStr,
                        metadataSource: 'COMICVINE',
                        ...dynamicPayload
                    }
                });
                claimedIds.add(targetRecord.id);
                if (crossSeries) Logger.log(`[Metadata] Adopted issue #${issueNumStr} (${cvIdStr}) into "${series.name}" from another series (id+number agree).`, 'info');
            } else {
                await prisma.issue.create({
                    data: {
                        seriesId: series.id,
                        metadataId: cvIdStr,
                        metadataSource: 'COMICVINE',
                        number: issueNumStr,
                        status: 'WANTED',
                        ...dynamicPayload
                    }
                });
                insertedNums.push(issueNumStr);
            }
            syncedCount++;
        }

        offset += 100;
        loopCount++;

        await new Promise(r => setTimeout(r, 3000));
    }
    // The loopCount<20 guard caps a sync at 2000 issues; warn (instead of silently clipping) when a volume
    // genuinely has more — latestDateMs and the 'Ended' heuristic would also be incomplete in that case.
    if (loopCount >= 20 && offset < totalResults) {
        Logger.log(`[Metadata Fetcher] "${series.name}" exceeded the 2000-issue sync cap (${offset}/${totalResults}); remaining issues were not synced this run.`, 'warn');
    }
    // #275: with the whole volume listed, a file-backed row an earlier match left holding another
    // volume's issue goes back to unmatched (engine twin).
    if (listingIsComplete(listedCvIds.size, totalResults, offset >= totalResults)) {
        await unlinkAfterListing(series, 'COMICVINE', listedCvIds);
    }

    if (!volData.end_year && latestDateMs > 0) {
        const endedWindow = await getSeriesEndedCutoff();
        if (endedWindow && latestDateMs < endedWindow.cutoffMs) {
            await prisma.series.update({
                where: { id: series.id },
                data: { status: 'Ended' }
            });
            Logger.log(`[Metadata] Series "${series.name}" marked as Ended after ${endedWindow.months}+ months without a new issue.`, 'info');
        }
    }

    await queueFilesAfterSync(series);

    Logger.log(`[Metadata] Successfully synced ${syncedCount} ComicVine issues.`, 'success');
    return { success: true, count: syncedCount };
}