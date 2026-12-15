// A manga series' MangaUpdates link, set by the admin (v1.4.12-beta.049; manga-link.ts):
//   GET  ?q=<title>                         the MangaUpdates series that could be it (manga family only)
//   POST { seriesId, by: 'ADMIN', id }      this one - kept over anything automatic, its record fetched next
//        { seriesId, by: 'NONE' }           there is none - never looked up again
//        { seriesId, by: 'AUTO' }           automatic again - looked up afresh
// Only the link columns change: no library move, no file rewrite. Admins only; a manga series only.
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { AuditLogger } from '@/lib/audit-logger';
import { searchMangaUpdates } from '@/lib/mangaupdates';
import { LINK_TYPES, queueMangaLinkFill } from '@/lib/manga-link';

async function adminId(): Promise<string | null> {
    const session = await getServerSession(await getAuthOptions());
    return session?.user?.role === 'ADMIN' ? (session.user.id as string) : null;
}

export async function GET(request: Request) {
    if (!(await adminId())) return NextResponse.json({ error: 'Admin required.' }, { status: 403 });
    const q = new URL(request.url).searchParams.get('q')?.trim() || '';
    if (q.length < 2) return NextResponse.json({ results: [] });
    const found = await searchMangaUpdates(q);
    if (!found.ok) {
        return NextResponse.json({ error: found.paused ? 'MangaUpdates is paused after too many requests; try again in a few minutes.' : "MangaUpdates didn't answer; try again." }, { status: 503 });
    }
    return NextResponse.json({ results: found.value.filter(h => LINK_TYPES.includes(h.type.toLowerCase())) });
}

export async function POST(request: Request) {
    const userId = await adminId();
    if (!userId) return NextResponse.json({ error: 'Admin required.' }, { status: 403 });
    const body = await request.json().catch(() => ({}));
    const by = body?.by;
    const id = typeof body?.id === 'string' || typeof body?.id === 'number' ? String(body.id) : '';
    if (typeof body?.seriesId !== 'string' || !['ADMIN', 'NONE', 'AUTO'].includes(by) || (by === 'ADMIN' && !/^\d+$/.test(id))) {
        return NextResponse.json({ error: 'Name a series and ADMIN with a MangaUpdates id, NONE or AUTO.' }, { status: 400 });
    }
    const series = await prisma.series.findUnique({ where: { id: body.seriesId }, select: { name: true, isManga: true } });
    if (!series) return NextResponse.json({ error: 'No such series.' }, { status: 404 });
    if (!series.isManga) return NextResponse.json({ error: 'Only a manga series has a MangaUpdates link.' }, { status: 400 });

    const data = by === 'ADMIN' ? { mangaLinkSource: 'MANGAUPDATES', mangaLinkId: id, mangaLinkBy: 'ADMIN', mangaInfo: null }
        : by === 'NONE' ? { mangaLinkSource: null, mangaLinkId: null, mangaLinkBy: 'NONE', mangaInfo: null }
        : { mangaLinkSource: null, mangaLinkId: null, mangaLinkBy: null, mangaInfo: null };
    await prisma.series.update({ where: { id: body.seriesId }, data });
    await AuditLogger.log('SET_MANGA_LINK', { seriesName: series.name, by, id: id || null }, userId);
    // The record of a picked link (or the automatic lookup) is fetched at the next chunk.
    if (by !== 'NONE') await queueMangaLinkFill();
    return NextResponse.json({ success: true });
}
