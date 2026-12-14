// src/app/api/request/route.ts
import { NextResponse, NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import path from 'path';
import { getToken } from 'next-auth/jwt';
import { Logger } from '@/lib/logger';
import { SystemNotifier } from '@/lib/notifications';
import { evaluateTrophies } from '@/lib/trophy-evaluator'; 
import { detectManga } from '@/lib/manga-detector'; 
import { MANGA_REQUESTS_DISABLED, isListImportSource, mangaRequestsEnabled, seriesNameOfRequest } from '@/lib/request-manga';
import { keptMangaVerdict, mangaVerdictKey } from '@/lib/manga-verdict';
import { providerSeriesFacts } from '@/lib/provider-series';
import { isReleasedYet } from '@/lib/utils';
import { searchAndDownload, processAutomationQueue } from '@/lib/automation';
import { JOB_PRIORITY } from '@/lib/job-priority';
import { getErrorMessage } from '@/lib/utils/error';
import { syncSeriesMetadata } from '@/lib/metadata-fetcher'; 
import { AuditLogger } from '@/lib/audit-logger';
import { MetronProvider } from '@/lib/metadata/providers/metron';
import { getMetronCover } from '@/lib/metadata/providers/metron-cover';
import { lazyMetronAuth } from '@/lib/metron/client';
import { normalizeFractionNumbers } from '@/lib/utils/issue-parser';
import { ownedCoverageBySeries } from '@/lib/coverage-ownership';
import { cachedCvGet } from '@/lib/metadata/metadata-cache';
import { followSeries, followSeriesByCatalogId } from '@/lib/follows';
import { seriesFolderSegments } from '@/lib/utils/naming';
import type { RequestRow } from '@/types/api/request';
import { seriesAnswers } from '@/lib/request-fulfilment';
import type { RequestLane } from '@/lib/request-lane';

export const dynamic = 'force-dynamic';

/**
 * 15D: the lane of the series a single issue's request is for (request-lane.ts), from what the page
 * sent - kept only for an attached volume of the series the request is filed under, whose own kind
 * then says whether it is an annual (the page's word doesn't). A volume of another series, or one
 * gone since the page loaded, files no lane: the request is read by its number, as before.
 */
async function laneFromBody(body: Record<string, unknown>, metadataSource: string, volumeId: string): Promise<RequestLane & { collected: boolean }> {
  const none = { isAnnual: null, attachedVolumeId: null, collected: false };
  const volume = typeof body.attachedVolumeId === 'string' && body.attachedVolumeId ? body.attachedVolumeId : null;
  if (!volume) return typeof body.isAnnual === 'boolean' ? { isAnnual: body.isAnnual, attachedVolumeId: null, collected: false } : none;
  const attached = await prisma.attachedVolume.findUnique({
    where: { id: volume },
    select: { id: true, kind: true, series: { select: { id: true, metadataId: true, metadataSource: true, cvId: true, metronId: true } } },
  });
  if (!attached || !seriesAnswers(attached.series, metadataSource, volumeId)) {
    Logger.log(`[Request] The page asked for attached volume ${volume}, which is not a volume of series ${metadataSource} ${volumeId}; the request is filed without its lane.`, 'warn');
    return none;
  }
  return { isAnnual: attached.kind === 'ANNUAL', attachedVolumeId: attached.id, collected: attached.kind === 'COLLECTED' };
}

export async function GET(request: NextRequest) {
  const token = await getToken({ req: request });
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const userId = (token.id || token.sub) as string;

  try {
    const requests = await prisma.request.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' }
    });

    const volumeIds = Array.from(new Set(requests.map(r => r.volumeId)));
    const seriesList = await prisma.series.findMany({ 
        where: { metadataId: { in: volumeIds } } 
    });

    const metronAuth = lazyMetronAuth();

    const formattedRequests = await Promise.all(requests.map(async (req): Promise<RequestRow> => {
      const series = seriesList.find(s => 
        s.metadataId === req.volumeId && 
        s.metadataSource === (req.metadataSource || 'COMICVINE')
      );
      let issueNumberStr = "";
      
      // Added -? to capture the negative sign
      const regexMatch = req.activeDownloadName?.match(/(?:#|issue\s*#?|vol(?:ume)?\s*\.?|v\s*\.?|ch(?:apter)?\s*\.?)\s*0*(-?\d+(?:\.\d+)?)/i);
      if (regexMatch) {
          let parsedNum = regexMatch[1];
          const isNeg = parsedNum.startsWith('-');
          if (isNeg) parsedNum = parsedNum.substring(1);
          
          issueNumberStr = ` Issue #${isNeg ? '-' : ''}${parsedNum.padStart(3, '0')}`;
      }

      let finalImageUrl = req.imageUrl;

      if (req.status === 'UNRELEASED' && (!finalImageUrl || finalImageUrl.includes('placeholder') || finalImageUrl.includes('default'))) {
          const seriesNameStr = series?.name || req.activeDownloadName?.replace(/#.*/, '').trim();
          if (regexMatch && seriesNameStr) {
              const fallback = await getMetronCover(seriesNameStr, regexMatch[1], await metronAuth());
              if (fallback) {
                  finalImageUrl = fallback;
                  prisma.request.update({ where: { id: req.id }, data: { imageUrl: fallback } }).catch(()=>{});
              }
          }
      }

      return {
        id: req.id,
        userId: req.userId,
        volumeId: req.volumeId,
        metadataSource: req.metadataSource || 'COMICVINE', 
        seriesPath: series?.folderPath || null,
        seriesName: req.activeDownloadName || (series ? `${series.name}${issueNumberStr} (${series.year})` : `Volume ${req.volumeId}`), 
        activeDownloadName: req.activeDownloadName,
        userName: token.name || 'User',
        createdAt: req.createdAt,
        updatedAt: req.updatedAt,
        status: req.status,
        progress: req.progress, 
        downloadLink: req.downloadLink,
        indexer: req.indexer,
        imageUrl: finalImageUrl && finalImageUrl.startsWith('http') ? `/api/library/cover?path=${encodeURIComponent(finalImageUrl)}` : finalImageUrl,
        retryCount: req.retryCount || 0 
      };
    }));

    return NextResponse.json(formattedRequests);
  } catch (error) {
    Logger.log(`[User Requests API] Fetch Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const token = await getToken({ req: request });
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const userId = (token.id || token.sub) as string;
  if (!userId) return NextResponse.json({ error: 'Invalid user token' }, { status: 401 });

  const userExists = await prisma.user.findUnique({ where: { id: userId } });
  if (!userExists) {
      return NextResponse.json({ error: 'Your session is invalid. Please log out and log back in.' }, { status: 401 });
  }

  const metronAuth = lazyMetronAuth();

  try {
    const body = await request.json();
    let name = body.name || body.seriesName || body.title;
    const { cvId, type, monitored, directSource, metadataSource = 'COMICVINE', monitorOnly, releaseDate } = body; 
    let { image, publisher, year, description } = body;

    let resolvedCvId = cvId;

    if (resolvedCvId === undefined || resolvedCvId === null || resolvedCvId === 0 || resolvedCvId === '0') {
        if (type === 'volume') {
            Logger.log(`[Request] Missing Series ID for ${name}. Attempting to resolve dynamically...`, 'info');
            try {
                if (metadataSource === 'METRON') {
                    const metron = new MetronProvider();
                    const results = await metron.searchSeries(name);
                    if (results.length > 0) {
                        resolvedCvId = parseInt(results[0].sourceId);
                    }
                } else {
                    const cvKeySetting = await prisma.systemSetting.findUnique({ where: { key: 'cv_api_key' } });
                    if (cvKeySetting?.value) {
                        const cvRes = await cachedCvGet(`https://comicvine.gamespot.com/api/search/`, {
                            params: { api_key: cvKeySetting.value, format: 'json', query: name, resources: 'volume', limit: 1 },
                            headers: { 'User-Agent': 'Omnibus/1.0' },
                            timeout: 5000
                        });
                        if (cvRes.data?.results?.length > 0) {
                            resolvedCvId = cvRes.data.results[0].id;
                        }
                    }
                }
            } catch (e) {
                Logger.log(`[Request] Dynamic ID resolution failed: ${(e as any).message}`, 'warn');
            }

            if (!resolvedCvId || resolvedCvId === 0 || resolvedCvId === '0') {
                return NextResponse.json({ error: 'Missing Metadata ID. The provider did not supply a valid series ID, and automated lookup failed.' }, { status: 400 });
            }
        } else {
            resolvedCvId = 0;
        }
    }

    if (!name || name === "Unknown" || type === 'volume' || !publisher || publisher === "Unknown" || !year) {
        if (metadataSource === 'METRON') {
            try {
                const metron = new MetronProvider();
                let details;
                try {
                    details = await metron.getSeriesDetails(resolvedCvId.toString());
                } catch(e) {
                    details = await metron.getSeriesByCvId(resolvedCvId.toString());
                    if (details) resolvedCvId = parseInt(details.sourceId);
                }
                
                if (details) {
                    if (type === 'volume' || !name || name === "Unknown") name = details.name;
                    if (!publisher || publisher === "Unknown") publisher = details.publisher;
                    if (!year) year = details.year.toString();
                    if (!description) description = details.description;
                }
            } catch (e) {}
        } else {
            try {
                const cvKeySetting = await prisma.systemSetting.findUnique({ where: { key: 'cv_api_key' } });
                if (cvKeySetting?.value) {
                    const cvVolRes = await cachedCvGet(`https://comicvine.gamespot.com/api/volume/4050-${resolvedCvId}/`, {
                        params: { api_key: cvKeySetting.value, format: 'json', field_list: 'publisher,description,deck,name,start_year' },
                        headers: { 'User-Agent': 'Omnibus/1.0' },
                        timeout: 4000
                    });
                    const volData = cvVolRes.data?.results;
                    if (volData) {
                        if (type === 'volume' || !name || name === "Unknown") name = volData.name;
                        if (!publisher || publisher === "Unknown") publisher = volData.publisher?.name;
                        if (!year) year = volData.start_year;
                        if (!description) description = volData.description || volData.deck;
                    }
                }
            } catch (e) {}
        }
    }

    if (!name || name === "Unknown") {
        return NextResponse.json({ error: 'Series name unresolved. Please try Interactive Search.' }, { status: 400 });
    }

    const skipIndexers = directSource === 'getcomics';
    // Gate: only users granted the Request permission (or admins) may create requests. Fresh DB lookup
    // so a revoked/granted permission takes effect immediately rather than waiting for a new JWT.
    const requester = await prisma.user.findUnique({
      where: { id: (token.id || token.sub) as string },
      select: { role: true, canRequest: true, autoApproveRequests: true },
    });
    const requesterIsAdmin = requester?.role === 'ADMIN';
    if (!requesterIsAdmin && !requester?.canRequest) {
      return NextResponse.json({ error: "You don't have permission to make requests. Ask an admin to grant you the Request permission." }, { status: 403 });
    }
    const initialStatus = (requesterIsAdmin || requester?.autoApproveRequests) ? 'PENDING' : 'PENDING_APPROVAL';

    const safePublisher = publisher || "Unknown";
    // Detection precedence: an existing Series row's isManga (set by the scanner's full waterfall,
    // incl. ComicInfo + AniList) beats a request-time re-detection, which only has name+publisher.
    let existingSeries: { isManga: boolean; imprint: string | null } | null = null;
    if (resolvedCvId) {
        try {
            existingSeries = (await prisma.series.findUnique({
                where: { metadataSource_metadataId: { metadataSource, metadataId: resolvedCvId.toString() } },
                select: { isManga: true, imprint: true }
            })) ?? null;
        } catch {}
    }
    // beta.044: with no series, a verdict already kept for the volume (an admin's mark on Discover, an
    // earlier detection) is taken before the detector is asked again.
    const requestKey = mangaVerdictKey(metadataSource, resolvedCvId);
    const kept = existingSeries ? null : await keptMangaVerdict(requestKey);
    const isManga = existingSeries
        ? existingSeries.isManga
        : kept ? kept.isManga
        : await detectManga({ name, publisher: { name: safePublisher }, year: parseInt(year), verdictKey: requestKey });

    if (isManga && !(await mangaRequestsEnabled())) {
        return NextResponse.json({ error: MANGA_REQUESTS_DISABLED }, { status: 403 });
    }
    const libraryTypeFolder = isManga ? 'Manga' : 'Comics';

    if (type === 'volume') {
      Logger.log(`[Request] User ${token.name} requested full Volume via ${metadataSource}: ${name}`, 'info');
      
      const libraries = await prisma.library.findMany();
      let targetLib = isManga 
          ? libraries.find(l => l.isDefault && l.isManga) || libraries.find(l => l.isManga)
          : libraries.find(l => l.isDefault && !l.isManga) || libraries.find(l => !l.isManga);
      if (!targetLib) targetLib = libraries[0];

      // The name, publisher and year can come straight from the requester (the provider only fills
      // what's missing). The shared naming rules (naming.ts) sanitize each like ComicInfo metadata - a
      // dots-only value becomes "_", a year is only ever a plausible year - and refuse a pattern that
      // would leave the library.
      const settings = await prisma.systemSetting.findMany();
      const config = Object.fromEntries(settings.map(s => [s.key, s.value]));
      const folderPattern = config.folder_naming_pattern || "{Publisher}/{Series} ({Year})";
      const folderParts = seriesFolderSegments(folderPattern, { publisher, series: name, seriesYear: year, imprint: existingSeries?.imprint });
      const basePath = targetLib ? targetLib.path : `/${libraryTypeFolder}`;
      if (!folderParts) {
          Logger.log(`[Request] Folder pattern "${folderPattern}" gives no folder inside the library for ${name}. Check Settings > Library & Files.`, 'warn');
          return NextResponse.json({ error: "The folder naming pattern doesn't produce a folder inside the library for this series. Ask an admin to check Settings > Library & Files." }, { status: 400 });
      }
      const folderPath = path.join(basePath, ...folderParts).replace(/\\/g, '/');

      // The "Monitor Series?" answer. Only an explicit no (monitored: false - "No, Just Request Current
      // Issues") leaves the series unmonitored; callers that don't answer (monitor-only ones included)
      // monitor it as they always have. A no never switches off a series that is already monitored.
      const monitorSeries = monitored !== false;

      const series = await prisma.series.upsert({
          where: { metadataSource_metadataId: { metadataSource: metadataSource, metadataId: resolvedCvId.toString() } },
          update: {
              ...(monitorSeries ? { monitored: true } : {}),
              coverUrl: image,
              name, 
              cvId: metadataSource === 'COMICVINE' ? parseInt(resolvedCvId.toString()) : null, 
              matchState: 'MATCHED',
              year: parseInt(year)
          },
          create: { 
              cvId: metadataSource === 'COMICVINE' ? parseInt(resolvedCvId.toString()) : null, 
              metadataId: resolvedCvId.toString(), 
              metadataSource: metadataSource,
              matchState: 'MATCHED',
              name, 
              year: parseInt(year) || new Date().getFullYear(), 
              publisher: safePublisher, 
              folderPath,
              monitored: monitorSeries,
              isManga: isManga,
              isMangaSource: 'DETECTED', // beta.043: who set the flag
              libraryId: targetLib?.id,
              coverUrl: image,
              description
          }
      });

      syncSeriesMetadata(resolvedCvId.toString(), series.folderPath, metadataSource).catch(() => {});

      // Requesting is the strongest interest signal: auto-follow the series for the requester so it
      // feeds their Updates feed. Best-effort (never fails the request), idempotent, and covers the
      // Auto-Build add-missing flow too since that flows through this route.
      await followSeries(userId, series.id);

      if (monitorOnly) {
          return NextResponse.json({ 
              success: true, 
              message: "Subscribed! Omnibus will automatically download future issues." 
          });
      }

      if (initialStatus === 'PENDING_APPROVAL') {
          SystemNotifier.sendAlert('pending_request', {
              title: name,
              imageUrl: image,
              user: token.name as string,
              description: description,
              publisher: safePublisher,
              year: year,
              date: new Date().toLocaleString()
          }).catch(() => {});
      }

      const createdRequests = [];

      // What the RUN owns on disk — never a lane row: an owned trade numbered "3" is not issue #3,
      // nor is an annual #1 the regular #1 — plus, #203 COLLECTED coverage, what its owned collected
      // editions reprint. Neither is asked for again; the single can still be requested on its own.
      const existingLibraryIssues = await prisma.issue.findMany({
          where: { seriesId: series.id, filePath: { not: null }, attachedVolumeId: null, isAnnual: false },
          select: { number: true }
      });
      const coveredNumbers = (await ownedCoverageBySeries({ seriesId: series.id })).get(series.id) || [];

      // Issue #200: normalize vulgar fractions ("½" → 0.5) so half-issues count as owned/skippable.
      const ownedIssueNumbers = new Set([...existingLibraryIssues.map(i => i.number), ...coveredNumbers].map(n => {
           const match = normalizeFractionNumbers(n).match(/(-?\d+(?:\.\d+)?)/);
           return match ? parseFloat(match[1]) : NaN;
       }).filter(n => !isNaN(n)));

      if (metadataSource === 'METRON') {
          const metron = new MetronProvider();
          const issues = await metron.getSeriesIssues(resolvedCvId.toString());
          
          for (const issue of issues) {
              // Issue #200: providers number half-issues "½" — normalize before parsing/naming so
              // the stored search name says "#0.5" (what release names actually use), never "#½".
              const normNum = normalizeFractionNumbers(issue.issueNumber || (issue as any).issue || "");
              const parsedIssueNum = parseFloat(normNum);
              if (!isNaN(parsedIssueNum) && ownedIssueNumbers.has(parsedIssueNum)) continue;

              const issueYear = issue.releaseDate ? issue.releaseDate.split('-')[0] : year;
              let searchName = `${name} #${normNum}`;
              if (issue.name && issue.name !== name && !issue.name.includes(`#${normNum}`)) {
                  searchName += `: ${issue.name}`;
              } else if (issue.name && issue.name.includes(`#${normNum}`)) {
                  searchName = issue.name;
              }
              const isReleased = isReleasedYet(issue.releaseDate, issue.releaseDate);
              
              const issueImage = issue.coverUrl || image;
              
              let issueStatus = initialStatus;
              if (!isReleased) issueStatus = 'UNRELEASED';

              const existing = await prisma.request.findFirst({
                  where: { volumeId: resolvedCvId.toString(), activeDownloadName: searchName }
              });

              if (!existing) {
                  const newReq = await prisma.request.create({
                      data: {
                          userId: userId,
                          volumeId: resolvedCvId.toString(),
                          metadataSource: metadataSource,
                          status: issueStatus,
                          // #240: the issue this request is for — the download overwrites
                          // activeDownloadName with the release's title, and the monitor dedupes on
                          // this column so a pack-titled request still matches its own issue.
                          issueNumber: normNum ? String(normNum) : null,
                          activeDownloadName: searchName,
                          imageUrl: issueImage,
                          downloadLink: skipIndexers && issueStatus === 'PENDING_APPROVAL' ? 'DIRECT_GETCOMICS' : null 
                      }
                  });
                  if (issueStatus === 'PENDING') {
                      createdRequests.push({ id: newReq.id, name: searchName, year: issueYear, publisher: safePublisher, isManga, skipIndexers });
                  }
              }
          }
      } else {
          const cvKeySetting = await prisma.systemSetting.findUnique({ where: { key: 'cv_api_key' } });
          const cvApiKey = cvKeySetting?.value;
          if (!cvApiKey) throw new Error("Missing ComicVine API Key");

          const cvRes = await cachedCvGet(`https://comicvine.gamespot.com/api/issues/`, {
            params: {
              api_key: cvApiKey, format: 'json', filter: `volume:${resolvedCvId}`,
              field_list: 'id,name,issue_number,cover_date,store_date,image'
            },
            headers: { 'User-Agent': 'Omnibus/1.0' }
          });

          const issues = cvRes.data.results || [];

          for (const issue of issues) {
            // Issue #200: CV numbers half-issues "½" (X-Men (1991) "Thrall") — normalize before
            // parsing/naming so the stored search name says "#0.5", never "#½".
            const normNum = normalizeFractionNumbers(String(issue.issue_number ?? ""));
            const parsedIssueNum = parseFloat(normNum);
            if (!isNaN(parsedIssueNum) && ownedIssueNumbers.has(parsedIssueNum)) continue;

            const issueYear = (issue.store_date || issue.cover_date || year || "").split('-')[0];
            let searchName = `${name} #${normNum}`;
            if (issue.name && issue.name !== name && !issue.name.includes(`#${normNum}`)) {
                searchName += `: ${issue.name}`;
            } else if (issue.name && issue.name.includes(`#${normNum}`)) {
                searchName = issue.name;
            }
            const isReleased = isReleasedYet(issue.store_date, issue.cover_date);
            
            let issueImage = issue.image?.medium_url || issue.image?.small_url || image;
            
            if (!isReleased && (!issueImage || issueImage.includes('placeholder') || issueImage.includes('default'))) {
                const fallback = await getMetronCover(name, issue.issue_number, await metronAuth());
                if (fallback) issueImage = fallback;
            }

            let issueStatus = initialStatus;
            if (!isReleased) issueStatus = 'UNRELEASED';

            const existing = await prisma.request.findFirst({
              where: { volumeId: resolvedCvId.toString(), activeDownloadName: searchName }
            });

            if (!existing) {
              const newReq = await prisma.request.create({
                data: {
                  userId: userId, volumeId: resolvedCvId.toString(), metadataSource: metadataSource,
                  status: issueStatus, issueNumber: normNum ? String(normNum) : null,
                  activeDownloadName: searchName, imageUrl: issueImage,
                  downloadLink: skipIndexers && issueStatus === 'PENDING_APPROVAL' ? 'DIRECT_GETCOMICS' : null 
                }
              });
              if (issueStatus === 'PENDING') {
                createdRequests.push({ id: newReq.id, name: searchName, year: issueYear, publisher: safePublisher, isManga, skipIndexers });
              }
            }
          }
      }

      if (createdRequests.length > 0) {
        // A whole series is a bulk ask (job-priority.ts): ahead of the Series Monitor's own searches,
        // behind another reader's single issue. A series missing just one issue is a single ask.
        processAutomationQueue(createdRequests, createdRequests.length > 1 ? JOB_PRIORITY.BULK : JOB_PRIORITY.REQUESTED);
      }

      return NextResponse.json({ 
        success: true, 
        message: initialStatus === 'PENDING' ? `Queued ${createdRequests.length} issues.` : "Sent for Admin approval." 
      });

    } else {
      const lane = type === 'issue'
        ? await laneFromBody(body, metadataSource, resolvedCvId.toString())
        : { isAnnual: null, attachedVolumeId: null, collected: false };
      // A collected edition is searched for by its own title (#203 COLLECTED, request-name.ts): its
      // book's number tacked on would hunt for a single issue that isn't the book.
      const searchName = type === 'issue' && body.issueNumber && !lane.collected && !name.includes(`#${body.issueNumber}`)
        ? `${name} #${body.issueNumber}` : name;

      if (body.issueNumber && (!image || image.includes('placeholder') || image.includes('default'))) {
         const fallback = await getMetronCover(name, body.issueNumber, await metronAuth());
         if (fallback) image = fallback;
      }

      let issueStatus = initialStatus;
      if (releaseDate && !isReleasedYet(releaseDate, releaseDate)) issueStatus = 'UNRELEASED';

      const newReq = await prisma.request.create({
        data: {
          userId: userId, volumeId: resolvedCvId.toString(), metadataSource: metadataSource,
          status: issueStatus, issueNumber: type === 'issue' && body.issueNumber ? String(body.issueNumber) : null,
          isAnnual: lane.isAnnual, attachedVolumeId: lane.attachedVolumeId,
          activeDownloadName: searchName, imageUrl: image,
          downloadLink: skipIndexers && issueStatus === 'PENDING_APPROVAL' ? 'DIRECT_GETCOMICS' : null
        }
      });

      // Single-issue path: the series may or may not be in the library — follow it when it is
      // (silent no-op otherwise; the volume path above creates-and-follows directly).
      await followSeriesByCatalogId(userId, metadataSource, resolvedCvId?.toString());

      if (issueStatus === 'PENDING_APPROVAL') {
          SystemNotifier.sendAlert('pending_request', {
              title: searchName, imageUrl: image, user: token.name as string,
              description: description, publisher: safePublisher, year: year, date: new Date().toLocaleString()
          }).catch(() => {});
      }

      if (issueStatus === 'PENDING') {
        // Someone is waiting on this one issue: the top tier (job-priority.ts).
        searchAndDownload(newReq.id, searchName, year, safePublisher, isManga, skipIndexers, JOB_PRIORITY.REQUESTED).catch(e => Logger.log(getErrorMessage(e), 'error'));
      }

      evaluateTrophies(userId).catch(() => {});

      return NextResponse.json({ 
        success: true, 
        message: issueStatus === 'PENDING' ? "Download started." : (issueStatus === 'UNRELEASED' ? "Subscribed for release." : "Pending Admin approval."),
        requestId: newReq.id,
        status: issueStatus
      });
    }

  } catch (error) {
    Logger.log(`[Request Error] ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const token = await getToken({ req: request });
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (token.role !== 'ADMIN') return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

  const userId = (token.id || token.sub) as string;

  try {
    const body = await request.json();
    const { id, status } = body;

    if (!id || !status) return NextResponse.json({ error: 'Missing parameters' }, { status: 400 });

    const reqRecord = await prisma.request.findUnique({ where: { id }, include: { user: true } });
    if (!reqRecord) return NextResponse.json({ error: 'Request not found' }, { status: 404 });

    const skipIndexers = reqRecord.downloadLink === 'DIRECT_GETCOMICS';

    await prisma.request.update({
      where: { id },
      data: { 
          status, 
          notified: false,
          // --- NEW: Reset blocklist and retries if pushing back to the automated queue ---
          ...(status === 'PENDING' ? { failedLinks: "[]", retryCount: 0, holdCount: 0 } : {})
      }
    });

    await AuditLogger.log('UPDATED_REQUEST_STATUS', { requestId: id, newStatus: status, title: reqRecord.activeDownloadName }, userId);
    
    // --- NEW: SKELETON CLEANUP FOR ADMIN DENIALS ---
    if (status === 'CANCELLED') {
        if (reqRecord.volumeId && reqRecord.volumeId !== "0") {
            const series = await prisma.series.findFirst({ 
                where: { metadataId: reqRecord.volumeId, metadataSource: reqRecord.metadataSource || 'COMICVINE' } 
            });
            if (series) {
                const downloadedIssuesCount = await prisma.issue.count({
                    where: { seriesId: series.id, filePath: { not: null } }
                });
                const otherActiveReqs = await prisma.request.count({
                    where: { 
                        volumeId: reqRecord.volumeId, 
                        id: { not: id },
                        status: { notIn: ['CANCELLED', 'FAILED', 'ERROR', 'STALLED'] } 
                    }
                });
                if (downloadedIssuesCount === 0 && otherActiveReqs === 0) {
                    // deleteMany, not delete: a bulk deny of several issues of one series runs these
                    // PATCHes in parallel, each sees the others already CANCELLED, and each removes
                    // the skeleton — a second `delete` threw P2025 and answered 500 for a denial
                    // that had already been saved.
                    await prisma.issue.deleteMany({ where: { seriesId: series.id } });
                    await prisma.series.deleteMany({ where: { id: series.id } });
                }
            }
        }
    }
    
    if (status === 'PENDING') {
      let year = "";
      let publisher = "";
      let description = "";
      let seriesNameForBatch = reqRecord.volumeId;
      let seriesIsManga: boolean | null = null;

      if (reqRecord.volumeId && reqRecord.volumeId !== "0") {
         // beta.040: by the request's provider too - a ComicVine and a Metron series can share an id.
         const series = await prisma.series.findFirst({ where: { metadataId: reqRecord.volumeId, metadataSource: reqRecord.metadataSource || 'COMICVINE' } });
         if (series) {
             year = series.year.toString();
             publisher = series.publisher || "Unknown";
             description = series.description || "";
             seriesNameForBatch = series.name;
             seriesIsManga = series.isManga;
         }
      }
      
      const searchName = reqRecord.activeDownloadName || "";
      Logger.log(`[Request] Admin approved request: ${searchName}`, 'info');

      let shouldNotifyApproval = true;
      let approvalTitle = searchName || reqRecord.volumeId || "Unknown Comic";
      let approvalDesc = description;
      // Approving a whole series sends one PATCH per issue: those searches are a bulk ask, the same
      // batch the "N Issues Approved" alert gathers below (job-priority.ts).
      let approvedInBatch = false;

      if (reqRecord.volumeId && reqRecord.volumeId !== "0") {
          const stillPendingApproval = await prisma.request.count({
              where: {
                  userId: reqRecord.userId,
                  volumeId: reqRecord.volumeId,
                  status: 'PENDING_APPROVAL'
              }
          });

          if (stillPendingApproval > 0) {
              shouldNotifyApproval = false;
              approvedInBatch = true;
          } else {
              const twoHoursBefore = new Date(reqRecord.createdAt.getTime() - 2 * 60 * 60 * 1000);
              const twoHoursAfter = new Date(reqRecord.createdAt.getTime() + 2 * 60 * 60 * 1000);

              const batchApprovedCount = await prisma.request.count({
                  where: {
                      userId: reqRecord.userId,
                      volumeId: reqRecord.volumeId,
                      status: { not: 'PENDING_APPROVAL' }, 
                      createdAt: { gte: twoHoursBefore, lte: twoHoursAfter }
                  }
              });

              if (batchApprovedCount > 1) {
                  approvedInBatch = true;
                  approvalTitle = `${seriesNameForBatch} - ${batchApprovedCount} Issues Approved`;
                  approvalDesc = `An admin has approved your request for ${batchApprovedCount} issues of ${seriesNameForBatch}. They will begin downloading shortly.\n\n${description}`;
              }
          }
      }

      if (shouldNotifyApproval) {
          SystemNotifier.sendAlert('request_approved', {
              title: approvalTitle,
              imageUrl: reqRecord.imageUrl,
              user: token.name as string,
              requester: reqRecord.user?.username || "Unknown",
              email: reqRecord.user?.email,
              description: approvalDesc,
              publisher: publisher,
              year: year,
              date: new Date().toLocaleString()
          }).catch(() => {});
      }

      // The Series row (upserted at request time with the full-precedence verdict) is authoritative.
      // Without one (beta.040): a manga list import's request is manga; anything else is detected by its
      // SERIES name ("Naruto", not "Naruto #700" - AniList never matches the issue's name) with the
      // provider's publisher and start year when the request has a volume id.
      // beta.044: a verdict already kept for the volume (an admin's mark, an earlier detection) next.
      const keptForApproval = seriesIsManga === null && !isListImportSource(reqRecord.metadataSource)
          ? await keptMangaVerdict(mangaVerdictKey(reqRecord.metadataSource, reqRecord.volumeId))
          : null;
      let isManga: boolean;
      if (seriesIsManga !== null) {
          isManga = seriesIsManga;
      } else if (isListImportSource(reqRecord.metadataSource)) {
          isManga = true;
      } else if (keptForApproval) {
          isManga = keptForApproval.isManga;
      } else {
          const facts = reqRecord.volumeId && reqRecord.volumeId !== "0"
              ? await providerSeriesFacts(reqRecord.metadataSource || 'COMICVINE', reqRecord.volumeId)
              : null;
          isManga = await detectManga({ name: seriesNameOfRequest(searchName), publisher: { name: facts?.publisher || publisher }, year: facts?.year || 0, verdictKey: mangaVerdictKey(reqRecord.metadataSource, reqRecord.volumeId) });
      }

      searchAndDownload(id, searchName, year, publisher, isManga, skipIndexers, approvedInBatch ? JOB_PRIORITY.BULK : JOB_PRIORITY.REQUESTED).catch(e => Logger.log(getErrorMessage(e), 'error'));
    }

    evaluateTrophies(userId).catch(err => {
        Logger.log(`Trophy evaluation failed: ${getErrorMessage(err)}`, 'error');
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    Logger.log(`[Request API] Approval Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
  }
}

// Inside src/app/api/request/route.ts
export async function DELETE(request: NextRequest) {
  const token = await getToken({ req: request });
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const userId = (token.id || token.sub) as string;

  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) return NextResponse.json({ error: 'Missing parameters' }, { status: 400 });

    const reqRecord = await prisma.request.findUnique({ where: { id } });
    if (!reqRecord || reqRecord.userId !== userId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // --- NEW: ABORT ACTIVE DOWNLOAD CLIENT JOBS ---
    // If the download was handed off to qBittorrent/SABnzbd/etc., hunt it down and delete it
    if (reqRecord.status === 'DOWNLOADING' && reqRecord.downloadLink && !reqRecord.downloadLink.startsWith('http')) {
        try {
            const { DownloadService } = await import('@/lib/download-clients');
            const activeDownloads = await DownloadService.getAllActiveDownloads();
            
            // Match via Hash (or fallback to Name)
            const activeJob = activeDownloads.find((d: any) => 
                d.id.toLowerCase() === reqRecord.downloadLink?.toLowerCase() || 
                d.name === reqRecord.activeDownloadName
            );
            
            if (activeJob) {
                const clientConfig = await prisma.downloadClient.findFirst({
                    where: { name: activeJob.clientName }
                });
                
                if (clientConfig) {
                    await DownloadService.removeDownload(clientConfig, activeJob.id);
                    Logger.log(`[Request API] Terminated active download and wiped files from ${clientConfig.name} for cancelled "${reqRecord.activeDownloadName || id}"`, 'info');
                }
            }
        } catch (e) {
            Logger.log(`[Request API] Non-fatal error attempting to cancel active external download: ${e}`, 'warn');
        }
    }

    // 1. CHANGE STATUS TO CANCELLED
    await prisma.request.update({
      where: { id },
      data: { status: 'CANCELLED', notified: false }
    });

    // 2. KILL PENDING BACKGROUND JOBS IN BULLMQ
    try {
        const { omnibusQueue } = await import('@/lib/queue');
        const existingJobs = await omnibusQueue.getJobs(['waiting', 'delayed', 'active', 'paused', 'prioritized']);
        for (const job of existingJobs) {
            if (job.id === `SEARCH_${id}` || job.data?.requestId === id) {
                // job.remove() works on waiting jobs. An active search can't be removed (it is locked): it
                // writes nothing over a cancelled request (request-guard.ts, beta.011).
                await job.remove().catch(() => {});
                Logger.log(`[Request API] Removed pending background job for cancelled "${reqRecord.activeDownloadName || id}"`, 'info');
            }
        }
    } catch (e) {
        Logger.log(`[Request API] Error removing job for "${reqRecord.activeDownloadName || id}": ${e}`, 'warn');
    }

    // 3. SAFE DB-DRIVEN SERIES CLEANUP
    if (reqRecord.volumeId && reqRecord.volumeId !== "0") {
        const series = await prisma.series.findFirst({ 
            where: { metadataId: reqRecord.volumeId, metadataSource: reqRecord.metadataSource || 'COMICVINE' } 
        });
        
        if (series) {
            // Check the database to see if we actually own any files for this series
            const downloadedIssuesCount = await prisma.issue.count({
                where: { seriesId: series.id, filePath: { not: null } }
            });

            // Ensure no other active requests exist for this specific volume before we delete it
            const otherActiveReqs = await prisma.request.count({
                where: { 
                    volumeId: reqRecord.volumeId, 
                    id: { not: id },
                    status: { notIn: ['CANCELLED', 'FAILED', 'ERROR', 'STALLED'] } 
                }
            });

            if (downloadedIssuesCount === 0 && otherActiveReqs === 0) {
                await prisma.issue.deleteMany({ where: { seriesId: series.id } });
                await prisma.series.delete({ where: { id: series.id } });
                Logger.log(`[Request API] Cleaned up empty series placeholder for cancelled "${reqRecord.activeDownloadName || reqRecord.volumeId}"`, 'info');
            }
        }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    Logger.log(`[Request API] Cancel Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
  }
}
