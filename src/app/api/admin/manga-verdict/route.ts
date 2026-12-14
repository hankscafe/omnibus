// An admin's "This is manga" / "This is not manga" on a Discover item (v1.4.12-beta.044). Kept as an ADMIN
// verdict for the provider volume (MangaVerdict): Discover's New Releases and Popular and For You follow it
// at their next read, the engine's syncs follow it, and a request for the volume takes it. It doesn't change
// a library series with that id (the series dialog does that) - the reply says when the two disagree.
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { AuditLogger } from '@/lib/audit-logger';
import { mangaVerdictKey, setAdminMangaVerdict } from '@/lib/manga-verdict';

export async function POST(request: Request) {
    const session = await getServerSession(await getAuthOptions());
    if (session?.user?.role !== 'ADMIN') return NextResponse.json({ error: 'Admin required.' }, { status: 403 });

    const body = await request.json().catch(() => ({}));
    const key = mangaVerdictKey(body?.metadataSource, body?.volumeId);
    if (!key || typeof body?.isManga !== 'boolean') {
        return NextResponse.json({ error: 'Name a ComicVine or Metron volume and whether it is manga.' }, { status: 400 });
    }

    await setAdminMangaVerdict(key, body.isManga, 'marked on Discover');
    await AuditLogger.log('MARK_MANGA_VERDICT', { ...key, isManga: body.isManga }, session.user.id);

    const series = await prisma.series.findUnique({
        where: { metadataSource_metadataId: { metadataSource: key.metadataSource, metadataId: key.volumeId } },
        select: { name: true, isManga: true },
    }).catch(() => null);
    const librarySays = series && series.isManga !== body.isManga
        ? `Your library has ${series.name} as ${series.isManga ? 'manga' : 'a comic'}; change it in its series dialog to move it.`
        : null;
    return NextResponse.json({ success: true, librarySays });
}
