// src/lib/health-checker.ts
import { prisma } from '@/lib/db';
import fs from 'fs-extra';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { CACHE_DIR, WATCHED_DIR, UNMATCHED_DIR, serverPathProblem } from '@/lib/utils/paths';
import { ENGINE_URL, engineHeaders } from '@/lib/engine';
import { findDuplicateGroups } from '@/lib/duplicate-detector';
import { SystemNotifier } from '@/lib/notifications';
import packageJson from '../../package.json';
import { readRateStatus } from '@/lib/metron/client';
import { WAITING_STATUSES } from '@/lib/request-status';
import { describeMetronHealth, metronCalls24h, type MetronSnapshot } from '@/lib/metron/health';
import { metronCredentialKind } from '@/lib/metron/credentials';
import { IMPORTING_STALE_MS } from '@/lib/import-handoff';
import { CLIENT_DOWNLOAD_QUIET_MS, unlistedDownloads } from '@/lib/stuck-downloads';
import { aboutUntil, isPaused, parsePause, pauseKey, serviceName, type PausedService } from '@/lib/service-pause';
import { createdOnFirstSweep, unmatchedReachableFromWatched } from '@/lib/utils/ingest-folders';

export interface HealthCheckResult {
    id: string;
    name: string;
    status: 'ok' | 'warning' | 'error';
    message: string;
    actionLink?: string;
    details?: string[];
    // Actionable request rows (id + label) for checks that support per-item snooze/dismiss in the UI
    // (stalled imports, awaiting-availability). Absent on purely informational checks.
    items?: { id: string; name: string }[];
    // The Metron limits line only: the state behind it, so the Health modal can show the tier and
    // count down to the reset live.
    metron?: MetronSnapshot;
}

export async function runSystemHealthCheck() {
    Logger.log(`[Health Check Debug] Initializing system health diagnostics...`, 'debug');
    const results: HealthCheckResult[] = [];
    const settings = await prisma.systemSetting.findMany();
    const config = Object.fromEntries(settings.map(s => [s.key, s.value]));

    // 1. System Update
    Logger.log(`[Health Check Debug] Fetching system update status...`, 'debug');
    try {
        const res = await fetch('http://localhost:3000/api/admin/update-check');
        if (res.ok) {
            const data = await res.json();
            Logger.log(`[Health Check Debug] System update check successful. Current: v${data.currentVersion}, Latest: v${data.latestVersion}`, 'debug');
            if (data.updateAvailable) {
                results.push({ id: 'system_update', name: 'System Update', status: 'warning', message: `Update Available: v${data.latestVersion}`, actionLink: '/admin/updates' });
            } else {
                results.push({ id: 'system_update', name: 'System Update', status: 'ok', message: `Up to date (v${data.currentVersion})` });
            }
        } else throw new Error(`HTTP ${res.status}`);
    } catch(e) {
        Logger.log(`[Health Check Debug] System update check failed or timed out: ${getErrorMessage(e)}`, 'debug');
        results.push({ id: 'system_update', name: 'System Update', status: 'ok', message: 'Up to date (Checked recently)' });
    }

    // 1b. Web/Engine version drift (hybrid deploy: the two images are released together, so a
    // mismatch means one container is stale — e.g. only one image got pulled/restarted).
    Logger.log(`[Health Check Debug] Checking Rust engine version for drift...`, 'debug');
    try {
        const webVersion = packageJson.version;
        const engRes = await fetch(`${ENGINE_URL}/health`, { headers: engineHeaders(), signal: AbortSignal.timeout(5000) });
        if (engRes.ok) {
            const eng = await engRes.json();
            const engineVersion = eng.version;
            Logger.log(`[Health Check Debug] Engine version: v${engineVersion} (release=${eng.release}); web: v${webVersion}`, 'debug');
            if (!eng.release) {
                results.push({ id: 'engine_version', name: 'Engine Version', status: 'ok', message: `Engine is a dev build (v${engineVersion}); drift check skipped.` });
            } else if (engineVersion === webVersion) {
                results.push({ id: 'engine_version', name: 'Engine Version', status: 'ok', message: `Web and engine in sync (v${engineVersion})` });
            } else {
                results.push({ id: 'engine_version', name: 'Engine Version', status: 'warning', message: `Version mismatch — web is v${webVersion}, engine is v${engineVersion}. Pull the latest images and restart so both match.`, actionLink: '/admin/updates' });
            }
        } else {
            results.push({ id: 'engine_version', name: 'Engine Version', status: 'warning', message: `Could not read the engine version (HTTP ${engRes.status}).` });
        }

        // 1c. Authenticated handshake probe (prod incident 2026-07-20): /health is deliberately
        // unauthenticated, so a NEXTAUTH_SECRET mismatch between the web and engine containers
        // left this panel green while every forwarded job died with "Rust returned error status
        // 401". A 200 from the guarded /api/health/auth proves the shared secret matches; a 401
        // means the two containers disagree. Older engines without the endpoint answer 404 —
        // no verdict, so nothing is shown rather than a false alarm.
        try {
            const authRes = await fetch(`${ENGINE_URL}/api/health/auth`, { headers: engineHeaders(), signal: AbortSignal.timeout(5000) });
            if (authRes.ok) {
                results.push({ id: 'engine_auth', name: 'Engine Handshake', status: 'ok', message: 'Web ↔ engine internal secret verified.' });
            } else if (authRes.status === 401 || authRes.status === 403) {
                results.push({
                    id: 'engine_auth',
                    name: 'Engine Handshake',
                    status: 'error',
                    message: `Engine is reachable but rejected the internal handshake (HTTP ${authRes.status}): the web and engine containers are running different NEXTAUTH_SECRET values, so every scan, conversion, download, metadata sync, and search forwarded to the engine fails with 401. Set the exact same secret on both services (watch for quoting differences or a trailing newline between env files) and recreate both containers. To byte-compare, run in each container: printf %s "$NEXTAUTH_SECRET" | sha256sum`,
                });
            }
            // Any other status (404/405: engine predates the endpoint) → no verdict, stay silent.
        } catch (authErr) {
            // Transient wobble on the second probe only — reachability itself just succeeded above.
            Logger.log(`[Health Check Debug] Engine handshake probe skipped: ${getErrorMessage(authErr)}`, 'debug');
        }
    } catch(e) {
        Logger.log(`[Health Check Debug] Engine version check failed: ${getErrorMessage(e)}`, 'debug');
        // Unreachable is an ERROR, not a warning (issue #187): since v1.2.0 the engine sidecar is
        // REQUIRED — without it scans, conversions, downloads, metadata sync, and search all fail
        // with bare "fetch failed" job errors. The classic cause is a v1.1.x-era compose file with
        // no omnibus-engine service at all, so name that instead of leaving admins to decode
        // generic fetch failures.
        results.push({
            id: 'engine_version',
            name: 'Engine Version',
            status: 'error',
            message: `Engine unreachable at ${ENGINE_URL}. Omnibus v1.2+ requires the omnibus-engine container — scans, conversions, downloads, metadata sync, and search all run there. If you upgraded from v1.1.x, your docker-compose.yml predates the engine: add the omnibus-engine service and OMNIBUS_ENGINE_URL from the current README, giving the engine the same NEXTAUTH_SECRET and volume mounts as the web app.`,
        });
    }

    // 2. ComicVine API Key
    if (!config.cv_api_key) {
        results.push({ id: 'cv_key', name: 'ComicVine API Key', status: 'error', message: 'No ComicVine API Key configured. Metadata fetching will fail.', actionLink: '/admin/settings' });
    } else {
        results.push({ id: 'cv_key', name: 'ComicVine API Key', status: 'ok', message: 'Configured' });
    }

    // 3. Download Directory & Drive Space (WITH WRITE PERMISSION CHECK)
    let isDiskFull = false;
    if (!config.download_path) {
        results.push({ id: 'dl_dir', name: 'Download Directory', status: 'error', message: 'No Download Directory set.', actionLink: '/admin/settings' });
    } else if (!fs.existsSync(config.download_path)) {
        results.push({ id: 'dl_dir', name: 'Download Directory', status: 'error', message: `Download Directory (${config.download_path}) is inaccessible or missing.` });
    } else {
        let isWritable = true;
        try {
            await fs.promises.access(config.download_path, fs.constants.W_OK);
        } catch (e) {
            isWritable = false;
        }

        if (!isWritable) {
            results.push({ id: 'dl_dir', name: 'Download Directory', status: 'error', message: `Omnibus does not have write permissions for ${config.download_path}. Downloads will fail.` });
        } else {
            results.push({ id: 'dl_dir', name: 'Download Directory', status: 'ok', message: 'Configured and writable' });
        }
        
        try {
            const stat = await fs.promises.statfs(config.download_path);
            const freeGB = (stat.bavail * stat.bsize) / (1024 * 1024 * 1024);
            Logger.log(`[Health Check Debug] Calculated Disk Space: ${freeGB.toFixed(2)}GB available at mount point ${config.download_path}`, 'debug');
            if (freeGB < 2) {
                isDiskFull = true;
                results.push({ id: 'disk_space', name: 'Drive Space', status: 'error', message: `Critically full! Only ${freeGB.toFixed(2)}GB remaining. Downloads paused.`, actionLink: '/admin/storage' });
            } else if (freeGB < 10) {
                results.push({ id: 'disk_space', name: 'Drive Space', status: 'warning', message: `Almost full. ${freeGB.toFixed(2)}GB remaining.`, actionLink: '/admin/storage' });
            } else {
                results.push({ id: 'disk_space', name: 'Drive Space', status: 'ok', message: `${freeGB.toFixed(2)}GB free` });
            }
        } catch (e) {
            Logger.log(`[Health Check Debug] StatFS failed for ${config.download_path}: ${getErrorMessage(e)}`, 'debug');
        }
    }

    await prisma.systemSetting.upsert({
        where: { key: 'is_disk_full' },
        update: { value: isDiskFull ? 'true' : 'false' },
        create: { key: 'is_disk_full', value: isDiskFull ? 'true' : 'false' }
    });

    // 4. Libraries (WITH WRITE PERMISSION CHECK)
    const libraries = await prisma.library.findMany();
    const hasComic = libraries.some(l => !l.isManga);
    const hasManga = libraries.some(l => l.isManga);
    
    if (!hasComic) results.push({ id: 'lib_comic', name: 'Comic Library', status: 'error', message: 'No standard Comic library is configured.', actionLink: '/admin/settings' });
    else results.push({ id: 'lib_comic', name: 'Comic Library', status: 'ok', message: 'Configured' });

    if (!hasManga) results.push({ id: 'lib_manga', name: 'Manga Library', status: 'warning', message: 'No Manga library is configured. Manga will fall back to the standard library.', actionLink: '/admin/settings' });
    else results.push({ id: 'lib_manga', name: 'Manga Library', status: 'ok', message: 'Configured' });

    let libsAccessible = true;
    for (const lib of libraries) {
        // Before the existence probe: a relative path (a Windows `C:\Comics` inside the Linux container)
        // resolves under the app's working directory, so "inaccessible" - or worse, "exists" - hides
        // that the PATH itself is wrong (Discord field report, 2026-10-13).
        const pathProblem = serverPathProblem(lib.path);
        if (pathProblem) {
            results.push({ id: `lib_acc_${lib.id}`, name: `Library Access: ${lib.name}`, status: 'error', message: `Root Path: ${pathProblem}`, actionLink: '/admin/settings' });
            libsAccessible = false;
        } else if (!fs.existsSync(lib.path)) {
            Logger.log(`[Health Check Debug] Library path inaccessible: ${lib.path}`, 'debug');
            results.push({ id: `lib_acc_${lib.id}`, name: `Library Access: ${lib.name}`, status: 'error', message: `Path ${lib.path} is inaccessible.` });
            libsAccessible = false;
        } else {
            try {
                Logger.log(`[Health Check Debug] Checking write permissions for library: ${lib.path}`, 'debug');
                await fs.promises.access(lib.path, fs.constants.W_OK);
            } catch (e) {
                Logger.log(`[Health Check Debug] Library write permission failed for path: ${lib.path}`, 'debug');
                results.push({ id: `lib_write_${lib.id}`, name: `Library Permissions: ${lib.name}`, status: 'warning', message: `Path ${lib.path} is read-only. Omnibus cannot automatically move files here.` });
            }
        }
    }
    if (libsAccessible && libraries.length > 0) results.push({ id: 'lib_acc', name: 'Library Paths Access', status: 'ok', message: 'All libraries are accessible and writable' });

    // 5. CloudFlare / FlareSolverr
    const cfBlockTime = parseInt(config.cloudflare_block_time || '0');
    const hasFlare = !!config.flaresolverr_url;
    if (cfBlockTime > Date.now() - (24 * 60 * 60 * 1000) && !hasFlare) {
        Logger.log(`[Health Check Debug] CloudFlare challenge block detected within the last 24 hours without FlareSolverr active.`, 'debug');
        results.push({ id: 'cf_block', name: 'CloudFlare Challenge Detected', status: 'warning', message: 'Yes (FlareSolverr is not set up, GetComics downloads may fail)', actionLink: '/admin/settings' });
    } else {
        results.push({ id: 'cf_block', name: 'CloudFlare Challenge Detected', status: 'ok', message: 'No' });
    }

    // 5b. Solver responsiveness (issue field-report 2026-07-26): the engine's circuit breaker
    // stamps solver_unresponsive_time when the configured solver stops answering /v1 (a wedged
    // FlareSolverr queues requests forever) — every gated download silently degrades to manual
    // until the container restarts, so surface it loudly. The engine zeroes the flag when the
    // solver answers again; a stale stamp (>30 min) is treated as recovered.
    const solverDownTime = parseInt(config.solver_unresponsive_time || '0');
    if (hasFlare && solverDownTime > Date.now() - (30 * 60 * 1000)) {
        Logger.log(`[Health Check Debug] Cloudflare solver flagged unresponsive within the last 30 minutes.`, 'debug');
        results.push({
            id: 'solver_unresponsive',
            name: 'Cloudflare Solver Unresponsive',
            status: 'warning',
            message: 'The configured solver stopped answering — gated downloads are falling back to manual. Restart the solver container (a wedged FlareSolverr shows climbing "Task queue depth" in its log).',
            actionLink: '/admin/settings'
        });
    } else {
        results.push({ id: 'solver_unresponsive', name: 'Cloudflare Solver Unresponsive', status: 'ok', message: hasFlare ? 'No — the solver is answering' : 'No solver configured' });
    }

    // 6. API Rate Limits & Call Counts
    const cvLimitTime = parseInt(config.cv_rate_limit_time || '0');
    
    // Parse CV Rolling Usage
    let cvCalls = 0;
    let cvDetails = "";
    if (config.cv_api_usage) {
        try {
            const usage = JSON.parse(config.cv_api_usage);
            const now = Date.now();
            for (const ep in usage) {
                const validTs = usage[ep].filter((ts: number) => now - ts < 3600000); // Past hour
                if (validTs.length > 0) {
                    cvCalls += validTs.length;
                    cvDetails += `${validTs.length} on '${ep}', `;
                }
            }
        } catch (e) {}
    }
    cvDetails = cvDetails ? `(${cvDetails.slice(0, -2)})` : "(0 active calls)";

    if (cvLimitTime > Date.now() - (60 * 60 * 1000)) {
        results.push({ id: 'cv_limit', name: 'ComicVine API', status: 'error', message: `Rate limit reached within the last hour. Syncing paused. Past hour: ${cvCalls} total calls ${cvDetails}` });
    } else if (cvCalls > 160) {
         results.push({ id: 'cv_limit', name: 'ComicVine API', status: 'warning', message: `Approaching rate limit (200/hr). Past hour: ${cvCalls} total calls ${cvDetails}` });
    } else {
        results.push({ id: 'cv_limit', name: 'ComicVine API', status: 'ok', message: `Status: Normal. Past hour: ${cvCalls} total calls ${cvDetails}` });
    }

    // What Metron itself reported (X-RateLimit-Sustained-* - the daily limit depends on the supporter
    // tier - and the per-minute burst limit), shared by the Node app and the engine; our own 24h count
    // only when no window has been reported. The modal counts down live from the snapshot.
    const metronSnapshot: MetronSnapshot = {
        status: await readRateStatus(),
        localCalls24h: metronCalls24h(config.metron_api_usage, Date.now()),
        rateLimitFlagMs: parseInt(config.metron_rate_limit_time || '0') || 0,
    };
    const metronHealth = describeMetronHealth(metronSnapshot.status, metronSnapshot.localCalls24h, metronSnapshot.rateLimitFlagMs, Date.now());
    results.push({ id: 'metron_limit', name: 'Metron.Cloud API', status: metronHealth.status, message: metronHealth.message, metron: metronSnapshot });

    // Metron is retiring username/password sign-in for its API in favour of API tokens, so an install
    // still on a password is told how to switch before it stops working. Nothing when Metron isn't set
    // up - it's optional.
    const metronSignIn = metronCredentialKind(config);
    if (metronSignIn === 'password') {
        results.push({
            id: 'metron_auth', name: 'Metron.Cloud Sign-in', status: 'warning', actionLink: '/admin/settings',
            message: 'Signed in with a username and password, which Metron is retiring for its API. Create an API token on metron.cloud (Profile → API Tokens) and add it in Settings → Metadata.',
        });
    } else if (metronSignIn === 'token') {
        results.push({ id: 'metron_auth', name: 'Metron.Cloud Sign-in', status: 'ok', message: 'Signed in with an API token' });
    }

    // beta.035: a download service's running pause (service-pause.ts) - its downloads wait for it.
    const pauseOf = (service: PausedService) => {
        const p = parsePause(service, config[pauseKey(service)]);
        return isPaused(p) ? p : null;
    };
    const hosterPauses = (['pixeldrain', 'mega'] as const).map(s => ({ s, p: pauseOf(s) })).filter(x => x.p);

    // A file hoster refused a download for its download limit (noteHosterLimit; PixelDrain's free cap).
    // 24 hours, since such a limit is a daily quota. The download itself moved on to the next hoster.
    const hosterLimitTime = parseInt(config.hoster_rate_limit_time || '0');
    if (hosterPauses.length > 0) {
        const fix = hosterPauses.some(x => x.s === 'pixeldrain')
            ? ' A PixelDrain API key (Settings → Downloads → Hoster Accounts) lifts the free limit.'
            : '';
        results.push({
            id: 'hoster_limit', name: '3rd Party Hoster Limit', status: 'warning', actionLink: '/admin/settings',
            message: hosterPauses.map(x => `${serviceName(x.s)} is paused for its download limit; its downloads wait and are tried again ${aboutUntil(x.p!.blockedUntil)}.`).join(' ') + fix,
        });
    } else if (hosterLimitTime > Date.now() - (24 * 60 * 60 * 1000)) {
        const limitedHoster = config.hoster_rate_limit_hoster === 'pixeldrain' ? 'PixelDrain' : (config.hoster_rate_limit_hoster || 'A file hoster');
        const fix = config.hoster_rate_limit_hoster === 'pixeldrain'
            ? ' A PixelDrain API key (Settings → Downloads → Hoster Accounts) lifts the free limit.'
            : '';
        results.push({
            id: 'hoster_limit', name: '3rd Party Hoster Limit', status: 'warning', actionLink: '/admin/settings',
            message: `${limitedHoster} refused a download for its download limit in the last 24 hours. Downloads move on to the next hoster.${fix}`,
        });
    } else {
        results.push({ id: 'hoster_limit', name: '3rd Party Hoster Limit', status: 'ok', message: 'Normal' });
    }

    // GetComics 429 throttle — flag stamped by the engine's search/scrape backoff. A 429 clears on
    // its own and affected searches park as NOT_FOUND and re-fire on the sweep cadence, so a
    // recent stamp is a warning (searches are degraded right now), never an error.
    const gcLimitTime = parseInt(config.getcomics_rate_limit_time || '0');
    const gcPause = pauseOf('getcomics');
    if (gcPause) {
        const why = gcPause.reason === 'cloudflare' ? "its Cloudflare check blocked the solver" : 'it is rate limiting downloads';
        results.push({ id: 'gc_limit', name: 'GetComics Rate Limit', status: 'warning', message: `GetComics downloads are paused: ${why}. They wait and are tried again ${aboutUntil(gcPause.blockedUntil)}.` });
    } else if (gcLimitTime > Date.now() - (60 * 60 * 1000)) {
        results.push({ id: 'gc_limit', name: 'GetComics Rate Limit', status: 'warning', message: 'GetComics returned 429 (rate limited) within the last hour. Searches back off and retry automatically.' });
    } else {
        results.push({ id: 'gc_limit', name: 'GetComics Rate Limit', status: 'ok', message: 'Normal' });
    }

    // 7. DOWNLOAD CLIENT CONFIGURATION CHECK
    const downloadClientCount = await prisma.downloadClient.count();
    if (downloadClientCount === 0) {
        results.push({ id: 'dl_clients_config', name: 'Download Clients', status: 'error', message: 'No external clients (qBit, SABnzbd, etc.) configured. Automated Prowlarr downloading will not work.', actionLink: '/admin/settings' });
    } else {
        results.push({ id: 'dl_clients_config', name: 'Download Clients', status: 'ok', message: `${downloadClientCount} client(s) configured` });
    }

    // 8. External Client Import Errors (GENUINE failures only)
    // A STALLED request is a real problem needing intervention: a download that failed to import, or a
    // search flagged for admin disambiguation. "Searched everywhere, found nothing yet" is NOT here — it
    // lives in NOT_FOUND and is reported as informational below, because that's expected for brand-
    // new / small-press titles and must not drive System Health to Degraded (issue #175). Snoozed items
    // (an admin dismissed the warning) are excluded until their snooze expires.
    const now = new Date();
    const notSnoozed = { OR: [{ snoozedUntil: null }, { snoozedUntil: { lt: now } }] };

    // Global toggle: admins who track niche/indie titles can disable stalled-request flagging entirely.
    const flagStalled = config.flag_stalled_requests !== 'false'; // default ON
    if (flagStalled) {
        const stalledReqs = await prisma.request.findMany({
            // beta.070: not one held for a paused service - it is tried again on its own.
            where: { status: 'STALLED', heldFor: null, retryCount: { gte: 3 }, ...notSnoozed },
            select: { id: true, activeDownloadName: true }
        });
        if (stalledReqs.length > 0) {
            const stalledNames = stalledReqs.map(r => r.activeDownloadName || `Request ID: ${r.id}`);
            results.push({
                id: 'stalled_dls',
                name: 'External Client Import Errors',
                status: 'error',
                message: `${stalledReqs.length} download(s) failed to import or need review. They are stuck in the active queue and require manual intervention (check path mappings, permissions, or run an Interactive Search).`,
                actionLink: '/admin',
                details: stalledNames,
                items: stalledReqs.map(r => ({ id: r.id, name: r.activeDownloadName || `Request ID: ${r.id}` }))
            });
        } else {
            results.push({ id: 'stalled_dls', name: 'External Client Imports', status: 'ok', message: 'All imports successful' });
        }
    } else {
        results.push({ id: 'stalled_dls', name: 'External Client Imports', status: 'ok', message: 'Stalled-request flagging is disabled in settings' });
    }

    // 8b. Awaiting Availability (informational — never an error)
    // Requests waiting to be searched again (request-status.ts WAITING_STATUSES): not found on any
    // source yet, or released without a date. Omnibus keeps retrying on a slow cadence
    // (awaiting_retry_days). This surfaces them without penalising overall health.
    const awaitingReqs = await prisma.request.findMany({
        where: { status: { in: [...WAITING_STATUSES] }, ...notSnoozed },
        select: { id: true, activeDownloadName: true }
    });
    if (awaitingReqs.length > 0) {
        results.push({
            id: 'awaiting_release',
            name: 'Awaiting Availability',
            status: 'ok',
            message: `${awaitingReqs.length} request(s) aren't on any source yet, or have no release date yet — Omnibus will keep searching automatically. This is normal for brand-new or small-press titles.`,
            actionLink: '/admin',
            details: awaitingReqs.map(r => r.activeDownloadName || `Request ID: ${r.id}`),
            items: awaitingReqs.map(r => ({ id: r.id, name: r.activeDownloadName || `Request ID: ${r.id}` }))
        });
    }

    // 9. Cache Integrity Check
    const cacheDir = CACHE_DIR;
    if (!fs.existsSync(cacheDir)) {
        results.push({ id: 'cache_dir', name: 'Cache Directory', status: 'error', message: `Cache directory (${cacheDir}) is missing. Reading and conversions will fail.` });
    } else {
        try {
            await fs.promises.access(cacheDir, fs.constants.W_OK | fs.constants.R_OK);
            results.push({ id: 'cache_dir', name: 'Cache Directory', status: 'ok', message: 'Accessible and writable' });
        } catch (e) {
            results.push({ id: 'cache_dir', name: 'Cache Directory', status: 'error', message: `Cache directory (${cacheDir}) lacks Read/Write permissions.` });
        }
    }

    // 9b. Watched & Unmatched Directory Check
    // Both default to container-root mount points. If neither the env var nor a
    // volume mount is in place, anything written there lands in the container's
    // ephemeral layer and is lost on recreation — surface that before it bites.
    const ingestDirChecks = [
        {
            id: 'watched_dir', name: 'Watched Directory', dir: WATCHED_DIR,
            missingMsg: `Watched directory (${WATCHED_DIR}) does not exist. Watched-folder imports are disabled. Verify the volume mount or OMNIBUS_WATCHED_DIR.`
        },
        {
            id: 'unmatched_dir', name: 'Unmatched Directory', dir: UNMATCHED_DIR,
            missingMsg: `Unmatched directory (${UNMATCHED_DIR}) does not exist. Files sent to UNMATCHED would be written inside the container and lost on recreation. Verify the volume mount or OMNIBUS_AWAITING_MATCH_DIR.`
        }
    ];
    for (const check of ingestDirChecks) {
        if (!fs.existsSync(check.dir)) {
            // A new install (#269): the engine's first watched-folder sweep creates both folders.
            if (await createdOnFirstSweep(check.dir)) {
                results.push({ id: check.id, name: check.name, status: 'ok', message: `${check.dir} doesn't exist yet. The engine creates it on its first watched-folder sweep.` });
            } else {
                results.push({ id: check.id, name: check.name, status: 'warning', message: check.missingMsg });
            }
        } else {
            try {
                await fs.promises.access(check.dir, fs.constants.W_OK | fs.constants.R_OK);
                results.push({ id: check.id, name: check.name, status: 'ok', message: `${check.dir} is accessible and writable` });
            } catch (e) {
                results.push({ id: check.id, name: check.name, status: 'warning', message: `${check.dir} exists but lacks Read/Write permissions. Imports through this folder will fail.` });
            }
        }
    }
    // #261: a file parked in unmatched is swept again when unmatched is the watched folder (one host
    // folder mounted at both paths counts) or inside it. The engine refuses to sweep then; this is
    // where the admin learns why.
    if (await unmatchedReachableFromWatched(WATCHED_DIR, UNMATCHED_DIR)) {
        const at = results.findIndex(r => r.id === 'unmatched_dir');
        results[at] = {
            id: 'unmatched_dir', name: 'Unmatched Directory', status: 'error',
            message: `The unmatched folder (${UNMATCHED_DIR}) is the watched folder (${WATCHED_DIR}) or inside it, so every file parked there would be swept again. Watched-folder imports are stopped until it has a folder of its own: point OMNIBUS_AWAITING_MATCH_DIR at a different host folder than the watched one.`
        };
    }

    // 10. Backup Status
    const lastBackup = parseInt(config.last_backup_sync || '0');
    if (lastBackup === 0 || lastBackup < Date.now() - (7 * 24 * 60 * 60 * 1000)) {
        results.push({ id: 'backup_status', name: 'Database Backup', status: 'warning', message: 'No backup completed in over 7 days.', actionLink: '/admin/jobs' });
    } else {
        results.push({ id: 'backup_status', name: 'Database Backup', status: 'ok', message: 'Recent backup exists' });
    }

    // 11. Duplicate Files (library-wide). The per-series page already flags dupes, but only when an
    // admin opens that specific series — this surfaces every affected series in one dashboard alert,
    // and pushes a notification (Discord/Telegram/etc., for subscribers of the "Duplicate Files Found"
    // event) when NEW duplicates appear since the last run.
    Logger.log(`[Health Check Debug] Scanning for duplicate files across the library...`, 'debug');
    try {
        const dupeGroups = await findDuplicateGroups();
        if (dupeGroups.length > 0) {
            const perSeries = new Map<string, number>();
            for (const g of dupeGroups) perSeries.set(g.seriesName, (perSeries.get(g.seriesName) || 0) + 1);
            const details = Array.from(perSeries.entries())
                .sort((a, b) => a[0].localeCompare(b[0]))
                .map(([seriesName, count]) => `${seriesName} — ${count} duplicated issue${count > 1 ? 's' : ''}`);
            // Suspected mispairs (issue #196) get a steer toward Refresh Metadata — for those groups
            // the "duplicates" are different comics sharing one DB number, and deletion loses data.
            const mispairs = dupeGroups.filter(g => g.suspectedMispair).length;
            const mispairHint = mispairs > 0
                ? ` ${mispairs} group${mispairs > 1 ? 's' : ''} look${mispairs > 1 ? '' : 's'} like a metadata mispair (different issues sharing one number) — use Refresh Metadata on that series instead of deleting.`
                : '';
            results.push({
                id: 'duplicate_files',
                name: 'Duplicate Files',
                status: 'warning',
                message: `${perSeries.size} series contain duplicate files (${dupeGroups.length} duplicated issue${dupeGroups.length > 1 ? 's' : ''}). Review and clean them up in Diagnostics.${mispairHint}`,
                actionLink: '/admin/diagnostics?tab=duplicates',
                details,
            });

            // Push a notification only when NEW duplicates appear since the last run, so a standing
            // backlog doesn't re-spam every health cycle. Signature = the set of (series, issue) keys.
            const currentKeys = dupeGroups.map(g => `${g.seriesId}_${g.issueNumber}`).sort();
            let previousKeys: string[] = [];
            try { previousKeys = JSON.parse(config.duplicate_alert_signature || '[]'); } catch { previousKeys = []; }
            const prevSet = new Set(previousKeys);
            const newKeys = currentKeys.filter(k => !prevSet.has(k));

            if (newKeys.length > 0) {
                const newSeries = Array.from(new Set(
                    dupeGroups.filter(g => !prevSet.has(`${g.seriesId}_${g.issueNumber}`)).map(g => g.seriesName)
                )).sort();
                const shown = newSeries.slice(0, 10).join(', ');
                const more = newSeries.length > 10 ? ` +${newSeries.length - 10} more` : '';
                Logger.log(`[Health Check] ${newKeys.length} new duplicate(s) detected — sending notification.`, 'info');
                await SystemNotifier.sendAlert('duplicate_files', {
                    title: 'Duplicate Files Found',
                    description: `${perSeries.size} series contain duplicate files (${dupeGroups.length} duplicated issue${dupeGroups.length > 1 ? 's' : ''}). Newly flagged: ${shown}${more}. Review them in Diagnostics → Duplicates.${mispairHint}`,
                }).catch(() => {});
            }

            await prisma.systemSetting.upsert({
                where: { key: 'duplicate_alert_signature' },
                update: { value: JSON.stringify(currentKeys) },
                create: { key: 'duplicate_alert_signature', value: JSON.stringify(currentKeys) },
            });
        } else {
            results.push({ id: 'duplicate_files', name: 'Duplicate Files', status: 'ok', message: 'No duplicate files detected' });
            // Reset the signature so a future re-occurrence notifies again.
            if (config.duplicate_alert_signature && config.duplicate_alert_signature !== '[]') {
                await prisma.systemSetting.upsert({
                    where: { key: 'duplicate_alert_signature' },
                    update: { value: '[]' },
                    create: { key: 'duplicate_alert_signature', value: '[]' },
                });
            }
        }
    } catch (e) {
        Logger.log(`[Health Check Debug] Duplicate file scan failed: ${getErrorMessage(e)}`, 'debug');
    }

    // 13. Imports waiting on the watched folder (#240 PR B). A request is IMPORTING from the moment
    // its pack is routed until the reconciler closes it on what the sweep reported. Past
    // IMPORTING_STALE_MS the handoff it waits on never came back (engine down, sweep never ran, row
    // lost): a person has to look — the reconciler never invents an outcome for a pending import.
    try {
        const staleImporting = await prisma.request.findMany({
            where: { status: 'IMPORTING', updatedAt: { lt: new Date(Date.now() - IMPORTING_STALE_MS) }, ...notSnoozed },
            select: { id: true, activeDownloadName: true, updatedAt: true }
        });
        const staleHours = Math.round(IMPORTING_STALE_MS / 3600000);
        if (staleImporting.length > 0) {
            const staleNames = staleImporting.map(r => r.activeDownloadName || `Request ID: ${r.id}`);
            results.push({
                id: 'import_handoff',
                name: 'Imports Waiting on the Watched Folder',
                status: 'warning',
                message: `${staleImporting.length} request(s) have been IMPORTING for over ${staleHours} h: the watched-folder sweep never reported what happened to their files. Check the engine and the watched folder, then review the requests.`,
                actionLink: '/requests',
                details: staleNames,
                items: staleImporting.map(r => ({ id: r.id, name: r.activeDownloadName || `Request ID: ${r.id}` }))
            });
        } else {
            results.push({ id: 'import_handoff', name: 'Imports Waiting on the Watched Folder', status: 'ok', message: 'No import is waiting on the watched folder' });
        }
    } catch (e) {
        Logger.log(`[Health Check Debug] Import handoff check failed: ${getErrorMessage(e)}`, 'debug');
    }

    // 14. Downloads no download client lists (beta.024). A download client's download is imported when
    // the client lists it as finished; one the client no longer lists (removed from it, a client reset,
    // a job past SABnzbd's recent history) stays Downloading and is never imported. The client list is
    // read with each client's errors swallowed, so this is a reason to look, never to act: a warning,
    // the requests as they are. Our own direct downloads are watched by the download check instead.
    try {
        const quiet = await prisma.request.findMany({
            where: {
                status: 'DOWNLOADING',
                directDownloadAt: null,
                downloadLink: { not: null, notIn: ['', 'PENDING_MATCH'] },
                updatedAt: { lt: new Date(Date.now() - CLIENT_DOWNLOAD_QUIET_MS) },
                ...notSnoozed,
            },
            select: { id: true, activeDownloadName: true, downloadLink: true },
        });
        const unlisted = quiet.length > 0
            ? unlistedDownloads(quiet, await (await import('@/lib/download-clients')).DownloadService.getAllActiveDownloads())
            : [];
        const quietHours = Math.round(CLIENT_DOWNLOAD_QUIET_MS / 3600000);
        if (unlisted.length > 0) {
            results.push({
                id: 'quiet_downloads',
                name: 'Downloads No Client Lists',
                status: 'warning',
                message: `${unlisted.length} request(s) have been Downloading for over ${quietHours} h and no download client lists their download, so nothing will import it. Check the download client (a download removed from it, or a job past SABnzbd's recent history), then use Retry or cancel the requests.`,
                actionLink: '/requests',
                details: unlisted.map(r => r.activeDownloadName || `Request ID: ${r.id}`),
                items: unlisted.map(r => ({ id: r.id, name: r.activeDownloadName || `Request ID: ${r.id}` })),
            });
        } else {
            results.push({ id: 'quiet_downloads', name: 'Downloads No Client Lists', status: 'ok', message: 'Every download in progress is listed by a download client' });
        }
    } catch (e) {
        Logger.log(`[Health Check Debug] Quiet-download check failed: ${getErrorMessage(e)}`, 'debug');
    }

    let overallStatus: 'HEALTHY' | 'WARNING' | 'DEGRADED' = 'HEALTHY';
    if (results.some(r => r.status === 'error')) overallStatus = 'DEGRADED';
    else if (results.some(r => r.status === 'warning')) overallStatus = 'WARNING';

    Logger.log(`[Health Check Debug] Completed diagnostics. Final state: ${overallStatus} across ${results.length} checks.`, 'debug');

    const finalData = { status: overallStatus, lastRun: Date.now(), checks: results };

    await prisma.systemSetting.upsert({
        where: { key: 'system_health_cache' },
        update: { value: JSON.stringify(finalData) },
        create: { key: 'system_health_cache', value: JSON.stringify(finalData) }
    });

    return finalData;
}