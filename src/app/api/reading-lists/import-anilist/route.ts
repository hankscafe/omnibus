// src/app/api/reading-lists/import-anilist/route.ts
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { Logger } from '@/lib/logger';
import { processAutomationQueue } from '@/lib/automation';
import { JOB_PRIORITY } from '@/lib/job-priority';
import { getErrorMessage } from '@/lib/utils/error';
import { mangaRequestsEnabled } from '@/lib/request-manga';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
    const authOptions = await getAuthOptions();
    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;

    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    try {
        // Gate auto-requesting behind the Request permission. The reading list itself still imports;
        // only the creation of requests for missing items is suppressed for users without permission.
        const requester = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, canRequest: true } });
        const mayRequest = requester?.role === 'ADMIN' || !!requester?.canRequest;
        const { username, requestMissing, isGlobal } = await request.json();
        if (!username) return NextResponse.json({ error: 'AniList username is required' }, { status: 400 });

        const query = `
            query ($userName: String) {
                MediaListCollection(userName: $userName, type: MANGA) {
                    lists {
                        name
                        entries {
                            media {
                                title { romaji english }
                                format
                                startDate { year }
                                coverImage { large }
                            }
                        }
                    }
                }
            }
        `;

        const response = await fetch('https://graphql.anilist.co', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ query, variables: { userName: username } })
        });

        if (!response.ok) throw new Error("Failed to locate AniList user.");
        const data = await response.json();
        const lists = data?.data?.MediaListCollection?.lists || [];

        if (lists.length === 0) return NextResponse.json({ error: "No manga lists found for this user." }, { status: 404 });

        const localManga = await prisma.series.findMany({
            where: { isManga: true },
            select: { id: true, name: true }
        });

        const normalize = (str: string) => str.toLowerCase().replace(/[^a-z0-9]/g, '');

        let listsCreated = 0;
        let totalMatchedSeries = 0;
        let missingRequested = 0;
        // beta.040: the manga-requests switch holds here too, and a light novel is never requested as manga.
        const mangaRequestsOn = requestMissing && mayRequest ? await mangaRequestsEnabled() : true;
        let skippedNovels = 0;
        let skippedByGate = 0;
        const automationQueue: any[] = [];

        for (const list of lists) {
            const listName = `AniList: ${list.name}`;
            const entries = list.entries || [];
            const matchedSeriesIds = new Set<string>();

            for (const entry of entries) {
                const engTitle = entry.media?.title?.english ? normalize(entry.media.title.english) : "";
                const romajiTitle = entry.media?.title?.romaji ? normalize(entry.media.title.romaji) : "";
                const displayTitle = entry.media?.title?.english || entry.media?.title?.romaji;

                Logger.log(`[AniList Import Debug] Evaluating AniList entry: "${displayTitle}" (Normalized Eng: "${engTitle}", Romaji: "${romajiTitle}")`, 'debug');

                const match = localManga.find(m => {
                    const localTitle = normalize(m.name);
                    return (engTitle && localTitle === engTitle) || 
                           (romajiTitle && localTitle === romajiTitle) || 
                           (engTitle && localTitle.includes(engTitle)) || 
                           (romajiTitle && localTitle.includes(romajiTitle));
                });

                if (match) {
                    Logger.log(`[AniList Import Debug] SUCCESS -> Matched AniList "${displayTitle}" to local database series [ID: ${match.id}] ("${match.name}")`, 'debug');
                    matchedSeriesIds.add(match.id);
                } else if (requestMissing && mayRequest && displayTitle && entry.media?.format === 'NOVEL') {
                    Logger.log(`[AniList Import] "${displayTitle}" is a light novel: not requested.`, 'debug');
                    skippedNovels++;
                } else if (requestMissing && mayRequest && displayTitle && !mangaRequestsOn) {
                    skippedByGate++;
                } else if (requestMissing && mayRequest && displayTitle) {
                    Logger.log(`[AniList Import Debug] FAILED -> No local match found for "${displayTitle}". Auto-requesting...`, 'debug');
                    const existingReq = await prisma.request.findFirst({
                        where: { activeDownloadName: displayTitle, userId: userId }
                    });

                    if (!existingReq) {
                        const newReq = await prisma.request.create({
                            data: {
                                // 'ANILIST': the importer, retries and re-searches know it is manga (request-manga.ts).
                                userId: userId, volumeId: "0", metadataSource: 'ANILIST', status: 'PENDING',
                                activeDownloadName: displayTitle, imageUrl: entry.media?.coverImage?.large || ""
                            }
                        });
                        
                        automationQueue.push({
                            id: newReq.id, name: displayTitle, year: entry.media?.startDate?.year?.toString() || new Date().getFullYear().toString(),
                            publisher: "Unknown", isManga: true, skipIndexers: false
                        });
                        missingRequested++;
                    }
                }
            }

            // Build the Reading List
            if (matchedSeriesIds.size > 0) {
                // Resolve the global permission BEFORE the delete (see import-mal): isGlobal comes from the
                // request body, so a non-privileged user must never reach the userId:null branch and delete
                // global lists they don't own. effectiveGlobal drives both the delete scope and the create.
                const canMakeGlobal = session?.user?.role === 'ADMIN' || session?.user?.canCreateGlobalLists === true;
                const effectiveGlobal = isGlobal === true && canMakeGlobal;

                // Delete old list if re-syncing
                await prisma.readingList.deleteMany({
                    where: { name: listName, userId: effectiveGlobal ? null : userId }
                });

                const newList = await prisma.readingList.create({
                    data: {
                        name: listName,
                        description: `Imported from AniList user: ${username}`,
                        isGlobal: effectiveGlobal,
                        userId: userId
                    }
                });

                // Grab ALL issues for the matched series
                const allIssues = await prisma.issue.findMany({
                    where: { seriesId: { in: Array.from(matchedSeriesIds) } },
                    include: { series: true }
                });

                // Sort issues by Series Name, then numerically by Issue Number
                allIssues.sort((a, b) => {
                    if (a.series.name !== b.series.name) return a.series.name.localeCompare(b.series.name);
                    return parseFloat(a.number.replace(/[^0-9.]/g, '')) - parseFloat(b.number.replace(/[^0-9.]/g, ''));
                });

                let order = 0;
                const itemsData = allIssues.map(issue => ({
                    listId: newList.id,
                    issueId: issue.id,
                    title: `${issue.series.name} #${issue.number}`,
                    order: order++
                }));

                await prisma.readingListItem.createMany({ data: itemsData });

                listsCreated++;
                totalMatchedSeries += matchedSeriesIds.size;
            }
        }

        // An import is a bulk ask (job-priority.ts): ahead of the Series Monitor, behind a single request.
        if (automationQueue.length > 0) processAutomationQueue(automationQueue, JOB_PRIORITY.BULK).catch(() => {});

        // beta.040: what wasn't requested, and why (light novels; manga requests switched off).
        const notRequested = [
            skippedNovels > 0 ? `${skippedNovels} light novel${skippedNovels === 1 ? '' : 's'} not requested.` : '',
            skippedByGate > 0 ? `${skippedByGate} missing manga not requested: manga requests are switched off (Settings → Filters).` : '',
        ].filter(Boolean).join(' ');

        if (totalMatchedSeries === 0 && missingRequested === 0) {
            return NextResponse.json({ error: `Found AniList account, but none of the manga matched your server.${notRequested ? ` ${notRequested}` : ''}` }, { status: 404 });
        }

        return NextResponse.json({ 
            success: true, 
            message: `Synced ${totalMatchedSeries} manga across ${listsCreated} reading lists! ${missingRequested > 0 ? `Queued ${missingRequested} missing manga.` : ''}${notRequested ? ` ${notRequested}` : ''}`.trim()
        });

    } catch (error: unknown) {
        Logger.log(`AniList Import Error: ${getErrorMessage(error)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
    }
}