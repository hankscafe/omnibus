// src/app/api/reader/panels/route.ts
//
// Guided view (beta.064): a page's panels and their reading order. The engine finds and keeps them; this
// route only decides who may ask (the same rule as reader/image) and never fails a reader over it: when the
// engine can't say, the answer is a page shown whole.
import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { prisma } from '@/lib/db';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { isPathWithinRoots } from '@/lib/utils/paths';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { getAccessibleLibraryPaths, canAccessPath } from '@/lib/library-access';
import { ENGINE_URL, engineHeaders } from '@/lib/engine';
import type { PagePanelsPayload } from '@/types/api/reader-panels';

const READABLE = /\.(cbz|epub|zip|cbr|rar|cb7)$/i;

function shownWhole(why: string) {
    const body: PagePanelsPayload = { kind: 'none', panels: [], order: { ltr: [], rtl: [] }, width: 0, height: 0, why, failed: true };
    return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(request: Request) {
    const { searchParams } = new URL(request.url);
    const filePath = searchParams.get('path');
    const page = searchParams.get('page');
    if (!filePath || !page) return NextResponse.json({ error: 'A path and a page are needed.' }, { status: 400 });

    try {
        const libraries = await prisma.library.findMany();
        if (!isPathWithinRoots(filePath, libraries.map(lib => lib.path))) {
            return NextResponse.json({ error: 'Unauthorized path access' }, { status: 403 });
        }
        const session = await getServerSession(await getAuthOptions());
        const accessible = await getAccessibleLibraryPaths(session?.user?.id, session?.user?.role);
        if (!canAccessPath(accessible, filePath)) {
            return NextResponse.json({ error: "You don't have access to this library." }, { status: 403 });
        }
        if (!READABLE.test(filePath)) return NextResponse.json({ error: 'Unsupported file format.' }, { status: 400 });
    } catch (e) {
        Logger.log(`[Panels] ${getErrorMessage(e)}`, 'error');
        return NextResponse.json({ error: 'Server Error' }, { status: 500 });
    }

    try {
        const res = await fetch(ENGINE_URL + '/api/reader/panels', {
            method: 'POST',
            headers: engineHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ path: filePath, entry: page }),
        });
        // 404 is a page that isn't there, or an engine older than this route.
        if (!res.ok) return shownWhole(`the engine couldn't look at this page (${res.status})`);
        const found = await res.json();
        if (!Array.isArray(found?.panels) || !Array.isArray(found?.order?.ltr) || !Array.isArray(found?.order?.rtl)) {
            return shownWhole("the engine's answer couldn't be read");
        }
        const body: PagePanelsPayload = {
            kind: found.kind, panels: found.panels, order: { ltr: found.order.ltr, rtl: found.order.rtl },
            width: found.width, height: found.height, why: found.why, v: found.v, cached: found.cached, ms: found.ms,
        };
        return NextResponse.json(body, { headers: { 'Cache-Control': 'private, max-age=300' } });
    } catch (e) {
        Logger.log(`[Panels] Engine unavailable: ${getErrorMessage(e)}`, 'debug');
        return shownWhole("the engine isn't answering");
    }
}
