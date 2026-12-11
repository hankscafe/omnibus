import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { DownloadService } from '@/lib/download-clients';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { AuditLogger } from '@/lib/audit-logger';
import { settleDuplicateOnLink } from '@/lib/request-dedupe';
import { requestIsManga } from '@/lib/request-manga';

export async function POST(req: Request) {
  try {
    const authOptions = await getAuthOptions();
    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;

    const body = await req.json();
    const { guid, downloadUrl, title, protocol, requestId, infoHash } = body; 

    if (!requestId) return NextResponse.json({ error: 'Request ID missing' }, { status: 400 });

    const urlToDownload = downloadUrl || guid;
    if (!urlToDownload) return NextResponse.json({ error: 'Download URL missing' }, { status: 400 });

    // Fetch the download clients configured by the admin
    const clients = await prisma.downloadClient.findMany();
    if (clients.length === 0) {
        return NextResponse.json({ error: 'No download client configured in Settings.' }, { status: 400 });
    }

    // Try to match the client by protocol (torrent vs usenet), otherwise fallback to the first available client
    const client = clients.find(c => c.protocol.toLowerCase() === protocol.toLowerCase()) || clients[0];

    const downloadHash = infoHash || guid;

    if (downloadHash) {
        const duplicateDownload = await settleDuplicateOnLink(downloadHash, requestId);

        if (duplicateDownload.action === 'park') {
             Logger.log(`[Admin Download] Batch torrent already downloading (${downloadHash}). Queuing for batch extraction.`, 'info');
             await prisma.request.update({
                 where: { id: requestId },
                 data: { status: 'DOWNLOADING', downloadLink: downloadHash, progress: 0 }
             });
             return NextResponse.json({ success: true });
        }
        if (duplicateDownload.action === 'join') {
             // #240 PR B: the pack is already in the watched folder for another request — the
             // request waits on that import (the reconciler closes it) instead of re-downloading.
             Logger.log(`[Admin Download] Pack already in the watched folder (${downloadHash}). Joining its wait.`, 'info');
             await prisma.request.update({
                 where: { id: requestId },
                 data: { status: 'IMPORTING', progress: 100, downloadLink: downloadHash }
             });
             return NextResponse.json({ success: true, waiting: true });
        }
        if (duplicateDownload.action === 'settle') {
             return NextResponse.json({ success: true, settled: duplicateDownload.status });
        }
    }

    // Resolve manga-vs-comics from the request's series so the download is filed under the right
    // category/label in the client (manga → second configured category).
    const dlReq = await prisma.request.findUnique({ where: { id: requestId }, select: { volumeId: true, metadataSource: true } });
    const dlSeries = dlReq ? await prisma.series.findFirst({ where: { metadataId: dlReq.volumeId, metadataSource: dlReq.metadataSource }, select: { isManga: true } }) : null;

    // Send the link to the unified DownloadService
    await DownloadService.addDownload(client, urlToDownload, title, 0, 0, dlReq ? requestIsManga(dlReq, dlSeries) : false);

    await prisma.request.update({
      where: { id: requestId },
      data: {
        status: 'DOWNLOADING',
        downloadLink: downloadHash || "PENDING_MATCH", 
        progress: 0
      }
    });

    if (userId) {
        await AuditLogger.log('ADMIN_SENT_TO_CLIENT', { title, protocol }, userId);
    }

    return NextResponse.json({ success: true });

  } catch (error: unknown) {
    Logger.log(`Download Error: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: 'Failed to send to client' }, { status: 500 });
  }
}