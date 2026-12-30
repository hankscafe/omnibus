// src/app/api/admin/restore/route.ts
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { Logger } from '@/lib/logger';
import crypto from 'crypto';
import { getErrorMessage } from '@/lib/utils/error';
import { AuditLogger } from '@/lib/audit-logger';
import { storedFolderProblem } from '@/lib/utils/stored-folder';
import path from 'path';

export async function POST(request: Request) {
    try {
        // 1. Fetch the session unconditionally so it is available globally in this function
        const authOptions = await getAuthOptions();
        const session = await getServerSession(authOptions);

        // 2. Check if the initial setup is complete
        const setupStatus = await prisma.systemSetting.findUnique({ where: { key: 'setup_complete' } });
        
        // 3. Enforce security ONLY if setup is complete
        if (setupStatus?.value === 'true') {
            if (session?.user?.role !== 'ADMIN') {
                return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
            }
        }

        const formData = await request.formData();
        const file = formData.get('file') as File;
        if (!file) return NextResponse.json({ error: "No file uploaded" }, { status: 400 });

        const fileContent = await file.text();
        let backup = JSON.parse(fileContent);

        if (backup.encrypted) {
            try {
                const secret = process.env.NEXTAUTH_SECRET;
                if (!secret || secret === 'change_this_to_a_random_secure_string_123!') {
                    throw new Error("NEXTAUTH_SECRET is missing.");
                }

                const algorithm = 'aes-256-cbc';
                const iv = Buffer.from(backup.iv, 'hex');
                let key: Buffer;

                // VERSION CHECK: Determine which KDF to use
                if (backup.version === "3.0") {
                    const salt = Buffer.from(backup.salt, 'hex');
                    key = crypto.pbkdf2Sync(secret, salt, 100000, 32, 'sha256');
                } else {
                    // Legacy Fallback for older backups (SHA-256)
                    key = crypto.createHash('sha256').update(String(secret)).digest();
                }
                
                const decipher = crypto.createDecipheriv(algorithm, key, iv);
                let decrypted = decipher.update(backup.data, 'hex', 'utf8');
                decrypted += decipher.final('utf8');
                backup = JSON.parse(decrypted);
            } catch (err) {
                return NextResponse.json({ error: "Decryption failed. Check NEXTAUTH_SECRET." }, { status: 400 });
            }
        }

        if (!backup.data) return NextResponse.json({ error: "Invalid backup format" }, { status: 400 });

        // The folders Settings trims are trimmed here too, before anything is written (beta.018
        // follow-up): a backup made before Settings trimmed them can carry " /data/comics", which is
        // a relative path.
        const trimmed = (v: unknown) => (typeof v === 'string' ? v.trim() : v);
        const isRow = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
        const data = backup.data;
        if (Array.isArray(data.libraries)) {
            data.libraries = data.libraries.map((lib: unknown) => (isRow(lib) ? { ...lib, path: trimmed(lib.path) } : lib));
        }
        if (Array.isArray(data.downloadClients)) {
            data.downloadClients = data.downloadClients.map((c: unknown) => (isRow(c) && 'localPath' in c ? { ...c, localPath: trimmed(c.localPath) } : c));
        }
        if (Array.isArray(data.settings)) {
            data.settings = data.settings.map((s: unknown) => (isRow(s) && s.key === 'download_path' ? { ...s, value: trimmed(s.value) } : s));
        }

        // Issues whose attached volume the backup doesn't hold (below).
        let detachedIssues = 0;
        await prisma.$transaction(async (tx) => {
            const restoreTable = async (dataArray: any[], model: any, pk: string = 'id') => {
                if (!dataArray || !Array.isArray(dataArray)) return;
                for (const item of dataArray) {
                    await model.upsert({ where: { [pk]: item[pk] }, update: item, create: item }); 
                }
            };

            // beta.052: a table nothing points at is matched on its own unique key, not its id, so a restore
            // into a database that has since kept the same credit / follow / verdict under another id doesn't
            // fail the whole restore on the unique key; the backup's row wins.
            type Upserts = { upsert(args: { where: object; update: object; create: object }): Promise<unknown> };
            const restoreByKey = async (dataArray: unknown, model: Upserts, keyName: string, keyFields: string[]) => {
                if (!Array.isArray(dataArray)) return;
                for (const item of dataArray as Record<string, unknown>[]) {
                    const { id: _id, ...rest } = item;
                    void _id;
                    const key = Object.fromEntries(keyFields.map(f => [f, item[f]]));
                    await model.upsert({ where: { [keyName]: key }, update: rest, create: item });
                }
            };

            await restoreTable(backup.data.users, tx.user);
            await restoreTable(backup.data.settings, tx.systemSetting, 'key');
            await restoreTable(backup.data.libraries, tx.library);
            await restoreTable(backup.data.downloadClients, tx.downloadClient);
            await restoreTable(backup.data.discordWebhooks, tx.discordWebhook);
            await restoreTable(backup.data.indexers, tx.indexer);
            await restoreTable(backup.data.customHeaders, tx.customHeader);
            await restoreTable(backup.data.searchAcronyms, tx.searchAcronym);
            await restoreTable(backup.data.trophies, tx.trophy);
            await restoreTable(backup.data.series, tx.series);
            // beta.052: a series' attached volumes before its issues - an annual's issue points at its volume.
            await restoreTable(backup.data.attachedVolumes, tx.attachedVolume);
            await restoreTable(backup.data.collections, tx.collection);
            await restoreTable(backup.data.readingLists, tx.readingList);
            // beta.071: a backup made by v1.4.11 or earlier has the issues of annual volumes and collected editions,
            // but not the volumes. In a database that doesn't have them either, the first such issue failed the
            // whole restore: it comes in without its volume instead.
            const lanes = [...new Set((Array.isArray(data.issues) ? data.issues : []).flatMap((i: unknown) => (isRow(i) && typeof i.attachedVolumeId === 'string' ? [i.attachedVolumeId] : [])))] as string[];
            if (lanes.length > 0) {
                const known = new Set<string>();
                for (let i = 0; i < lanes.length; i += 500) {
                    for (const v of await tx.attachedVolume.findMany({ where: { id: { in: lanes.slice(i, i + 500) } }, select: { id: true } })) known.add(v.id);
                }
                data.issues = data.issues.map((i: unknown) => {
                    if (!isRow(i) || typeof i.attachedVolumeId !== 'string' || known.has(i.attachedVolumeId)) return i;
                    detachedIssues++;
                    return { ...i, attachedVolumeId: null };
                });
            }
            await restoreTable(data.issues, tx.issue);
            await restoreTable(backup.data.requests, tx.request);
            await restoreTable(backup.data.userTrophies, tx.userTrophy);
            await restoreTable(backup.data.readProgresses, tx.readProgress);
            await restoreTable(backup.data.collectionItems, tx.collectionItem);
            await restoreTable(backup.data.readingListItems, tx.readingListItem);
            await restoreTable(backup.data.issueReports, tx.issueReport);
            await restoreTable(backup.data.digestHistory, tx.digestHistory);

            // Previously-omitted user data + config. FK targets (users/series/issues) are all
            // restored above; older backups simply lack these keys and restoreTable no-ops on them.
            await restoreTable(backup.data.hosterAccounts, tx.hosterAccount);
            await restoreTable(backup.data.apiKeys, tx.apiKey);
            await restoreTable(backup.data.opdsKeys, tx.opdsKey);
            await restoreTable(backup.data.koreaderSyncs, tx.koreaderSync);
            await restoreTable(backup.data.favorites, tx.favorite);
            await restoreTable(backup.data.reviews, tx.review);
            await restoreTable(backup.data.bookmarks, tx.bookmark);
            await restoreTable(backup.data.dailyReadingStats, tx.dailyReadingStat);
            await restoreTable(backup.data.dailyIssueReads, tx.dailyIssueRead);
            await restoreTable(backup.data.auditLogs, tx.auditLog);

            // Permissions + per-user reader settings. FK targets (users/libraries/series) are all
            // restored above; older backups lack these keys and restoreTable no-ops on them.
            await restoreTable(backup.data.userLibraryAccess, tx.userLibraryAccess);
            await restoreTable(backup.data.readerPreferences, tx.readerPreference);
            // beta.052: series credits, follows, For You's dismissals and the manga verdicts (their users and
            // series are restored above; older backups lack these keys and restoreTable no-ops on them).
            await restoreByKey(backup.data.seriesCredits, tx.seriesCredit, 'seriesId_source_kind_providerId', ['seriesId', 'source', 'kind', 'providerId']);
            await restoreByKey(backup.data.seriesFollows, tx.seriesFollow, 'userId_seriesId', ['userId', 'seriesId']);
            await restoreByKey(backup.data.recommendationDismissals, tx.recommendationDismissal, 'userId_source_volumeId', ['userId', 'source', 'volumeId']);
            await restoreByKey(backup.data.mangaVerdicts, tx.mangaVerdict, 'metadataSource_volumeId', ['metadataSource', 'volumeId']);
            // Generous limit: restore is a one-time op on an idle DB and large libraries are slow.
        }, { maxWait: 15000, timeout: 600000 });

        // --- UPDATED: Safely check if session exists for the audit log ---
        await AuditLogger.log(
            'DATABASE_RESTORE', 
            { message: "State overwritten from backup." }, 
            session?.user ? session.user.id : 'System'
        );

        // A folder the server can't use doesn't block the restore: a backup moved from a native
        // Windows install to Docker has C:\ paths everywhere (libraries, series folders, issue files)
        // and has to come in before they can be fixed. Say which ones, the way Settings would.
        const warnings: string[] = [];
        for (const lib of Array.isArray(data.libraries) ? data.libraries : []) {
            const problem = storedFolderProblem(lib?.path, { example: '/data/comics' });
            if (problem) warnings.push(`Root Path of library "${lib?.name || 'Unnamed'}": ${problem}`);
        }
        const downloadPath = (Array.isArray(data.settings) ? data.settings : []).find((s: unknown) => isRow(s) && s.key === 'download_path')?.value;
        if (typeof downloadPath === 'string' && downloadPath.trim()) {
            const problem = storedFolderProblem(downloadPath, { example: '/data/downloads' });
            if (problem) warnings.push(`Download Scan Root: ${problem}`);
        }
        for (const client of Array.isArray(data.downloadClients) ? data.downloadClients : []) {
            if (typeof client?.localPath !== 'string' || !client.localPath.trim()) continue;
            const problem = storedFolderProblem(client.localPath, { example: '/data/downloads' });
            if (problem) warnings.push(`Local Path of download client "${client.name || 'Unnamed'}": ${problem}`);
        }
        // beta.022: the series folders and issue files a backup brings back from another layout (a native
        // Windows install, other mount points) point outside every library: they can't be opened until a
        // library scan finds the files where the libraries are. Counted, with one example. Those under a
        // Root Path that is itself wrong are covered by that Root Path's warning.
        // Separator-blind: a Windows backup's C:\ paths are compared as they are, on a Linux server too.
        const comparable = (p: string) => path.posix.normalize(p.trim().replace(/\\/g, '/')).replace(/\/+$/, '').toLowerCase();
        const roots = (Array.isArray(data.libraries) ? data.libraries : [])
            .map((lib: unknown) => (isRow(lib) && typeof lib.path === 'string' ? comparable(lib.path) : ''))
            .filter(Boolean);
        const underARoot = (p: string) => roots.some((root: string) => { const c = comparable(p); return c === root || c.startsWith(`${root}/`); });
        const outside = (rows: unknown, key: string) => (Array.isArray(rows) ? rows : [])
            .map((row: unknown) => (isRow(row) && typeof row[key] === 'string' ? row[key] as string : ''))
            .filter(p => p.trim() && !underARoot(p));
        const seriesOutside = outside(data.series, 'folderPath');
        const filesOutside = outside(data.issues, 'filePath');
        if (roots.length > 0 && (seriesOutside.length > 0 || filesOutside.length > 0)) {
            const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
            const parts = [
                seriesOutside.length ? count(seriesOutside.length, 'series folder', 'series folders') : '',
                filesOutside.length ? count(filesOutside.length, 'issue file', 'issue files') : '',
            ].filter(Boolean).join(' and ');
            const verb = seriesOutside.length + filesOutside.length === 1 ? 'points' : 'point';
            warnings.push(`${parts} ${verb} outside every library's Root Path, for example "${seriesOutside[0] ?? filesOutside[0]}". They can't be opened from there: once the Root Paths are right, a library scan finds the files in the libraries.`);
        }
        if (warnings.length > 0) {
            Logger.log(`[Database Restore] Restored, but these folders need fixing in Settings → Library & Files: ${warnings.join(' ')}`, 'warn');
        }
        if (detachedIssues > 0) {
            const one = detachedIssues === 1;
            warnings.push(`${detachedIssues} ${one ? 'issue belongs' : 'issues belong'} to an attached annual volume or collected edition that isn't in this backup (backups made before v1.4.12 left those out). ${one ? 'It is' : 'They are'} restored in the series itself: attach the volume again on the series page.`);
            Logger.log(`[Database Restore] ${warnings[warnings.length - 1]}`, 'warn');
        }

        return NextResponse.json({ success: true, warnings });

    } catch (error: unknown) {
        Logger.log(`[Database Restore] Error: ${getErrorMessage(error)}`, 'error');
        return NextResponse.json({ error: "Restore failed: " + getErrorMessage(error) }, { status: 500 });
    }
}