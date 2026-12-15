// MangaBaka coverage check (v1.4.12-beta.053, src/lib/mangabaka.ts). GET picks the manga series to ask about
// (up to 25 with a MangaUpdates link, spread through the library); POST { seriesId } asks MangaBaka about one of
// them by the link stored on the series - never an id or address from the request. Read-only: nothing is saved.
// Settings → Discovery drives it one series at a time, so no request runs long.
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { evenSample, MANGABAKA_PROBE_LIMIT, probeSeries } from '@/lib/mangabaka';

async function isAdmin(): Promise<boolean> {
    const session = await getServerSession(await getAuthOptions());
    return session?.user?.role === 'ADMIN';
}

const linked = { isManga: true, mangaLinkSource: 'MANGAUPDATES', mangaLinkId: { not: null } };

export async function GET() {
    if (!(await isAdmin())) return NextResponse.json({ error: 'Admin required.' }, { status: 403 });
    try {
        const [manga, all] = await Promise.all([
            prisma.series.count({ where: { isManga: true } }),
            prisma.series.findMany({ where: linked, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
        ]);
        return NextResponse.json({ manga, linked: all.length, limit: MANGABAKA_PROBE_LIMIT, series: evenSample(all, MANGABAKA_PROBE_LIMIT) });
    } catch (e) {
        Logger.log(`[MangaBaka] Couldn't list the manga series to check: ${getErrorMessage(e)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
    }
}

export async function POST(request: Request) {
    if (!(await isAdmin())) return NextResponse.json({ error: 'Admin required.' }, { status: 403 });
    const body = await request.json().catch(() => ({}));
    if (typeof body?.seriesId !== 'string') return NextResponse.json({ error: 'Name a series.' }, { status: 400 });
    try {
        const series = await prisma.series.findFirst({ where: { id: body.seriesId, ...linked }, select: { id: true, name: true, mangaLinkId: true } });
        if (!series) return NextResponse.json({ error: 'That series is not a manga series with a MangaUpdates link.' }, { status: 404 });
        const finding = await probeSeries(series);
        Logger.log(`[MangaBaka] Coverage check: ${series.name} - ${finding.status}`, 'debug');
        return NextResponse.json({ finding });
    } catch (e) {
        Logger.log(`[MangaBaka] Coverage check failed: ${getErrorMessage(e)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
    }
}
