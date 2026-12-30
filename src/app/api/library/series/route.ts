// src/app/api/library/series/route.ts

export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import fs from 'fs-extra';
import path from 'path';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { AuditLogger } from '@/lib/audit-logger';
import { describeIssueFromFilename, normalizeFractionNumbers } from '@/lib/utils/issue-parser';
import { attachmentForFilename } from '@/lib/utils/attachment-name';
import { expandCoverage, isCovered } from '@/lib/utils/coverage';
import { COMIC_EXT_REGEX } from '@/lib/utils/formats';
import { sanitizeDescription, providerWikiBase } from '@/lib/utils/sanitize';
import { safeParse } from '@/lib/utils/safe-parse';
import { getAccessibleLibraryPaths, canAccessPath } from '@/lib/library-access';
import { arrivalStamp, rescanStamp } from '@/lib/file-added';
import { isInsideLibraryRoot } from '@/lib/utils/paths';
import { otherSeriesFolders, sharedFolderAmong, sharedFolderReason } from '@/lib/series-folder';
import { retainedChildren } from '@/lib/retained-attachments';
import { mangaInfoView } from '@/lib/manga-info';
import type { SeriesIssueRow, OwnedSeriesIssueRow, CoveredIssueRow, DuplicateGroup, SeriesPayload } from '@/types/api/series';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const folderPath = searchParams.get('path');
  if (!folderPath) return NextResponse.json({ error: "Missing path parameter" }, { status: 400 });

  try {
    const authOptions = await getAuthOptions();
    const session = await getServerSession(authOptions);
    let userId = session?.user?.id || null;
    
    if (!userId && session?.user) {
        const user = await prisma.user.findFirst({ where: { OR: [ ...(session.user.email ? [{ email: session.user.email }] : []), ...(session.user.name ? [{ username: session.user.name }] : []) ] } });
        userId = user?.id || null;
    }

    const libraries = await prisma.library.findMany();
    const normalizedTarget = path.normalize(folderPath).replace(/\\/g, '/').toLowerCase();

    const isAuthorized = libraries.some(lib => {
        try {
            const normalizedLibRoot = path.normalize(lib.path).replace(/\\/g, '/').toLowerCase();
            return normalizedTarget.startsWith(normalizedLibRoot);
        } catch(e) {
            return false;
        }
    });

    if (!isAuthorized) return NextResponse.json({ error: "Unauthorized path access" }, { status: 403 });

    // Per-library access: the folder must live under a library the user has been granted (admins bypass).
    const accessiblePaths = await getAccessibleLibraryPaths(userId, session?.user?.role);
    if (!canAccessPath(accessiblePaths, folderPath)) {
        return NextResponse.json({ error: "You don't have access to this library." }, { status: 403 });
    }

    let seriesRecord = await prisma.series.findFirst({ 
        where: { folderPath: folderPath } 
    });

    if (!seriesRecord) {
        const allSeries = await prisma.series.findMany({ select: { id: true, folderPath: true } });
        const matched = allSeries.find(s => 
            s.folderPath && path.normalize(s.folderPath).replace(/\\/g, '/').toLowerCase() === normalizedTarget
        );
        if (matched) {
            seriesRecord = await prisma.series.findUnique({ where: { id: matched.id } });
        }
    }

    if (!seriesRecord) {
        const folderName = path.basename(folderPath);
        const cleanName = folderName.replace(/\s\(\d{4}\)$/, "").trim();
        seriesRecord = await prisma.series.findFirst({
            where: { name: cleanName }
        });
    }

    const folderExists = fs.existsSync(folderPath);

    if (!seriesRecord && !folderExists) {
        return NextResponse.json({ error: "The physical folder is missing and the series is not in the database." }, { status: 404 });
    }

    let isFavorite = false;
    let isFollowing = false;
    const progressMap: Record<string, { readProgress: number, isRead: boolean }> = {};

    if (userId && seriesRecord) {
        const favorite = await prisma.favorite.findUnique({ where: { userId_seriesId: { userId: userId, seriesId: seriesRecord.id } } });
        if (favorite) isFavorite = true;
        const follow = await prisma.seriesFollow.findUnique({ where: { userId_seriesId: { userId: userId, seriesId: seriesRecord.id } } });
        if (follow) isFollowing = true;
        const progresses = await prisma.readProgress.findMany({ where: { userId: userId, issue: { seriesId: seriesRecord.id } }, include: { issue: true } });
        for (const p of progresses) {
            if (p.issue?.filePath) {
                const fileName = path.basename(p.issue.filePath);
                const safeTotal = (p.totalPages && !isNaN(p.totalPages)) ? p.totalPages : 0;
                const safeProgress = (safeTotal > 0) ? (p.currentPage / safeTotal) * 100 : 0;
                progressMap[fileName] = { isRead: p.isCompleted, readProgress: safeProgress };    
            }
        }
    }

    const downloadedIssues: OwnedSeriesIssueRow[] = [];
    const missingIssues: SeriesIssueRow[] = [];
    // #203 COLLECTED: attached collected editions live on their own shelf — a TPB is not issue
    // #7.5, and counting it among the run would double-count content the reader may already own.
    const collectedEditions: OwnedSeriesIssueRow[] = [];
    const missingCollectedEditions: SeriesIssueRow[] = [];
    // #255: Specials — one-shots attached to the series — are their own section too. They are not
    // annuals (isAnnual is false), so the run's lists, its Missing count and Request Missing would
    // otherwise read a Special's "#1" as the run's #1.
    const specials: OwnedSeriesIssueRow[] = [];
    const missingSpecials: SeriesIssueRow[] = [];
    const duplicatesList: DuplicateGroup[] = [];

    if (seriesRecord) {
        // First pass only needs the fields the dedup ranking + file-sync use — avoid hydrating every
        // wide Issue row twice (the post-reconciliation re-fetch below reads the full rows).
        let existingIssues: any[] = await prisma.issue.findMany({
            where: { seriesId: seriesRecord.id },
            select: { id: true, number: true, isAnnual: true, metadataId: true, filePath: true, attachedVolumeId: true },
        });
        const dbIssueMap = new Map();
        const idsToDelete: string[] = [];

        // beta.010 REGRESSION HEAL (#203, anacronismo 2026-09-10). Rows of an ATTACHED lane are keyed
        // `att:<attachment>:<n>` below, but the folder's FILES can only be keyed `annual:<n>` / `<n>` —
        // so once an attach had claimed an annual file, every visit here failed to find that file's
        // row under its file key and created a second, unmatched row for the SAME path (the
        // Diagnostics screenshot: one path listed twice; "38 local annual files still unattached").
        // A file has one row: an unattached row sharing its path with an attached one is that twin,
        // and it goes. The path-first file sync further down is what stops new twins being born.
        const samePath = (p: string) => p.replace(/\\/g, '/');
        const attachedPaths = new Set<string>(
            existingIssues.filter(i => i.attachedVolumeId && i.filePath).map(i => samePath(i.filePath))
        );
        const twinIds = existingIssues
            .filter(i => !i.attachedVolumeId && i.filePath && attachedPaths.has(samePath(i.filePath)))
            .map(i => i.id);
        if (twinIds.length > 0) {
            await prisma.issue.deleteMany({ where: { id: { in: twinIds } } }).catch(() => {});
            existingIssues = existingIssues.filter(i => !twinIds.includes(i.id));
        }

        // #203: the annual domain is part of the grouping key ("annual:1" vs "1") — before this,
        // a co-located "Batman Annual 001" and the real #1 landed in one group and the ranking
        // DELETED one of the rows every visit (row churn). ':' can't appear in a number, so the
        // prefix can't collide with letter-suffixed numbers like "12a".
        // #203 COLLECTED: an ATTACHED lane is its own numbering domain by construction — its numbers
        // are the user's curation, so "Vol. 1" of a trade shares nothing but a digit with issue #1.
        // Keying attached rows by their attachment keeps each lane apart from the run and from every
        // other lane, which is what lets the same number exist in several of them at once.
        // #205 (BeepbopbeepityBop): ComicVine numbers a half-issue "13½" while the file — and every
        // parsed number — says "13.5". Keyed as raw strings they never met, so the page kept a
        // matched row with no file beside an unmatched row holding the file. One number, one key.
        const numKey = (n: unknown) => normalizeFractionNumbers(String(n ?? '')).replace(/^0+(?=\d)/, '');
        const issuesByNum = new Map<string, any[]>();
        for (const issue of existingIssues) {
            const stdNum = numKey(issue.number);
            const key = issue.attachedVolumeId
                ? `att:${issue.attachedVolumeId}:${stdNum}`
                : `${issue.isAnnual ? 'annual:' : ''}${stdNum}`;
            if (!issuesByNum.has(key)) issuesByNum.set(key, []);
            issuesByNum.get(key)!.push(issue);
        }

        for (const [stdNum, issues] of Array.from(issuesByNum.entries())) {
            // Keep the highest-QUALITY record, not an arbitrary one. The old sort used parseInt(metadataId),
            // but an UNMATCHED row's id is `unmatched_<rand>` → NaN → undefined order, so the MATCHED record
            // (numeric id + real filePath) could be deleted in favor of a placeholder (which cascades to
            // ReadProgress/Bookmark). Rank: matched first, then has-a-file, then higher numeric id (NaN sinks).
            const rank = (i: any): [number, number, number] => {
                const matched = i.metadataId && !String(i.metadataId).startsWith('unmatched') ? 1 : 0;
                const hasFile = i.filePath ? 1 : 0;
                const num = parseInt(i.metadataId);
                return [matched, hasFile, Number.isFinite(num) ? num : -Infinity];
            };
            issues.sort((a, b) => {
                const ra = rank(a), rb = rank(b);
                return (rb[0] - ra[0]) || (rb[1] - ra[1]) || (rb[2] - ra[2]);
            });
            dbIssueMap.set(stdNum, issues[0]);
            // #203 Phase 1: a row belonging to an ATTACHED volume is never a dedupe casualty. Two
            // one-off annual volumes both arriving as "#1" (the Amazing Spider-Man case) are a real,
            // supported state — the user renumbers them to slot chronologically, and until they do,
            // the duplicate warning is the nudge. Deleting one here would destroy a provider link
            // the user made by hand.
            for (let i = 1; i < issues.length; i++) {
                if (issues[i].attachedVolumeId) continue;
                idsToDelete.push(issues[i].id);
            }
        }

        if (idsToDelete.length > 0) {
            await prisma.issue.deleteMany({ where: { id: { in: idsToDelete } } }).catch(() => {});
        }

        const createsToFire: any[] = [];
        const updateOperations: any[] = [];
        const activeFilePaths = new Set();
        const creatingNums = new Set();

        // Every surviving row's path, so the file sync can recognise an indexed file BEFORE it
        // consults the number key. An attached row's key is its lane, which a bare filename can
        // never produce — keying alone is exactly what created the twins healed above.
        const deletedIds = new Set(idsToDelete);
        const indexedPaths = new Set<string>(
            existingIssues.filter(i => i.filePath && !deletedIds.has(i.id)).map(i => samePath(i.filePath))
        );

        if (folderExists) {
            const files = await fs.promises.readdir(folderPath);

            // #203 name-anchored: which attached volume a FILENAME belongs to — a one-off named like
            // its parent ("The Amazing Spider-Man '96 #001") carries no Annual token, and the name
            // is the only signal. Such a file keys as its lane, so it never groups with the main
            // run's same number (the '96-vs-1963 "#1 duplicate" from the field report), and if it
            // has no row yet it is created in the lane's domain for the engine's claim to bind.
            const attachmentRefs = await prisma.attachedVolume.findMany({
                where: { seriesId: seriesRecord.id },
                select: { id: true, name: true, kind: true, metadataSource: true },
            });
            // A LOCAL lane has no engine claim, so a new file whose name says it belongs to one is
            // bound to it HERE, outright — a provider lane's file is still created unbound for the
            // engine's id-anchored claim.
            const localLaneIds = new Set(attachmentRefs.filter(a => (a as any).metadataSource === 'LOCAL').map(a => a.id));

            // A file that already belongs to a row groups under THAT row's key — its lane, or its
            // number — whatever its filename parses to. An OWNED trade in a lane named like its
            // parent (the usual shape of a provider's "collected editions" volume) can't be
            // name-claimed, so "Absolute Batman Vol. 3" read as run #3 and the page flagged it as
            // a duplicate of issue #3 (#203 COLLECTED coverage walk, 2026-09-15).
            const rowByPath = new Map<string, any>();
            for (const i of existingIssues) {
                if (i.filePath && !deletedIds.has(i.id)) rowByPath.set(samePath(i.filePath), i);
            }

            const filesByNum = new Map<string, { number: string; isAnnual: boolean; files: string[]; localLaneId?: string }>();
            // beta.037: the scanner reads a manga series' new files in manga mode (its own flag or its
            // library's), so the page keys them the same way.
            const mangaFiles = !!seriesRecord?.isManga || !!libraries.find(l => l.id === seriesRecord?.libraryId)?.isManga;
            for (const file of files) {
                if (COMIC_EXT_REGEX.test(file)) {
                    // Series-name hint keeps title digits (Kaiju No. 8) out of the issue number —
                    // without it every volume parsed as #8 and collapsed into one dup-flagged row.
                    // #203: files group by (annual domain, number) — "Batman Annual 001" and
                    // "Batman 001" are different slots, not a duplicate pair.
                    const owner = rowByPath.get(samePath(path.join(folderPath, file)));
                    const lane = owner ? null : (attachmentRefs.length > 0 ? attachmentForFilename(file, seriesRecord?.name || '', attachmentRefs) : null);
                    const desc = owner
                        ? { number: String(owner.number), isAnnual: !!owner.isAnnual }
                        : lane
                            ? { number: lane.number, isAnnual: lane.kind === 'ANNUAL' }
                            : describeIssueFromFilename(file, seriesRecord?.name || undefined, { manga: mangaFiles });
                    const key = owner
                        ? (owner.attachedVolumeId
                            ? `att:${owner.attachedVolumeId}:${numKey(desc.number)}`
                            : `${desc.isAnnual ? 'annual:' : ''}${numKey(desc.number)}`)
                        : lane ? `att:${lane.id}:${numKey(desc.number)}` : `${desc.isAnnual ? 'annual:' : ''}${numKey(desc.number)}`;
                    const entry = filesByNum.get(key);
                    if (entry) entry.files.push(file);
                    else filesByNum.set(key, { number: desc.number, isAnnual: desc.isAnnual, files: [file], localLaneId: lane && localLaneIds.has(lane.id) ? lane.id : undefined });
                }
            }

            for (const [key, group] of filesByNum.entries()) {
                if (group.files.length > 1) {
                    duplicatesList.push({
                        issueNumber: group.number,
                        isAnnual: group.isAnnual,
                        files: group.files
                    });
                }

                const file = group.files[0];
                const fullPath = path.join(folderPath, file);
                activeFilePaths.add(fullPath);

                // Path first: a file that already belongs to a row — attached lane or not — is
                // indexed, whatever key its filename parses to.
                if (indexedPaths.has(samePath(fullPath))) continue;

                const existingIssue = dbIssueMap.get(key);

                if (existingIssue) {
                    if (existingIssue.filePath !== fullPath) {
                        updateOperations.push(prisma.issue.update({
                            where: { id: existingIssue.id },
                            // #206 follow-up: a placeholder that finally has its file is an arrival;
                            // a row re-pointed at its renamed file keeps its stamp.
                            data: { filePath: fullPath, status: "DOWNLOADED", ...rescanStamp(existingIssue) }
                        }));
                    }
                } else if (!creatingNums.has(key)) {
                    createsToFire.push({
                        seriesId: seriesRecord.id,
                        ...(group.localLaneId
                            // A LOCAL lane's book: bound now, identified by lane and number (stable across a wipe).
                            ? { attachedVolumeId: group.localLaneId, metadataId: `local_${group.localLaneId}_${group.number}`, metadataSource: 'LOCAL', matchState: 'MATCHED', name: `Vol. ${group.number}` }
                            : { metadataId: `unmatched_${Math.random()}`, metadataSource: 'LOCAL', matchState: 'UNMATCHED' }),
                        number: group.number,
                        isAnnual: group.isAnnual,
                        status: "DOWNLOADED",
                        filePath: fullPath,
                        ...arrivalStamp(null),
                    });
                    creatingNums.add(key);
                }
            }
        }

        if (createsToFire.length > 0) await prisma.issue.createMany({ data: createsToFire });
        if (updateOperations.length > 0) await Promise.all(updateOperations);

        if (folderExists) {
            // Both slash forms: the engine stores forward slashes on every platform, path.join emits
            // the platform's — on a Windows dev box the raw form alone would miss every engine-written
            // row and prune a file that is plainly on disk.
            const activeBothForms = Array.from(activeFilePaths as Set<string>).flatMap(p => [p, samePath(p)]);
            await prisma.issue.deleteMany({
                where: {
                    seriesId: seriesRecord.id,
                    metadataId: { startsWith: 'unmatched_' },
                    filePath: { notIn: activeBothForms }
                }
            }).catch(() => {});
        }

        // #203 COLLECTED: the attachment's kind rides along so collected editions can be split out
        // of the run below. A TPB reprints issues you may already own, so counting it among them
        // would double-count the same content and inflate every "missing" number.
        existingIssues = await prisma.issue.findMany({
            where: { seriesId: seriesRecord.id },
            include: { attachedVolume: { select: { kind: true, name: true } } },
        });

        // Batch the on-disk existence checks instead of a blocking fs.existsSync per issue — a
        // 1,000-issue series would otherwise stall the Node event loop with 1,000 sync stat calls.
        const existingPaths = new Set<string>();
        await Promise.all(
            existingIssues
                .filter(i => i.filePath)
                .map(async (i) => { try { await fs.promises.access(i.filePath!); existingPaths.add(i.filePath!); } catch { /* gone */ } })
        );

        const issueCoverUrl = (issue: { id: string; coverUrl: string | null }, onDisk: boolean) => {
            const cover = issue.coverUrl && (issue.coverUrl.startsWith('http') || issue.coverUrl.match(/^[a-zA-Z]:\\/))
                ? `/api/library/cover?path=${encodeURIComponent(issue.coverUrl)}`
                : issue.coverUrl;
            // Local-first ingest (discussion #182): a file-backed issue with no provider cover shows
            // its own archive's first page instead of inheriting the series cover — the cover route
            // renders it via the engine and falls back to the series cover when it can't.
            return !cover && onDisk ? `/api/library/cover?issueId=${encodeURIComponent(issue.id)}` : cover;
        };

        for (const issue of existingIssues) {
            const fileName = issue.filePath ? path.basename(issue.filePath) : null;
            const prog = fileName && progressMap[fileName] ? progressMap[fileName] : { readProgress: 0, isRead: false };
            const finalIssueCoverUrl = issueCoverUrl(issue, !!issue.filePath && existingPaths.has(issue.filePath));

            const isCollected = (issue as any).attachedVolume?.kind === 'COLLECTED';
            const isSpecial = (issue as any).attachedVolume?.kind === 'SPECIAL';
            const specialName = isSpecial ? ((issue as any).attachedVolume?.name ?? null) : null;

            const formatted: SeriesIssueRow = {
                id: issue.id,
                cvId: (issue.metadataId && !issue.metadataId.startsWith('unmatched_')) ? parseInt(issue.metadataId) : null,
                // A file the scan or an import couldn't identify: the page offers to link it to a missing issue.
                isUnmatched: !issue.metadataId || issue.metadataId.startsWith('unmatched_'),
                // #203: annuals compose as "Series Annual #N" and carry the flag for the page/OPDS; a
                // Special (#255) as its own volume's "Name #N".
                name: issue.name || (specialName ? `${specialName} #${issue.number}` : `${seriesRecord.name}${(issue as any).isAnnual ? ' Annual' : ''} #${issue.number}`),
                isAnnual: (issue as any).isAnnual ?? false,
                isSpecial,
                specialName,
                // #203 Phase 1: which attached volume this annual belongs to (null = none yet), so
                // the Annuals panel can tell "claimed" apart from "still on its own".
                attachedVolumeId: (issue as any).attachedVolumeId ?? null,
                // #203 round 3: an attached row names its volume on the page ("The Amazing
                // Spider-Man '96 · Annual #1") — seven volumes' "#1" were indistinguishable.
                attachmentName: (issue as any).attachedVolumeId ? ((issue as any).attachedVolume?.name ?? null) : null,
                // Sorting by release date on the page (annuals fall in between the issues).
                releaseDate: issue.releaseDate ?? null,
                isCollected,
                collectionName: isCollected ? (issue as any).attachedVolume?.name ?? null : null,
                // #257: the edition a book belongs to — the page gives every edition its own shelf.
                collectionId: isCollected ? issue.attachedVolumeId ?? null : null,
                // #203 COLLECTED coverage: which run issues this book reprints ("1-6, 8"), books only.
                coversIssues: isCollected ? ((issue as any).coversIssues ?? null) : null,
                // Issue #200: normalize vulgar fractions ("½" → 0.5) or parseFloat yields NaN,
                // which serializes to null and turned half-issue requests into "#null" searches.
                // The raw number rides along so the page can always fall back to a real string.
                parsedNum: parseFloat(normalizeFractionNumbers(issue.number)),
                number: issue.number,
                fullPath: issue.filePath,
                coverUrl: finalIssueCoverUrl, 
                writers: safeParse(issue.writers), 
                artists: safeParse(issue.artists), 
                characters: safeParse(issue.characters),
                genres: safeParse((issue as any).genres), 
                storyArcs: safeParse((issue as any).storyArcs), 
                isRead: prog.isRead, 
                readProgress: prog.readProgress
            };

            // A collected edition is its own shelf, never part of the run: it must not swell the
            // issue count, and it must not read as a missing issue when it isn't owned.
            if (isCollected) {
                if (issue.filePath && existingPaths.has(issue.filePath)) collectedEditions.push(formatted as OwnedSeriesIssueRow);
                else if (issue.metadataId && !issue.metadataId.startsWith('unmatched_')) missingCollectedEditions.push(formatted);
            }
            else if (isSpecial) {
                if (issue.filePath && existingPaths.has(issue.filePath)) specials.push(formatted as OwnedSeriesIssueRow);
                else if (issue.metadataId && !issue.metadataId.startsWith('unmatched_')) missingSpecials.push(formatted);
            }
            // (On an owned shelf - the file is on disk - fullPath is that path.)
            else if (issue.filePath && existingPaths.has(issue.filePath)) downloadedIssues.push(formatted as OwnedSeriesIssueRow);
            else if (issue.metadataId && !issue.metadataId.startsWith('unmatched_')) missingIssues.push(formatted);
        }

        // #239: a collected volume kept as its own series ("Leave it as its own series") lists ITS
        // books on this shelf. One row per book: the parent holds no skeletons for them, and a copy
        // the parent's lane does own (a file-backed lane row) wins over the child's for the same
        // provider issue. Owned books open in the child's folder; missing ones keep their Request.
        // #255: a Special kept as its own series lists its books in the Specials section the same way.
        const keptAttachments = await prisma.attachedVolume.findMany({ where: { seriesId: seriesRecord.id, kind: { in: ['COLLECTED', 'SPECIAL'] }, retained: true } });
        for (const attachment of keptAttachments) {
            const keptSpecial = attachment.kind === 'SPECIAL';
            const [owns, misses] = keptSpecial ? [specials, missingSpecials] : [collectedEditions, missingCollectedEditions];
            const laneRows = existingIssues.filter(i => i.attachedVolumeId === attachment.id && i.metadataId);
            const parentOwns = new Set(laneRows.filter(i => i.filePath && existingPaths.has(i.filePath)).map(i => i.metadataId));
            for (const child of await retainedChildren(attachment)) {
                // The child can live in a library this viewer can't open; its books stay off the shelf then.
                if (!canAccessPath(accessiblePaths, child.folderPath)) continue;
                // Only the child's own books: rows of an attachment of the child's are named by that lane,
                // not as collected editions, so Standardize and the shelf agree.
                const books = await prisma.issue.findMany({ where: { seriesId: child.id, isAnnual: false, attachedVolumeId: null } });
                const onDisk = new Set<string>();
                await Promise.all(books.filter(b => b.filePath).map(async b => {
                    try { await fs.promises.access(b.filePath!); onDisk.add(b.id); } catch { /* gone */ }
                }));
                const progress = userId && books.length > 0
                    ? await prisma.readProgress.findMany({ where: { userId, issueId: { in: books.map(b => b.id) } } })
                    : [];
                const progressById = new Map(progress.map(p => [p.issueId, p]));

                for (const book of books) {
                    const owned = onDisk.has(book.id);
                    const providerId = book.metadataId && !book.metadataId.startsWith('unmatched_') ? book.metadataId : null;
                    if (!owned && !providerId) continue;
                    if (providerId && parentOwns.has(providerId)) continue;
                    // The parent's own skeleton for this book (from before Leave, or one a provider only
                    // answered later) stands unless the child actually owns the book.
                    const parentSkeleton = providerId ? laneRows.find(i => i.metadataId === providerId) : undefined;
                    if (parentSkeleton) {
                        if (!owned) continue;
                        const at = misses.findIndex(m => m.id === parentSkeleton.id);
                        if (at >= 0) misses.splice(at, 1);
                    }
                    const p = progressById.get(book.id);
                    const total = p?.totalPages && !isNaN(p.totalPages) ? p.totalPages : 0;
                    const formatted: SeriesIssueRow = {
                        id: book.id,
                        cvId: providerId ? parseInt(providerId) : null,
                        isUnmatched: !providerId,
                        name: book.name || (keptSpecial ? `${child.name} #${book.number}` : `${child.name} Vol. ${book.number}`),
                        isAnnual: false,
                        isSpecial: keptSpecial,
                        specialName: keptSpecial ? (attachment.name ?? child.name) : null,
                        attachedVolumeId: null,
                        attachmentName: null,
                        releaseDate: book.releaseDate ?? null,
                        isCollected: !keptSpecial,
                        collectionName: keptSpecial ? null : (attachment.name ?? child.name),
                        // #257: a kept edition's books share its shelf with the parent's rows of it.
                        collectionId: keptSpecial ? null : attachment.id,
                        coversIssues: keptSpecial ? null : (book.coversIssues ?? null),
                        parsedNum: parseFloat(normalizeFractionNumbers(book.number)),
                        number: book.number,
                        fullPath: owned ? book.filePath : null,
                        coverUrl: issueCoverUrl(book, owned),
                        writers: safeParse(book.writers),
                        artists: safeParse(book.artists),
                        characters: safeParse(book.characters),
                        genres: safeParse(book.genres),
                        storyArcs: safeParse(book.storyArcs),
                        isRead: p?.isCompleted ?? false,
                        readProgress: total > 0 ? ((p?.currentPage ?? 0) / total) * 100 : 0,
                        // The series the book lives in: the shelf links there and reads from its folder.
                        retainedSeries: child,
                    };
                    if (owned) owns.push(formatted as OwnedSeriesIssueRow);
                    else misses.push(formatted);
                }
            }
        }
    }

    // #203 COLLECTED coverage (field report by robotshavehearts2): an OWNED collected book that
    // says which run issues it reprints takes those issues out of "missing" — you have the story,
    // just not the single. They move to `coveredIssues`, each naming the book that covers it, so a
    // page can still show them (and a request can still be made deliberately). Coverage names
    // main-run numbers only; annuals are never covered by it.
    const coveredIssues: CoveredIssueRow[] = [];
    const coveringBooks = collectedEditions
        .filter(b => typeof b.coversIssues === 'string' && b.coversIssues.trim())
        .map(b => ({ book: b, set: expandCoverage(b.coversIssues) }))
        .filter(({ set }) => set.length > 0);
    if (coveringBooks.length > 0 && missingIssues.length > 0) {
        const stillMissing: SeriesIssueRow[] = [];
        for (const m of missingIssues) {
            const hit = m.isAnnual ? undefined : coveringBooks.find(({ set }) => isCovered(m.number, set));
            if (hit) {
                coveredIssues.push({ ...m, coveredBy: { id: hit.book.id, number: hit.book.number, name: hit.book.name, collectionName: hit.book.collectionName } });
            } else {
                stillMissing.push(m);
            }
        }
        missingIssues.length = 0;
        missingIssues.push(...stillMissing);
    }

    // #203: annuals read AFTER the main run (Mylar-style), then by number within each domain.
    const domainThenNumber = (a: SeriesIssueRow, b: SeriesIssueRow) =>
        ((a.isAnnual ? 1 : 0) - (b.isAnnual ? 1 : 0)) || ((a.parsedNum ?? 0) - (b.parsedNum ?? 0));
    downloadedIssues.sort(domainThenNumber);
    missingIssues.sort(domainThenNumber);
    coveredIssues.sort(domainThenNumber);
    // Collections read in the order the user numbered them — that curation IS the reading order.
    const byNumber = (a: SeriesIssueRow, b: SeriesIssueRow) => (a.parsedNum ?? 0) - (b.parsedNum ?? 0);
    collectedEditions.sort(byNumber);
    missingCollectedEditions.sort(byNumber);
    specials.sort(domainThenNumber);
    missingSpecials.sort(domainThenNumber);
    
    const finalSeriesCoverUrl = seriesRecord?.coverUrl && (seriesRecord.coverUrl.startsWith('http') || seriesRecord.coverUrl.match(/^[a-zA-Z]:\\/))
        ? `/api/library/cover?path=${encodeURIComponent(seriesRecord.coverUrl)}` 
        : seriesRecord?.coverUrl || null;

    // --- NEW: Inject metadataId and metadataSource to fully support Metron routing on the frontend ---
    return NextResponse.json({
      id: seriesRecord?.id || null,
      isFavorite,
      isFollowing,
      cvId: (seriesRecord?.metadataId && !seriesRecord.metadataId.startsWith('unmatched_')) ? parseInt(seriesRecord.metadataId) : null,
      metadataId: seriesRecord?.metadataId || null,
      metadataSource: seriesRecord?.metadataSource || 'COMICVINE',
      seriesName: seriesRecord?.name?.trim() || path.basename(folderPath).replace(/\s\(\d{4}\)$/, ""),
      publisher: seriesRecord?.publisher || null, 
      year: seriesRecord?.year || null,
      status: seriesRecord?.status || null,
      bookType: seriesRecord?.bookType || null,
      bookTypeSource: seriesRecord?.bookTypeSource || null,
      monitored: seriesRecord?.monitored || false,
      isManga: seriesRecord?.isManga || false,
      mangaType: seriesRecord?.mangaType || null,
      mangaTypeSource: seriesRecord?.mangaTypeSource || null,
      // beta.049: who set the MangaUpdates link (Edit Info's picker), for a manga series only.
      mangaLinkBy: seriesRecord?.isManga ? seriesRecord?.mangaLinkBy ?? null : null,
      // beta.048: the MangaUpdates link's record, for a manga series only; its synopsis sanitised like ours.
      mangaInfo: (() => {
          const info = mangaInfoView(seriesRecord);
          return info ? { ...info, description: sanitizeDescription(info.description, null) || null } : null;
      })(),
      // Sanitize provider HTML before it reaches the dangerouslySetInnerHTML synopsis sink (stored
      // XSS), resolving provider-relative wiki links so they stop 404ing on the Omnibus origin.
      description: sanitizeDescription(seriesRecord?.description, providerWikiBase(seriesRecord?.metadataSource)) || null,
      universe: seriesRecord?.universe || null,
      // Series-level genres (Metron genres / CV volume concepts, issue #180) — JSON array string in the DB.
      genres: safeParse((seriesRecord as any)?.genres),
      seriesGroup: (seriesRecord as any)?.seriesGroup || null,
      matchState: seriesRecord?.matchState || 'UNMATCHED',
      path: folderPath,
      coverUrl: finalSeriesCoverUrl,
      hasCustomCover: (seriesRecord as any)?.hasCustomCover || false,
      // Manual-edits lock state — the metadata editor shows it and offers the unlock (issue #194 (f)).
      hasCustomMetadata: (seriesRecord as any)?.hasCustomMetadata || false,
      // #199 ComicInfo defaults for the series editor: raw scalars, list columns as parsed arrays
      // (the editor joins them for display), blackAndWhite as the tri-state boolean|null.
      comicInfo: {
        imprint: (seriesRecord as any)?.imprint || null,
        format: (seriesRecord as any)?.format || null,
        languageISO: (seriesRecord as any)?.languageISO || null,
        ageRating: (seriesRecord as any)?.ageRating || null,
        communityRating: (seriesRecord as any)?.communityRating ?? null,
        blackAndWhite: (seriesRecord as any)?.blackAndWhite ?? null,
        gtin: (seriesRecord as any)?.gtin || null,
        notes: (seriesRecord as any)?.notes || null,
        scanInformation: (seriesRecord as any)?.scanInformation || null,
        review: (seriesRecord as any)?.review || null,
        mainCharacterOrTeam: (seriesRecord as any)?.mainCharacterOrTeam || null,
        alternateSeries: (seriesRecord as any)?.alternateSeries || null,
        alternateNumber: (seriesRecord as any)?.alternateNumber || null,
        alternateCount: (seriesRecord as any)?.alternateCount ?? null,
        storyArcNumber: (seriesRecord as any)?.storyArcNumber || null,
        // genres also lives top-level (older consumers); duplicated here so the editor's seed →
        // save round-trip can't clear a provider-synced value it never displayed.
        genres: safeParse((seriesRecord as any)?.genres),
        writers: safeParse((seriesRecord as any)?.writers),
        artists: safeParse((seriesRecord as any)?.artists),
        coverArtists: safeParse((seriesRecord as any)?.coverArtists),
        colorists: safeParse((seriesRecord as any)?.colorists),
        letterers: safeParse((seriesRecord as any)?.letterers),
        characters: safeParse((seriesRecord as any)?.characters),
        teams: safeParse((seriesRecord as any)?.teams),
        locations: safeParse((seriesRecord as any)?.locations),
        storyArcs: safeParse((seriesRecord as any)?.storyArcs),
        inker: safeParse((seriesRecord as any)?.inker),
        editor: safeParse((seriesRecord as any)?.editor),
        translator: safeParse((seriesRecord as any)?.translator),
        tags: safeParse((seriesRecord as any)?.tags),
      },
      downloadedIssues,
      missingIssues,
      coveredIssues,
      collectedEditions,
      missingCollectedEditions,
      specials,
      missingSpecials,
      duplicates: duplicatesList
    } satisfies SeriesPayload);

  } catch (error) {
    Logger.log(`[Series API] Fatal Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function DELETE(request: Request) {
    try {
        const authOptions = await getAuthOptions();
        const session = await getServerSession(authOptions);
        if (session?.user?.role !== 'ADMIN') return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
        
        const { seriesIds, deleteFiles } = await request.json();
        const seriesToDelete = await prisma.series.findMany({ where: { id: { in: seriesIds } } });
        
        await prisma.issue.deleteMany({ where: { seriesId: { in: seriesIds } } });
        await prisma.series.deleteMany({ where: { id: { in: seriesIds } } });
        
        const deletedPaths: string[] = [];
        const refusedPaths: string[] = [];
        if (deleteFiles) {
            // Only a folder strictly inside a library is removed - never a library root, never a
            // folder elsewhere on disk, whatever the series row holds. beta.069: nor one that holds
            // the folder of a series that isn't being deleted (a publisher's, for a comic loose in it).
            const libraryRoots = (await prisma.library.findMany()).map(l => l.path);
            const others = await otherSeriesFolders(seriesIds);
            for (const series of seriesToDelete) {
                if (!series.folderPath || !fs.existsSync(series.folderPath)) continue;
                if (!isInsideLibraryRoot(series.folderPath, libraryRoots)) {
                    Logger.log(`[Series API] Not deleting "${series.folderPath}" for series ${series.id}: it isn't a folder inside a library.`, 'warn');
                    refusedPaths.push(series.folderPath);
                    continue;
                }
                const shared = sharedFolderAmong(series.folderPath, libraryRoots, others);
                if (shared) {
                    Logger.log(`[Series API] Not deleting "${series.folderPath}" for series ${series.id}: ${sharedFolderReason(shared)}.`, 'warn');
                    refusedPaths.push(series.folderPath);
                    continue;
                }
                await fs.remove(series.folderPath);
                deletedPaths.push(series.folderPath);
            }
        }

        await AuditLogger.log('DELETE_SERIES', {
            seriesIds,
            seriesNames: seriesToDelete.map(s => s.name),
            deletedPhysicalFiles: deleteFiles,
            deletedPaths,
            refusedPaths
        }, session.user.id);

        return NextResponse.json({ success: true, keptFolders: refusedPaths });
    } catch (error: unknown) {
        Logger.log(`[Library Series API] Delete Error: ${getErrorMessage(error)}`, 'error');
        return NextResponse.json({ error: "Deletion failed" }, { status: 500 });
    }
}