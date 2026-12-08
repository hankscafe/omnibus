// src/app/api/admin/requests/open/route.ts
//
// 15C: the Smart Matcher's request picker. A loose file's Accept asks which open requests the match
// could close: every request still waiting for its issue, the matched volume's own first and the ones
// for the file's issue marked - its number, and the lane it lands in when `annual` says whether the file
// is an annual (request-fulfilment.ts pickableRequests). The match itself closes the ones the admin
// ticks (match-series, `requestIds`).
import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { pickableRequests } from '@/lib/request-fulfilment';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import type { PickableRequestsReply } from '@/types/api/admin';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    // Middleware role-gates /api/admin/*; checked here too, as the routes that close requests do.
    const session = await getServerSession(await getAuthOptions());
    if (session?.user?.role !== 'ADMIN') return NextResponse.json({ error: 'Unauthorized' } satisfies PickableRequestsReply, { status: 403 });

    const { searchParams } = new URL(request.url);
    const volumeId = searchParams.get('volumeId')?.trim();
    if (!volumeId) return NextResponse.json({ error: 'Name the volume the file was matched to.' } satisfies PickableRequestsReply, { status: 400 });
    const metadataSource = searchParams.get('metadataSource')?.trim() || 'COMICVINE';
    const number = searchParams.get('number')?.trim() || null;
    // Whether the file is an annual, as the match reads its name: the lane it lands in. Not said (an
    // older page): the number alone marks the requests.
    const annual = searchParams.get('annual');
    const fileIsAnnual = annual === '1' ? true : annual === '0' ? false : undefined;

    const requests = await pickableRequests({ metadataSource, volumeId }, number, fileIsAnnual);
    return NextResponse.json({ requests } satisfies PickableRequestsReply);
  } catch (error: unknown) {
    Logger.log(`[Requests API] Couldn't list the open requests for the Smart Matcher: ${getErrorMessage(error)}`, 'error');
    return NextResponse.json({ error: 'Fetch Failed' } satisfies PickableRequestsReply, { status: 500 });
  }
}
