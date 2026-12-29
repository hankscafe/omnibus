// The series dialog's save (moved out of api/library/update/route.ts in v1.4.12-beta.043, unchanged), so
// the library's bulk Manga / Comic action runs exactly what the dialog runs for each series: the library
// move, the folder rename, the issue paths and the ComicInfo embed. The route keeps the admin check.
// src/app/api/library/update/route.ts
import { isMangaType } from '@/lib/manga-type';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import fs from 'fs-extra';
import path from 'path';
import { revalidatePath, revalidateTag } from 'next/cache';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { omnibusQueue } from '@/lib/queue';
import { resolveWriteToFile } from '@/lib/comicinfo-writes';
import { AuditLogger } from '@/lib/audit-logger';
import { safeRelocateFolder } from '@/lib/utils/safe-fs';
import { comicInfoDefaultsUpdateFragment } from '@/lib/utils/comicinfo-fields';
import { seriesFolderSegments } from '@/lib/utils/naming';
import { BOOK_TYPES } from '@/lib/book-type';
import { isInsideLibraryRoot } from '@/lib/utils/paths';
import { sharedFolder, sharedFolderReason } from '@/lib/series-folder';
import { mangaVerdictKey, setAdminMangaVerdict } from '@/lib/manga-verdict';

type LibraryRow = { id: string; path: string; isDefault: boolean; isManga: boolean };

/** The library a saved series belongs in. A series stays in its own library - the one recorded on
 *  it, else the one whose folder holds it - unless this save changes its manga flag and its library
 *  is of the other kind: then it goes to the default library of the new kind, when there is one. A
 *  new series goes to the default library of its kind. Any save used to send a series in a second
 *  comics library to the default one. */
function seriesLibrary<L extends LibraryRow>(
    libraries: L[],
    existing: { libraryId: string | null; isManga: boolean } | null,
    currentPath: string,
    isManga: boolean,
): L | undefined {
    const holding = libraries
        .filter(l => isInsideLibraryRoot(currentPath, [l.path]))
        .sort((a, b) => b.path.length - a.path.length)[0];
    const own = existing ? (libraries.find(l => l.id === existing.libraryId) ?? holding) : undefined;
    if (own && (!!existing?.isManga === isManga || !!own.isManga === isManga)) return own;
    const ofKind = libraries.find(l => l.isDefault && !!l.isManga === isManga) ?? libraries.find(l => !!l.isManga === isManga);
    return ofKind ?? own ?? libraries[0];
}

export interface SeriesEditOptions {
    /** A save for the manga flag alone (the bulk action, Manga check): the flag is the admin's even when it is
     *  already the stored one - and then nothing but that is written. */
    claimMangaFlag?: boolean;
}

/** Saves a series edit as the dialog sends it (the caller has checked the user is an admin). */
/** The dialog's JSON body, as `request.json()` gives it. */
export type SeriesEditBody = Awaited<ReturnType<Request['json']>>;

export async function applySeriesEdit(body: SeriesEditBody, userId: string, opts: SeriesEditOptions = {}): Promise<NextResponse> {
    const { currentPath, name, year, publisher, cvId, monitored, isManga, status, bookType, mangaType, seriesGroup,
            description, universe, imprint, writeToFile, lockMetadata, clearCustomMetadata } = body;
    // #199 ComicInfo defaults from the series editor's Credits/Story & Tags/Details tabs — the
    // shared fragment (also used by match-series) converts + validates them; absent keys touch
    // nothing, so callers that never send these fields (Edit Info modal, scripts) are unaffected.
    const comicInfoFrag = comicInfoDefaultsUpdateFragment(body);

    // Unlock (issue #194 (f), series side): clears the manual-edits lock so provider syncs may
    // refresh this series' narrative fields again. Mirrors the per-issue unlock; nothing else in
    // the payload is touched on this path.
    if (clearCustomMetadata === true) {
        const record = await prisma.series.findFirst({ where: { folderPath: currentPath } });
        if (!record) return NextResponse.json({ error: "Series not found." }, { status: 404 });
        await prisma.series.update({ where: { id: record.id }, data: { hasCustomMetadata: false } });
        await AuditLogger.log('RESTORE_SERIES_DEFAULTS', { seriesName: record.name, scope: 'lock' }, userId);
        return NextResponse.json({ success: true, unlocked: true });
    }

    // The admin's book type (src/lib/book-type.ts): a Mylar value is their choice, null hands it back
    // to the files and Metron, and anything else - including no bookType at all - leaves it alone.
    const bookTypeGiven = bookType === null || (BOOK_TYPES as readonly string[]).includes(bookType);
    const parsedBookType: string | null = bookTypeGiven ? bookType : null;
    // beta.036: the admin's manga type (src/lib/manga-type.ts), the same way: a type is their choice,
    // null hands it back to the genres and AniList, anything else leaves it alone.
    const mangaTypeGiven = mangaType === null || isMangaType(mangaType);
    const parsedMangaType: string | null = mangaTypeGiven ? mangaType : null;

    const existingRecord = await prisma.series.findFirst({
        where: { folderPath: currentPath }
    });

    // A field the body leaves out keeps its stored value - a save sends what it edits, and a
    // partial body used to blank the rest ("Unknown Series", this year, no publisher) and move the
    // folder to match. A blank name or a year that isn't one is left out the same way. A new series
    // (no record) gets the old defaults.
    const flag = (v: unknown) => v === true || v === 'true' || v === 'on' || v === 1;
    const sentName = typeof name === 'string' && name.trim() ? name.trim() : null;
    const sentYear = parseInt(year) || null;
    const parsedIsManga = isManga !== undefined ? flag(isManga) : !!existingRecord?.isManga;
    const parsedMonitored = monitored !== undefined ? flag(monitored) : !!existingRecord?.monitored;
    const effectivePublisher = publisher !== undefined ? (publisher || null) : (existingRecord?.publisher ?? null);
    const parsedYear = sentYear ?? existingRecord?.year ?? new Date().getFullYear();
    const cleanName = sentName ?? existingRecord?.name ?? "Unknown Series";

    // beta.069: the bulk action or "Keep" on a series already of that kind writes the claim alone - decided
    // before anything looks at the folder. It used to come after the move, so a folder that doesn't follow
    // the naming pattern was renamed and its files' ComicInfo rewritten all the same.
    if (existingRecord && opts.claimMangaFlag && parsedIsManga === !!existingRecord.isManga) {
        const claims = existingRecord.isMangaSource !== 'ADMIN';
        if (claims) {
            await prisma.series.update({ where: { id: existingRecord.id }, data: { isMangaSource: 'ADMIN' } });
            await setAdminMangaVerdict(mangaVerdictKey(existingRecord.metadataSource, existingRecord.metadataId), parsedIsManga);
        }
        return NextResponse.json({ success: true, newPath: currentPath.replace(/\\/g, '/'), changed: claims });
    }

    const libraries = await prisma.library.findMany();
    const targetLib = seriesLibrary(libraries, existingRecord, currentPath, parsedIsManga);
    if (!targetLib) return NextResponse.json({ error: "No libraries configured in Settings." }, { status: 400 });

    const libraryRoot = targetLib.path;

    const settings = await prisma.systemSetting.findMany();
    const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
    const folderPattern = config.folder_naming_pattern || "{Publisher}/{Series} ({Year})";

    // Universe/Series Group aren't edited by the basic modal, so resolve them from the existing
    // series record — otherwise a folder pattern using {UniverseName}/{SeriesGroup} would have
    // those subfolders stripped on a routine name/year/publisher edit. seriesGroup may also be
    // supplied explicitly (the metadata editor) and takes precedence when provided.
    const effectiveSeriesGroup = (seriesGroup !== undefined ? seriesGroup : existingRecord?.seriesGroup) || "";
    const effectiveImprint = imprint !== undefined ? imprint : existingRecord?.imprint;

    const folderParts = seriesFolderSegments(folderPattern, {
        publisher: effectivePublisher, series: cleanName, seriesYear: parsedYear,
        universe: existingRecord?.universe, seriesGroup: effectiveSeriesGroup, imprint: effectiveImprint,
    });
    if (!folderParts) {
        return NextResponse.json({ error: "The folder naming pattern doesn't produce a folder inside the library for this series. Check Settings > Library & Files." }, { status: 400 });
    }
    const newPath = path.join(libraryRoot, ...folderParts).replace(/\\/g, '/');
    let activePath = currentPath.replace(/\\/g, '/');

    // beta.069: a folder that isn't this series' alone (a library's main folder, a publisher's with other
    // series in it) stays where it is, and so does the series' library. The rest is saved.
    const shared = activePath.toLowerCase() !== newPath.toLowerCase()
        ? await sharedFolder(activePath, libraries.map(l => l.path), existingRecord ? [existingRecord.id] : [])
        : null;
    if (shared) Logger.log(`[Library Update] "${activePath}" stays where it is: ${sharedFolderReason(shared)}.`, 'warn');
    const libraryId = shared && existingRecord ? existingRecord.libraryId : targetLib.id;

    if (!shared && activePath.toLowerCase() !== newPath.toLowerCase()) {
        if (fs.existsSync(activePath)) {
            // Merge into the destination without overwriting — NEVER delete a pre-existing target folder
            // (fs.move with overwrite:true wipes it wholesale). Conflicting files are left in place.
            const { conflicts } = await safeRelocateFolder(activePath, newPath, libraryRoot);
            if (conflicts > 0) {
                Logger.log(`[Library Update] Folder relocate left ${conflicts} conflicting file(s) un-moved in ${activePath}.`, 'warn');
            }
            activePath = newPath;
        } else {
            activePath = newPath;
        }
    }

    const parsedCvId = cvId ? parseInt(cvId) : null;

    // A zero-change save must be inert (issue #194 (f), series side): the metadata editor always
    // sends lockMetadata, so an unconditional stamp locked the series against provider syncs on a
    // no-op Save — and the unconditional embed below rewrote EVERY archive's ComicInfo.xml in the
    // series for nothing. Diff first; the lock only engages when a narrative field genuinely
    // changed (that's what the lock protects), and nothing at all is written on a true no-op.
    const norm = (v: unknown) => (v === '' || v === undefined || v === null ? null : v);
    let narrativeChanged = false;
    let identityChanged = false;
    let anyChange = true; // series-create path below always counts as a change
    // Choosing the type that is already there counts too, when something else put it there: it is
    // the admin's from now on, and no file or Metron replaces it.
    const bookTypeChanged = bookTypeGiven && !!existingRecord && (
        (parsedBookType ?? null) !== (existingRecord.bookType ?? null) ||
        (parsedBookType !== null && existingRecord.bookTypeSource !== 'ADMIN'));
    const mangaTypeChanged = mangaTypeGiven && !!existingRecord && (
        (parsedMangaType ?? null) !== (existingRecord.mangaType ?? null) ||
        (parsedMangaType !== null && existingRecord.mangaTypeSource !== 'ADMIN'));
    // beta.043: the manga flag becomes the admin's (Series.isMangaSource = ADMIN, never replaced by
    // detection or library placement) when this save changes it - the dialogs always send it, so a save
    // that leaves it alone claims nothing. (opts.claimMangaFlag on an unchanged flag was answered above.)
    const mangaFlagClaimed = isManga !== undefined && !!existingRecord && parsedIsManga !== existingRecord.isManga;

    if (existingRecord) {
        narrativeChanged =
            (description !== undefined && norm(description) !== norm(existingRecord.description)) ||
            (universe !== undefined && norm(universe) !== norm(existingRecord.universe)) ||
            (seriesGroup !== undefined && norm(seriesGroup) !== norm(existingRecord.seriesGroup)) ||
            // #199: a changed ComicInfo default is manual curation too — it engages the lock and
            // defeats the no-op guard. Stored and new values share the same conversion (the shared
            // fragment wrote both), so plain normalized comparison is exact.
            Object.entries(comicInfoFrag).some(([col, v]) => norm(v) !== norm((existingRecord as Record<string, unknown>)[col]));
        identityChanged =
            cleanName !== existingRecord.name ||
            parsedYear !== existingRecord.year ||
            norm(effectivePublisher) !== norm(existingRecord.publisher) ||
            parsedMonitored !== !!existingRecord.monitored ||
            parsedIsManga !== existingRecord.isManga ||
            (status ? status !== existingRecord.status : false) ||
            bookTypeChanged ||
            mangaTypeChanged ||
            (parsedCvId !== null && parsedCvId.toString() !== existingRecord.metadataId) ||
            libraryId !== existingRecord.libraryId;
        const pathChanged = currentPath.replace(/\\/g, '/').toLowerCase() !== activePath.toLowerCase();
        anyChange = narrativeChanged || identityChanged || pathChanged;
    }

    if (existingRecord && !anyChange) {
        await AuditLogger.log('UPDATE_SERIES_METADATA', {
            seriesName: cleanName, oldPath: currentPath, newPath: activePath, changed: false,
        }, userId);
        return NextResponse.json({ success: true, newPath: activePath, changed: false });
    }

    if (existingRecord) {
        const newMetadataId = parsedCvId !== null ? parsedCvId.toString() : existingRecord.metadataId;
        const isCv = existingRecord.metadataSource === 'COMICVINE';
        const isMetron = existingRecord.metadataSource === 'METRON';

        await prisma.series.update({
            where: { id: existingRecord.id },
            data: {
                name: cleanName,
                year: parsedYear,
                publisher: effectivePublisher,
                folderPath: activePath,
                monitored: parsedMonitored,
                isManga: parsedIsManga,
                metadataId: newMetadataId,
                cvId: parsedCvId !== null && isCv ? parsedCvId : existingRecord.cvId,
                metronId: parsedCvId !== null && isMetron ? parsedCvId : existingRecord.metronId,
                metadataSource: existingRecord.metadataSource || 'COMICVINE',
                libraryId,
                status: status || existingRecord.status,
                ...(bookTypeChanged ? { bookType: parsedBookType, bookTypeSource: parsedBookType ? 'ADMIN' : null } : {}),
                ...(mangaTypeChanged ? { mangaType: parsedMangaType, mangaTypeSource: parsedMangaType ? 'ADMIN' : null } : {}),
                ...(mangaFlagClaimed ? { isMangaSource: 'ADMIN' } : {}),
                ...(seriesGroup !== undefined ? { seriesGroup: seriesGroup || null } : {}),
                ...(description !== undefined ? { description: description || null } : {}),
                ...(universe !== undefined ? { universe: universe || null } : {}),
                ...comicInfoFrag,
                // Only the rich metadata editor locks the series against auto-sync — and only
                // when a narrative field actually changed; identity-only and no-op saves leave
                // sync behavior unchanged (the basic Edit Info modal never sends lockMetadata).
                ...(lockMetadata && narrativeChanged ? { hasCustomMetadata: true } : {})
            }
        });

        if (mangaFlagClaimed) {
            // Discover, For You and the requests follow the admin for this volume (beta.044).
            await setAdminMangaVerdict(mangaVerdictKey(existingRecord.metadataSource, newMetadataId), parsedIsManga);
        }

        if (mangaTypeChanged && parsedMangaType === null) {
            const { queueMangaTypeFill } = await import('@/lib/manga-type-fill');
            await queueMangaTypeFill();
        }

        if (currentPath.replace(/\\/g, '/').toLowerCase() !== activePath.toLowerCase()) {
            const issues = await prisma.issue.findMany({ where: { seriesId: existingRecord.id } });
            const pathUpdates = [];
            for (const issue of issues) {
                if (issue.filePath) {
                    const fileName = path.basename(issue.filePath);
                    const updatedFilePath = path.join(activePath, fileName).replace(/\\/g, '/');
                    pathUpdates.push(prisma.issue.update({
                        where: { id: issue.id },
                        data: { filePath: updatedFilePath }
                    }));
                }
            }
            if (pathUpdates.length > 0) {
                await prisma.$transaction(pathUpdates).catch((err) => {
                    Logger.log(`Path updates transaction failed: ${getErrorMessage(err)}`, 'error');
                });
            }
        }

        // Embed manual changes into the files' ComicInfo.xml — unless the admin chose "keep in
        // Omnibus". The per-edit toggle (writeToFile) wins; otherwise the global default applies.
        if (await resolveWriteToFile(writeToFile)) {
            try {
                await omnibusQueue.add('EMBED_METADATA', { type: 'EMBED_METADATA', seriesId: existingRecord.id }, {
                    jobId: `EMBED_META_${existingRecord.id}_${Date.now()}`
                });
                Logger.log(`[Metadata] Queued XML injection for manually edited series: ${cleanName}`, 'info');
            } catch (e) {}
        }

    } else if (parsedCvId) {
        await prisma.series.upsert({
            where: { metadataSource_metadataId: { metadataSource: 'COMICVINE', metadataId: parsedCvId.toString() } },
            update: {
                name: cleanName, year: parsedYear, publisher: effectivePublisher,
                folderPath: activePath, monitored: parsedMonitored, isManga: parsedIsManga, libraryId: targetLib.id,
                status: status || undefined,
                ...(parsedBookType ? { bookType: parsedBookType, bookTypeSource: 'ADMIN' } : {}),
                ...(isManga !== undefined ? { isMangaSource: 'ADMIN' } : {}),
                // imprint rides in comicInfoFrag (trimmed; blank clears it).
                ...comicInfoFrag
            },
            create: {
                metadataId: parsedCvId.toString(), metadataSource: 'COMICVINE', matchState: 'MATCHED', name: cleanName, year: parsedYear, publisher: effectivePublisher,
                folderPath: activePath, monitored: parsedMonitored, isManga: parsedIsManga, libraryId: targetLib.id,
                status: status || 'Ongoing',
                bookType: parsedBookType,
                bookTypeSource: parsedBookType ? 'ADMIN' : null,
                isMangaSource: isManga !== undefined ? 'ADMIN' : null,
                ...comicInfoFrag
            }
        });
        if (isManga !== undefined) await setAdminMangaVerdict(mangaVerdictKey('COMICVINE', parsedCvId), parsedIsManga);
    }

    revalidateTag('library');
    revalidatePath('/library');
    revalidatePath('/library/series');

    await AuditLogger.log('UPDATE_SERIES_METADATA', { 
        seriesName: cleanName, 
        oldPath: currentPath,
        newPath: activePath
    }, userId);

    return NextResponse.json({
        success: true, newPath: activePath, changed: true,
        ...(shared ? { folderKept: `The folder stayed where it is: ${sharedFolderReason(shared)}.` } : {}),
    });

}
