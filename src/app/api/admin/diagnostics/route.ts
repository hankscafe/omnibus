// src/app/api/admin/diagnostics/route.ts
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import fs from 'fs-extra';
import path from 'path';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { Logger } from '@/lib/logger'; 
import { errorCode, getErrorMessage } from '@/lib/utils/error';
import { AuditLogger } from '@/lib/audit-logger';
import { ENGINE_URL, engineHeaders } from '@/lib/engine';
import { inspectOrphans, libraryPath, moveOrphan, unconfirmedOnlyCopies } from '@/lib/diagnostics-orphans';
import { LibraryScanner } from '@/lib/library-scanner';
import { findDuplicateGroups } from '@/lib/duplicate-detector';
import type { CorruptedFile, DiagnosticsScanReply, GhostRow } from '@/types/api/diagnostics';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
    try {
        const authOptions = await getAuthOptions();
        const session = await getServerSession(authOptions);
        if (session?.user?.role !== 'ADMIN') return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

        const userId = session.user.id;
        const { action, payload } = await request.json();

        // --- RUST OFFLOADED SCAN: GHOST RECORDS ---
        if (action === 'scan-ghosts') {
            Logger.log("[UI Job] Manual Ghost Record scan started via Rust Engine...", "info");
            
            const rustResponse = await fetch(ENGINE_URL + '/api/diagnostics/ghosts', { method: 'POST', headers: engineHeaders() });
            if (!rustResponse.ok) throw new Error(`Rust engine diagnostics endpoint returned status: ${rustResponse.status}`);

            // Re-fetch calculations from DB now that Rust background thread has safely evaluated everything
            const series = await prisma.series.findMany();
            const issues = await prisma.issue.findMany({ include: { series: true } });

            const activeRequests = await prisma.request.findMany({
                where: { status: { notIn: ['COMPLETED', 'IMPORTED', 'CANCELLED'] } },
                select: { volumeId: true }
            });
            const activeReqVolumeIds = new Set(activeRequests.map(r => r.volumeId));

            const ghostSeries = series
                .filter(s => {
                    if (s.folderPath && fs.existsSync(s.folderPath)) return false;
                    if (s.monitored) return false;
                    if (s.metadataId && activeReqVolumeIds.has(s.metadataId)) return false;
                    return true;
                })
                .map((s): GhostRow => ({ id: s.id, type: 'SERIES', name: s.name, path: s.folderPath || 'Missing Path' }));
            
            const ghostIssues = issues
                .filter(i => i.status === 'MISSING') // Rust actively marks missing files as 'MISSING' in the DB
                .map((i): GhostRow => ({ id: i.id, type: 'ISSUE', name: `${i.series?.name} #${i.number}`, path: i.filePath }));

            const totalGhosts = ghostSeries.length + ghostIssues.length;
            Logger.log(`Manual Ghost Scan complete via Rust. Found ${totalGhosts} issues.`, totalGhosts > 0 ? "warn" : "success");

            // The scan is a state mutation (it flips missing issues to status='MISSING' in the engine),
            // so record who ran it and what it flagged — the purge below is already audited, this covers
            // the detection step.
            await AuditLogger.log('GHOST_SCAN', { seriesFlagged: ghostSeries.length, issuesFlaggedMissing: ghostIssues.length }, userId).catch(() => {});

            return NextResponse.json({ ghosts: [...ghostSeries, ...ghostIssues] } satisfies DiagnosticsScanReply);
        }

        // --- RUST OFFLOADED SCAN: ORPHANED FILES ---
        if (action === 'scan-orphans') {
            Logger.log("[UI Job] Manual Orphaned File scan started via Rust Engine...", "info");
            
            const rustResponse = await fetch(ENGINE_URL + '/api/diagnostics/orphans', { method: 'POST', headers: engineHeaders() });
            if (!rustResponse.ok) throw new Error(`Rust engine orphan endpoint returned status: ${rustResponse.status}`);
            
            const data = await rustResponse.json();
            if (!data.success) throw new Error("Rust engine orphan scan failed");
            const physicalOrphans: string[] = data.orphaned_files || [];

            // Apply global ignore configurations matching original logic rules
            const configSetting = await prisma.systemSetting.findUnique({ where: { key: 'ignored_orphans' } });
            let ignoredPaths = new Set<string>();
            if (configSetting?.value) {
                try {
                    const parsed = JSON.parse(configSetting.value);
                    if (Array.isArray(parsed)) ignoredPaths = new Set(parsed.map(p => path.normalize(p).toLowerCase()));
                } catch(e) {}
            }

            const filteredOrphans = physicalOrphans.filter(p => {
                const normP = path.normalize(p).toLowerCase();
                return !ignoredPaths.has(normP);
            });

            Logger.log(`Manual Orphan Scan complete via Rust. Found ${filteredOrphans.length} orphaned files.`, filteredOrphans.length > 0 ? "warn" : "success");
            const orphans = await inspectOrphans(filteredOrphans).catch(error => {
                Logger.log(`Orphan inspection unavailable: ${getErrorMessage(error)}`, 'warn');
                return filteredOrphans.map(file => ({
                    path: file, name: path.basename(file), owner: null, hasOtherCopy: false, destinationExists: false,
                }));
            });
            return NextResponse.json({ orphans } satisfies DiagnosticsScanReply);
        }

        // --- RUST OFFLOADED SCAN: ARCHIVE INTEGRITY ---
        if (action === 'scan-integrity') {
            Logger.log("[UI Job] Manual Archive Integrity scan started via Rust Engine...", "info");
            
            const rustResponse = await fetch(ENGINE_URL + '/api/diagnostics/integrity', { method: 'POST', headers: engineHeaders() });
            if (!rustResponse.ok) throw new Error(`Rust engine integrity endpoint returned status: ${rustResponse.status}`);

            // Re-fetch corruptions from DB now that Rust has processed file checks concurrently
            const corruptedIssues = await prisma.issue.findMany({
                where: { status: 'CORRUPTED' },
                include: { series: true }
            });

            const corrupted = corruptedIssues.map((i): CorruptedFile => ({
                id: i.id,
                name: `${i.series?.name} #${i.number}`,
                path: i.filePath,
                error: "Invalid or corrupted zip archive."
            }));

            Logger.log(`Manual Integrity Scan complete via Rust. Found ${corrupted.length} corrupted files.`, corrupted.length > 0 ? "error" : "success");

            // Also a mutation (marks bad archives status='CORRUPTED' in the engine) — audit the run.
            await AuditLogger.log('INTEGRITY_SCAN', { archivesFlaggedCorrupted: corrupted.length }, userId).catch(() => {});

            return NextResponse.json({ corrupted } satisfies DiagnosticsScanReply);
        }

        // --- SCAN: DUPLICATE ISSUES (lightweight DB grouping; shared with the dashboard health check) ---
        if (action === 'scan-duplicates') {
            Logger.log("[UI Job] Manual Duplicate scan started", "info");
            const duplicates = await findDuplicateGroups();
            return NextResponse.json({ duplicates } satisfies DiagnosticsScanReply);
        }

        if (action === 'delete-duplicates') {
            const { idsToDelete, deletePhysical } = payload;

            // Only ever delete files that live under a configured library root (defense-in-depth: the
            // path comes from the DB, but a corrupted row must never let us rm outside the library).
            const libraries = await prisma.library.findMany();
            const authorizedRoots = libraries
                .map(l => path.resolve(l.path).toLowerCase())
                .map(root => root.endsWith(path.sep) ? root : root + path.sep);
            const isAuthorizedChild = (p: string) => {
                const resolved = path.resolve(p).toLowerCase();
                return authorizedRoots.some(root => resolved.startsWith(root) && resolved.length > root.length);
            };

            let filesDeleted = 0;
            for (const id of idsToDelete) {
                const issue = await prisma.issue.findUnique({ where: { id } });
                if (!issue) continue;
                if (deletePhysical && issue.filePath && fs.existsSync(issue.filePath)) {
                    if (isAuthorizedChild(issue.filePath)) {
                        await fs.remove(issue.filePath);
                        filesDeleted++;
                    } else {
                        Logger.log(`[Diagnostics API] Blocked duplicate file deletion outside library roots: ${issue.filePath}`, 'warn');
                    }
                }
                await prisma.issue.delete({ where: { id } });
            }

            await AuditLogger.log('DELETE_DUPLICATE_ISSUES', { issuesDeleted: idsToDelete, filesDeleted }, userId);
            Logger.log(`Resolved duplicates: removed ${idsToDelete.length} record(s), ${filesDeleted} file(s).`, "success");
            return NextResponse.json({ success: true });
        }

        // --- RESOLUTION ACTIONS ---
        if (action === 'delete-ghosts') {
            const { ids, type } = payload; 
            if (type === 'SERIES') {
                await prisma.series.deleteMany({ where: { id: { in: ids } } });
            } else {
                await prisma.issue.deleteMany({ where: { id: { in: ids } } });
            }
            
            await AuditLogger.log('PURGE_GHOST_RECORDS', { type, idsPurged: ids.length }, userId);
            Logger.log(`Purged ghost ${type} records from database.`, "success");
            return NextResponse.json({ success: true });
        }

        if (action === 'move-orphan' || action === 'delete-orphans') {
            const requested: unknown = action === 'move-orphan' ? [payload?.path] : payload?.paths;
            if (!Array.isArray(requested) || !requested.length ||
                !requested.every((file): file is string => typeof file === 'string' && file.length > 0)) {
                return NextResponse.json({ error: "Select an orphaned file." }, { status: 400 });
            }
            const paths = [...new Set(requested)];
            const orphans = await inspectOrphans(paths);
            if (orphans.length !== paths.length) {
                return NextResponse.json({ error: "A selected file is unavailable or is no longer an orphan. Run the scan again." }, { status: 409 });
            }

            const libraries = await prisma.library.findMany({ select: { path: true } });
            const roots = libraries.map(library => library.path);

            if (action === 'move-orphan') {
                const [orphan] = orphans;
                if (!orphan.owner || orphan.owner.id !== payload.seriesId) {
                    return NextResponse.json({ error: "The series match changed. Run the scan again." }, { status: 409 });
                }
                if (orphan.hasOtherCopy) {
                    return NextResponse.json({ error: "The series already has this issue. Run the scan again." }, { status: 409 });
                }
                let originalRetained: boolean;
                try {
                    const result = await moveOrphan(orphan, roots);
                    if (result === 'unsafe') {
                        return NextResponse.json({ error: "The source or destination is unavailable inside the library." }, { status: 409 });
                    }
                    originalRetained = result === 'original-retained';
                } catch (error) {
                    if (errorCode(error) !== 'EEXIST') throw error;
                    return NextResponse.json({ error: "A file with that name already exists in the series folder. The orphan was left in place." }, { status: 409 });
                }

                const scanAccepted = await LibraryScanner.scan(orphan.owner.folderPath);
                await AuditLogger.log('MOVE_ORPHANED_FILE', { path: orphan.path, seriesId: orphan.owner.id, originalRetained }, userId).catch(() => {});
                return NextResponse.json({ success: true, scanAccepted, originalRetained });
            }

            const confirmed: unknown = payload.confirmedOnlyCopies;
            const approved = Array.isArray(confirmed) ? confirmed.filter((file): file is string => typeof file === 'string') : [];
            const onlyCopies = unconfirmedOnlyCopies(orphans, approved);
            if (onlyCopies.length) {
                return NextResponse.json({ onlyCopies }, { status: 409 });
            }

            const targets = await Promise.all(paths.map(file => libraryPath(file, roots, 'file')));
            if (targets.some(target => target === null)) {
                return NextResponse.json({ error: "A selected file is unavailable inside the library. Run the scan again." }, { status: 409 });
            }

            const deletedPaths: string[] = [];
            try {
                for (const [index, target] of targets.entries()) {
                    if (target === null) break;
                    await fs.unlink(target);
                    deletedPaths.push(paths[index]);
                }
            } catch (error) {
                Logger.log(`[Diagnostics] Orphan deletion stopped: ${getErrorMessage(error)}`, 'error');
            }
            await AuditLogger.log('DELETE_ORPHANED_FILES', { filesDeleted: deletedPaths }, userId).catch(() => {});
            return NextResponse.json({ deleted: deletedPaths, success: deletedPaths.length === paths.length });
        }

        if (action === 'ignore-orphans') {
            const { paths } = payload;
            const ignoredSetting = await prisma.systemSetting.findUnique({ where: { key: 'ignored_orphans' } });
            let ignored: string[] = [];
            if (ignoredSetting?.value) {
                try { ignored = JSON.parse(ignoredSetting.value); } catch(e) {}
            }
            
            const newIgnored = Array.from(new Set([...ignored, ...paths]));
            
            await prisma.systemSetting.upsert({
                where: { key: 'ignored_orphans' },
                update: { value: JSON.stringify(newIgnored) },
                create: { key: 'ignored_orphans', value: JSON.stringify(newIgnored) }
            });
            
            await AuditLogger.log('IGNORE_ORPHANED_FILES', { filesIgnored: paths.length }, userId);
            Logger.log(`Added ${paths.length} paths to orphan ignore list.`, "success");
            return NextResponse.json({ success: true });
        }

        return NextResponse.json({ error: "Invalid action" }, { status: 400 });

    } catch (error: unknown) {
        Logger.log(`Diagnostics UI Job Failed: ${getErrorMessage(error)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
    }
}
