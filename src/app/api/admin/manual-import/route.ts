import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { Importer } from '@/lib/importer';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { AuditLogger } from '@/lib/audit-logger';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const authOptions = await getAuthOptions();
    const session = await getServerSession(authOptions);

    const { requestId, torrentName, torrentId } = await request.json();

    if (!requestId) {
      return NextResponse.json({ error: "Request ID required" }, { status: 400 });
    }

    // --- FIX: Update the request with the actual unmatched torrent info ---
    if (torrentName && torrentId) {
         await prisma.request.update({
             where: { id: requestId },
             data: {
                 activeDownloadName: torrentName,
                 downloadLink: torrentId
             }
         });
    }

    Logger.log(`[Admin API] Manual import triggered for Request: ${requestId}`, 'info');

    // Call the unified importer service
    const success = await Importer.importRequest(requestId);

    if (success) {
      if (session?.user) {
        await AuditLogger.log('MANUAL_IMPORT_TRIGGERED', { requestId, torrentName }, session.user.id);
      }
      return NextResponse.json({ success: true, message: "Import successful" });
    }

    // Needs Review slice: the import filed nothing. A download of the issue the request asked for, which
    // the library already has, closes the request without filing a second copy (importer.ts, #295) -
    // the link did its job. Otherwise the request's own note says why (a second copy of another issue,
    // an import that can't run), and only with none the general reason.
    const after = await prisma.request.findUnique({ where: { id: requestId }, select: { status: true, statusNote: true } });
    if (after?.status === 'COMPLETED') {
      if (session?.user) {
        await AuditLogger.log('MANUAL_IMPORT_TRIGGERED', { requestId, torrentName, filed: false }, session.user.id);
      }
      return NextResponse.json({ success: true, filed: false, message: after.statusNote || 'The issue was already in the library.' });
    }
    return NextResponse.json({
      success: false,
      error: after?.statusNote || "Import failed. Check system logs for path or mapping errors."
    }, { status: 500 });

  } catch (error: unknown) {
    Logger.log(`[Admin API] Manual Import CRASHED: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
  }
}