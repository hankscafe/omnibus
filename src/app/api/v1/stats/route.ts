// src/app/api/v1/stats/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { DownloadService } from '@/lib/download-clients';
import packageJson from '../../../../../package.json';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { validateApiKey } from '@/lib/api-auth';
import { CACHE_DIR, LOGS_DIR, BACKUPS_DIR } from '@/lib/utils/paths';

export const dynamic = 'force-dynamic';

function isNewerVersion(latest: string, current: string): boolean {
    const cleanLatest = latest.replace(/^v/, '');
    const cleanCurrent = current.replace(/^v/, '');
    if (cleanLatest === cleanCurrent) return false;
    const parse = (v: string) => {
        const [main, pre] = v.split('-');
        return { nums: main.split('.').map(n => parseInt(n, 10) || 0), preParts: pre ? pre.split('.') : [] };
    };
    const l = parse(cleanLatest);
    const c = parse(cleanCurrent);
    for (let i = 0; i < 3; i++) {
        const lNum = l.nums[i] || 0;
        const cNum = c.nums[i] || 0;
        if (lNum > cNum) return true;
        if (lNum < cNum) return false;
    }
    if (l.preParts.length === 0 && c.preParts.length > 0) return true; 
    if (l.preParts.length > 0 && c.preParts.length === 0) return false; 
    for (let i = 0; i < Math.max(l.preParts.length, c.preParts.length); i++) {
        const lPart = l.preParts[i];
        const cPart = c.preParts[i];
        if (lPart === undefined) return false; 
        if (cPart === undefined) return true;
        const lIsNum = !isNaN(Number(lPart));
        const cIsNum = !isNaN(Number(cPart));
        if (lIsNum && cIsNum) {
            if (Number(lPart) > Number(cPart)) return true;
            if (Number(lPart) < Number(cPart)) return false;
        } else if (!lIsNum && !cIsNum) {
            if (lPart > cPart) return true;
            if (lPart < cPart) return false;
        } else { return !lIsNum; }
    }
    return false;
}

export async function GET(req: NextRequest) {
  // #304: admin API keys only - the stats carry every user's downloads and the server's paths, so a
  // reading app's profile key gets 403.
  const authResult = await validateApiKey(req, { adminOnly: true });

  if (!authResult.valid) {
    Logger.log(`[Stats API] Auth Failed! ${authResult.error || 'Invalid API Key.'}`, 'warn');
    return NextResponse.json({ error: authResult.error || 'Unauthorized. Invalid API Key.' }, { status: authResult.status ?? 401 });
  }

  try {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const [totalSeries, totalIssues, totalRequests, completed30d, failed30d, totalUsers] = await prisma.$transaction([
      prisma.series.count(), prisma.issue.count(), prisma.request.count(),
      // Monthly growth = issues that physically landed in the library this window.
      // Scan-populated libraries never create completed Requests (the engine inserts
      // Issue rows directly), so counting the Request table pinned this at 0.
      // fileAddedAt (#206 follow-up), not updatedAt (metadata syncs touch it on every row) nor
      // createdAt (a download filling a placeholder keeps the skeleton's birth).
      prisma.issue.count({ where: { filePath: { not: null }, fileAddedAt: { gte: thirtyDaysAgo } } }),
      // Failed/given-up downloads end up STALLED (FAILED/ERROR are legacy).
      // updatedAt = when the request last transitioned, matching /api/admin/stats.
      prisma.request.count({ where: { status: { in: ['FAILED', 'ERROR', 'STALLED'] }, updatedAt: { gte: thirtyDaysAgo } } }),
      prisma.user.count()
    ]);

    let activeDownloads: any[] = [];
    let systemHealthy = true;

    try {
        activeDownloads = await DownloadService.getAllActiveDownloads();
    } catch (e) {
        systemHealthy = false;
    }

    const currentVersion = packageJson.version || "1.0.0";
    let updateAvailable = false;
    let latestVersion = currentVersion;

    try {
        const res = await fetch('https://api.github.com/repos/hankscafe/omnibus/releases?per_page=1', {
            headers: { 'User-Agent': 'Omnibus-App', 'Accept': 'application/vnd.github.v3+json' },
            next: { revalidate: 3600 } 
        });
        if (res.ok) {
            const releases = await res.json();
            if (releases && releases.length > 0) {
                latestVersion = releases[0].tag_name.replace(/^v/, '');
                updateAvailable = isNewerVersion(latestVersion, currentVersion);
            }
        }
    } catch (e) {}

    let healthLabel = systemHealthy ? 'Healthy' : 'Degraded (Download Client Issue)';
    if (systemHealthy && updateAvailable) healthLabel = 'Update Available';

    Logger.log(`[Stats API] Successfully served stats to Homepage.`, 'info');

    // --- FIX: Generalized fallbacks for environment paths ---
    const envPaths = {
        DATABASE_URL: (process.env.DATABASE_URL || 'file:./omnibus.db').replace(/:.*@/, ':****@'),
        OMNIBUS_BACKUPS_DIR: BACKUPS_DIR,
        OMNIBUS_CACHE_DIR: CACHE_DIR,
        OMNIBUS_LOGS_DIR: LOGS_DIR
    };

    return NextResponse.json({
      success: true,
      data: {
        systemHealth: healthLabel, updateAvailable, currentVersion, latestVersion,
        totalSeries, totalIssues, totalRequests, completed30d, failed30d, totalUsers,
        activeDownloads: activeDownloads.length, queue: activeDownloads,
        envPaths 
      }
    });
  } catch (error: unknown) {
    Logger.log(`[Stats API] Server Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: 'Internal Server Error. Please check the server logs.' }, { status: 500 });
  }
}