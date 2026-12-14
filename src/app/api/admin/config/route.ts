// src/app/api/admin/config/route.ts
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { AuditLogger } from '@/lib/audit-logger';
import { syncSchedules } from '@/lib/queue';
import { CACHE_DIR, LOGS_DIR, BACKUPS_DIR, WATCHED_DIR, UNMATCHED_DIR, serverPathProblem } from '@/lib/utils/paths';
import { encryptSecret, decryptSecret } from '@/lib/encryption';
import { SECRET_SETTING_KEYS } from '@/lib/secret-keys';
import { testAnnasArchiveKey } from '@/lib/annas-test';
import { isRuntimeSettingKey, SERVER_ONLY_SETTING_KEYS } from '@/lib/runtime-setting-keys';
import type { AdminConfigPayload } from '@/types/api/config';
import { mangaFilterSettings, queueSyncsIfMangaFilterChanged } from '@/lib/discover-manga-filter';

// Masked on the way out: every credential stored encrypted (apprise_url included - it can carry basic
// auth), plus two that aren't encrypted but still mustn't reach the browser. Derived from
// SECRET_SETTING_KEYS so a new secret can't be encrypted yet shown in the clear.
const SENSITIVE_KEYS = new Set<string>([
    ...SECRET_SETTING_KEYS,
    'discord_webhooks',
    'omnibus_api_key',
]);

export async function GET(_request: Request) {
  const authOptions = await getAuthOptions();
  const session = await getServerSession(authOptions);
  
  // Middleware lets this route through unauthenticated (the setup wizard saves here), so the role
  // check is ours: 401 = no session, 403 = signed in but not an admin (a 401 reads as "your session
  // ended" to the client's expiry guard).
  if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (session.user.role !== 'ADMIN') {
      return NextResponse.json({ error: "Forbidden: Admin privileges required." }, { status: 403 });
  }

  // 1. Fetch flat settings and securely obfuscate tokens
  const rawSettings = await prisma.systemSetting.findMany();
  const settings = rawSettings.filter(s => !SERVER_ONLY_SETTING_KEYS.has(s.key)).map(s => {
      if (SENSITIVE_KEYS.has(s.key) && s.value) {
          return { ...s, value: '********' };
      }
      return s;
  });
  
  // 2. Fetch the native relational data
  const libraries = await prisma.library.findMany();
  
  const rawClients = await prisma.downloadClient.findMany();
  const clients = rawClients.map(c => ({
      ...c,
      pass: c.pass ? '********' : null,
      apiKey: c.apiKey ? '********' : null
  }));

  const rawHosters = await prisma.hosterAccount.findMany();
  const hosterAccounts = rawHosters.map(h => ({
      ...h,
      password: h.password ? '********' : null,
      apiKey: h.apiKey ? '********' : null
  }));

  const indexers = await prisma.indexer.findMany();
  
  const rawHeaders = await prisma.customHeader.findMany();
  const headers = rawHeaders.map(h => ({
      ...h,
      value: h.value ? '********' : ''
  }));
  
  const acronyms = await prisma.searchAcronym.findMany();
  
  const webhooksRaw = await prisma.discordWebhook.findMany();
  const webhooks = webhooksRaw.map(w => ({
      ...w,
      url: w.url ? '********' : '', 
      events: typeof w.events === 'string' ? JSON.parse(w.events) : w.events
  }));

  const envPaths = {
      DATABASE_URL: (process.env.DATABASE_URL || 'file:./omnibus.db').replace(/:.*@/, ':****@'),
      OMNIBUS_BACKUPS_DIR: BACKUPS_DIR,
      OMNIBUS_CACHE_DIR: CACHE_DIR,
      OMNIBUS_LOGS_DIR: LOGS_DIR,
      OMNIBUS_WATCHED_DIR: WATCHED_DIR,
      OMNIBUS_AWAITING_MATCH_DIR: UNMATCHED_DIR
  };

  return NextResponse.json({
      settings,
      libraries,
      downloadClients: clients,
      hosterAccounts, 
      discordWebhooks: webhooks,
      indexers,
      customHeaders: headers,
      searchAcronyms: acronyms,
      envPaths 
  } satisfies AdminConfigPayload);
}

export async function POST(request: Request) {
  try {
    const setupStatus = await prisma.systemSetting.findUnique({ where: { key: 'setup_complete' } });
    const isSetupComplete = setupStatus?.value === 'true';

    let userId: string | null = null;

    if (isSetupComplete) {
        const authOptions = await getAuthOptions();
        const session = await getServerSession(authOptions);
        if (session?.user?.role !== 'ADMIN') {
            return NextResponse.json({ error: "Unauthorized." }, { status: 403 });
        }
        userId = session.user.id;
    } else {
        const userCount = await prisma.user.count();
        if (userCount === 0) {
             return NextResponse.json({ error: "Admin account must be created first." }, { status: 400 });
        }
    }

    const body = await request.json();

    // Folders are stored exactly as they are checked below (beta.018 follow-up): serverPathProblem
    // trims, so a folder typed with a space around it passed, was stored raw, and " /data/comics" is
    // a RELATIVE path. Every value the check sees is the value that's written.
    const trimmed = (v: unknown) => (typeof v === 'string' ? v.trim() : v);
    const isRow = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
    if (Array.isArray(body?.libraries)) {
        body.libraries = body.libraries.map((lib: unknown) => (isRow(lib) ? { ...lib, path: trimmed(lib.path) } : lib));
    }
    if (Array.isArray(body?.downloadClients)) {
        body.downloadClients = body.downloadClients.map((c: unknown) => (isRow(c) && 'localPath' in c ? { ...c, localPath: trimmed(c.localPath) } : c));
    }
    if (body?.settings && typeof body.settings === 'object' && 'download_path' in body.settings) {
        body.settings = { ...body.settings, download_path: trimmed(body.settings.download_path) };
    }

    const {
        settings,
        libraries, 
        downloadClients, 
        hosterAccounts, 
        discordWebhooks,
        indexers, 
        customHeaders, 
        searchAcronyms
    } = body;

    if (settings?.oidc_force_sso === 'true') {
        const adminWithPassword = await prisma.user.findFirst({
            where: {
                role: 'ADMIN',
                password: { not: '' }
            }
        });

        if (!adminWithPassword) {
            return NextResponse.json({ 
                error: "Cannot enable Force SSO: No Admin account with a local password exists. Please set a local password for an Admin account first to prevent lockouts." 
            }, { status: 400 });
        }
    }

    // Folders Omnibus itself writes to must be paths the SERVER can use - inside Docker, the container
    // side of a volume. A Windows path saved here (Docker Desktop users type `C:\Comics`) resolved under
    // the app's working directory and failed every match with "mkdir 'C:'" (Discord field report,
    // 2026-10-13). Checked before anything is written; a download client's Remote Path is the CLIENT's
    // view, so it stays free-form.
    const pathProblems: string[] = [];
    if (Array.isArray(libraries)) {
        for (const lib of libraries) {
            const problem = serverPathProblem(lib?.path);
            if (problem) pathProblems.push(`Root Path of library "${lib?.name || 'Unnamed'}": ${problem}`);
        }
    }
    if (typeof settings?.download_path === 'string' && settings.download_path.trim()) {
        const problem = serverPathProblem(settings.download_path, { example: '/data/downloads' });
        if (problem) pathProblems.push(`Download Scan Root: ${problem}`);
    }
    if (Array.isArray(downloadClients)) {
        for (const client of downloadClients) {
            if (typeof client?.localPath !== 'string' || !client.localPath.trim()) continue;
            const problem = serverPathProblem(client.localPath, { example: '/data/downloads' });
            if (problem) pathProblems.push(`Local Path of download client "${client.name || 'Unnamed'}": ${problem}`);
        }
    }
    if (pathProblems.length > 0) {
        return NextResponse.json({ error: pathProblems.join(' ') }, { status: 400 });
    }

    // Encrypt credential fields at rest before persisting. '********' means "unchanged" (the GET
    // masks secrets), so it is left in place for syncTable to drop, preserving the stored value.
    const encryptRows = async (rows: any[] | undefined, fields: string[]): Promise<any> => {
        if (!Array.isArray(rows)) return rows;
        return Promise.all(rows.map(async (row: any) => {
            const copy = { ...row };
            for (const f of fields) {
                if (copy[f] && copy[f] !== '********') copy[f] = await encryptSecret(copy[f]);
            }
            return copy;
        }));
    };
    const encDownloadClients = await encryptRows(downloadClients, ['pass', 'apiKey']);
    const encHosterAccounts = await encryptRows(hosterAccounts, ['password', 'apiKey']);

    // --- Anna's Archive automation gate ---
    // Enabling Anna's Archive as an AUTOMATION source requires a working premium API key + a passing
    // connection test; otherwise revert that entry to disabled before persisting (interactive search is
    // unaffected). Only runs on the enable transition (annas off→on), so unrelated saves aren't re-tested.
    // The effective key may be a new one in this same payload or the already-stored one.
    const gateWarnings: string[] = [];
    if (settings && typeof settings.search_source_priority === 'string') {
        try {
            const ssp = JSON.parse(settings.search_source_priority);
            const annasIdx = Array.isArray(ssp)
                ? ssp.findIndex((s: any) => s?.source === 'annas_archive' && s?.enabled)
                : -1;
            if (annasIdx !== -1) {
                const prior = await prisma.systemSetting.findUnique({ where: { key: 'search_source_priority' } });
                let wasEnabled = false;
                try {
                    const priorArr = prior?.value ? JSON.parse(prior.value) : [];
                    wasEnabled = Array.isArray(priorArr) && priorArr.some((s: any) => s?.source === 'annas_archive' && s?.enabled);
                } catch { /* prior unparsable — treat as not-enabled so the gate runs */ }

                if (!wasEnabled) {
                    const rawIncoming = Array.isArray(hosterAccounts)
                        ? hosterAccounts.find((h: any) => h.hoster === 'annas_archive') : null;
                    let key: string | null = "";
                    if (rawIncoming?.apiKey && rawIncoming.apiKey !== '********') {
                        key = rawIncoming.apiKey; // new plaintext key from this save
                    } else {
                        const dbAcct = await prisma.hosterAccount.findFirst({ where: { hoster: 'annas_archive', isActive: true } });
                        key = dbAcct?.apiKey ? await decryptSecret(dbAcct.apiKey) : "";
                    }
                    const test = await testAnnasArchiveKey(key, settings.annas_archive_base_url);
                    if (!test.success) {
                        ssp[annasIdx].enabled = false;
                        settings.search_source_priority = JSON.stringify(ssp);
                        gateWarnings.push(`Anna's Archive automation was disabled: a premium API key with a successful connection test is required (${test.message}). It remains available for interactive search.`);
                        Logger.log(`[Config] Anna's Archive automation gate failed: ${test.message}`, 'warn');
                    }
                }
            }
        } catch { /* malformed search_source_priority — leave it untouched */ }
    }

    // Pre-encrypt the flat settings bag OUTSIDE the transaction (issue #195). encryptSecret →
    // getEncryptionKey used to query the DB through the GLOBAL client mid-transaction; with
    // SQLite's connection_limit=1 pool that query queued behind the open transaction's own
    // connection — a guaranteed self-deadlock that expired the transaction at exactly 5s the
    // first time a freshly typed API credential was saved (masked '********' re-saves skip
    // encryption, which is why long-configured installs never hit it — but the SETUP WIZARD
    // finishes through this route, so every new SQLite install did). Same rule as encryptRows
    // above: no awaited non-transaction work inside an interactive transaction, ever.
    // NOTE: runs AFTER the Anna's Archive gate, which may rewrite settings.search_source_priority.
    const preparedSettings: Array<[string, string]> = [];
    if (settings) {
        for (const [key, value] of Object.entries(settings)) {
            if (value === '********') continue;
            // The page posts back every row it loaded; the ones the app keeps itself stay as they are now.
            if (isRuntimeSettingKey(key)) continue;
            let stringValue = typeof value === 'object' ? JSON.stringify(value) : String(value ?? "");
            // Encrypt credential settings at rest; reads are auto-decrypted (db.ts extension + engine).
            if (SECRET_SETTING_KEYS.has(key) && stringValue) {
                stringValue = (await encryptSecret(stringValue)) ?? stringValue;
            }
            preparedSettings.push([key, stringValue]);
        }
    }

    // beta.044: the manga filter as it was, so a change to it can rebuild Discover after the save.
    const mangaFilterBefore = await mangaFilterSettings();

    await prisma.$transaction(async (tx) => {

        for (const [key, stringValue] of preparedSettings) {
            await tx.systemSetting.upsert({
                where: { key },
                update: { value: stringValue },
                create: { key, value: stringValue }
            });
        }

        const syncTable = async (model: any, data: any[], pk: string = 'id') => {
            if (!data || !Array.isArray(data)) return;
            
            const existing = await model.findMany();
            
            const incomingIds = data
                .map(d => d[pk])
                .filter(id => id !== undefined && id !== null && !(typeof id === 'string' && (id.startsWith('tmp_') || id.startsWith('0.'))));
            
            const toDelete = existing.filter((e: any) => !incomingIds.includes(e[pk]));
            if (toDelete.length > 0) {
                await model.deleteMany({ where: { [pk]: { in: toDelete.map((e:any) => e[pk]) } } });
            }

            for (const item of data) {
                const isTempId = typeof item[pk] === 'string' && (item[pk].startsWith('tmp_') || item[pk].startsWith('0.'));
                const { [pk]: idField, ...rest } = item;
                
                for (const k in rest) {
                    if (rest[k] === '********') {
                        delete rest[k];
                    }
                }

                if (isTempId || item[pk] === undefined || item[pk] === null) {
                    await model.create({ data: rest });
                } else {
                    await model.upsert({
                        where: { [pk]: item[pk] },
                        update: rest,
                        create: { [pk]: item[pk], ...rest }
                    });
                }
            }
        };

        if (settings?.system_log_level) {
            Logger.setLevel(settings.system_log_level);
        }

        if (libraries) {
            // Capture which libraries were "default access" before the save so we only act on the
            // false→true transition (and brand-new default-access libraries) — never re-granting a
            // library an admin has manually revoked from a user.
            const beforeLibs = await tx.library.findMany({ select: { id: true, defaultAccess: true } });
            const wasDefault = new Map(beforeLibs.map((l: any) => [l.id, l.defaultAccess]));
            await syncTable(tx.library, libraries);
            const nowDefault = await tx.library.findMany({ where: { defaultAccess: true }, select: { id: true } });
            const newlyDefault = nowDefault.filter((l: any) => wasDefault.get(l.id) !== true).map((l: any) => l.id);
            if (newlyDefault.length > 0) {
                const allUsers = await tx.user.findMany({ select: { id: true } });
                // No skipDuplicates on SQLite — skip pairs that already exist so re-flagging a
                // library as default (some users may already hold it) can't hit the unique.
                const existing = await tx.userLibraryAccess.findMany({
                    where: { libraryId: { in: newlyDefault } },
                    select: { userId: true, libraryId: true },
                });
                const have = new Set(existing.map((r: any) => `${r.userId}:${r.libraryId}`));
                const rows = allUsers.flatMap((u: any) => newlyDefault
                    .filter((libId: string) => !have.has(`${u.id}:${libId}`))
                    .map((libId: string) => ({ userId: u.id, libraryId: libId })));
                if (rows.length > 0) await tx.userLibraryAccess.createMany({ data: rows });
            }
        }
        if (downloadClients) await syncTable(tx.downloadClient, encDownloadClients);
        if (hosterAccounts) await syncTable(tx.hosterAccount, encHosterAccounts); 
        if (indexers) await syncTable(tx.indexer, indexers);
        
        if (customHeaders) {
            const existingHeaders = await tx.customHeader.findMany();
            for (const h of customHeaders) {
                if (h.value === '********') {
                    const existing = existingHeaders.find((eh: any) => eh.id === h.id);
                    if (existing) {
                        h.value = existing.value;
                    }
                }
            }
            await syncTable(tx.customHeader, customHeaders);
        }

        if (searchAcronyms) await syncTable(tx.searchAcronym, searchAcronyms, 'key');

        if (discordWebhooks) {
            const existingWebhooks = await tx.discordWebhook.findMany();
            const parsedHooks = discordWebhooks.map((w: any) => {
                let finalUrl = w.url;
                if (finalUrl === '********') {
                    const existing = existingWebhooks.find((ew: any) => ew.id === w.id);
                    if (existing) {
                        finalUrl = existing.url;
                    }
                }
                return {
                    ...w,
                    url: finalUrl,
                    events: JSON.stringify(w.events || [])
                };
            });
            await syncTable(tx.discordWebhook, parsedHooks);
        }
    // Headroom over Prisma's 5s default: a full save is dozens of sequential writes, and on slow
    // storage (SQLite on an Unraid FUSE share, NAS mounts) each fsync is expensive (issue #195).
    }, { timeout: 30000, maxWait: 10000 });

    const isFinishingSetup = !isSetupComplete && settings?.setup_complete === 'true';

    if (isSetupComplete || isFinishingSetup) {
        // The settings transaction is already committed — nothing past this point may turn the
        // response into a failure (a 500 here made the client silently skip its saved-state
        // bookkeeping while the save had in fact landed).
        try {
            await AuditLogger.log('UPDATE_SYSTEM_CONFIG', {
                message: isFinishingSetup ? "Initial system setup completed." : "System configuration and integrations updated.",
                updatedSections: Object.keys(body).filter(k => body[k] !== undefined)
            }, userId || 'System');
        } catch (e) {
            Logger.log(`Config-save audit write failed: ${getErrorMessage(e)}`, 'error');
        }

        if (isFinishingSetup) {
            Logger.log("[Setup] Initial configuration saved successfully. Welcome to Omnibus!", "success");
        }

        // Fire-and-forget (same pattern as the boot-time call in cron.ts): with Redis down,
        // BullMQ retries each command for tens of seconds — awaiting that stalled the response
        // for minutes while the button sat disabled and the save looked lost. The schedules
        // reconcile in the background exactly as before; the response never waits on Redis.
        Promise.resolve(syncSchedules()).catch(e => Logger.log(`Failed to sync BullMQ schedules: ${getErrorMessage(e)}`, 'error'));
        // Fire-and-forget for the same reason: Discover and For You are rebuilt when the manga filter changed.
        void queueSyncsIfMangaFilterChanged(mangaFilterBefore, preparedSettings);
    }

    return NextResponse.json({ success: true, warnings: gateWarnings });
  } catch (error: unknown) {
    Logger.log(`Settings Save Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: "Failed to save configuration. Please check the server logs." }, { status: 500 });
  }
}