// "Manga check" (v1.4.12-beta.047, src/lib/manga-check.ts): the library's series whose manga flag disagrees
// with what Omnibus knows now. GET lists them; POST { seriesId, action } applies the suggestion ("apply":
// saved like the series dialog - library move, ComicInfo, the flag becomes the admin's) or keeps the flag as
// it is ("keep": the flag becomes the admin's, never listed again). Nothing changes without a click.
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { AuditLogger } from '@/lib/audit-logger';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { findMangaDisagreements } from '@/lib/manga-check';
import { applySeriesEdit } from '@/lib/series-edit';

async function adminId(): Promise<string | null> {
    const session = await getServerSession(await getAuthOptions());
    return session?.user?.role === 'ADMIN' ? (session.user.id as string) : null;
}

export async function GET() {
    if (!(await adminId())) return NextResponse.json({ error: 'Admin required.' }, { status: 403 });
    try {
        return NextResponse.json({ rows: await findMangaDisagreements() });
    } catch (e) {
        Logger.log(`[Manga Check] Couldn't list the library's disagreements: ${getErrorMessage(e)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(e) }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const userId = await adminId();
    if (!userId) return NextResponse.json({ error: 'Admin required.' }, { status: 403 });
    const body = await request.json().catch(() => ({}));
    const action = body?.action;
    if (typeof body?.seriesId !== 'string' || (action !== 'apply' && action !== 'keep')) {
        return NextResponse.json({ error: 'Name a series and "apply" or "keep".' }, { status: 400 });
    }
    const series = await prisma.series.findUnique({ where: { id: body.seriesId }, select: { name: true, folderPath: true, isManga: true } });
    if (!series?.folderPath) return NextResponse.json({ error: 'That series has no folder in the library.' }, { status: 404 });

    const isManga = action === 'apply' ? !series.isManga : series.isManga;
    const res = await applySeriesEdit({ currentPath: series.folderPath, isManga }, userId, { claimMangaFlag: true });
    if (!res.ok) return res;
    const { folderKept } = await res.json().catch(() => ({})) as { folderKept?: string };
    await AuditLogger.log('MANGA_CHECK', { seriesName: series.name, action, isManga }, userId);
    return NextResponse.json({ success: true, isManga, ...(folderKept ? { folderKept } : {}) });
}
