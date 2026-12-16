// src/app/api/search/interactive/route.ts
import { NextResponse } from 'next/server';
import { Logger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils/error';
import { ENGINE_URL, engineHeaders } from '@/lib/engine';
import { aboutUntil, readServicePauses } from '@/lib/service-pause';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
    const { searchParams } = new URL(req.url);
    const q = searchParams.get('q');
    const year = searchParams.get('year') || undefined;
    const isManga = searchParams.get('isManga') === 'true';

    if (!q) return NextResponse.json({ error: 'Query required' }, { status: 400 });

    try {
        Logger.log(`[Interactive Search] Forwarding live search for: "${q}" to Rust Engine...`, 'info');
        
        const rustResponse = await fetch(ENGINE_URL + '/api/search/interactive', {
            method: 'POST',
            headers: engineHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ query: q, year: year || null, is_manga: isManga })
        });

        if (!rustResponse.ok) throw new Error(`Rust HTTP error: ${rustResponse.status}`);
        
        // Rust returns exactly { prowlarr: [...], getcomics: [...] }
        const results = await rustResponse.json();
        // beta.057: Interactive Search still asks GetComics while it is rate limiting us (a person asked), but
        // says so: its results may be missing until the pause ends.
        const paused = (await readServicePauses()).getcomics;
        if (paused?.reason === 'rate_limited') {
            return NextResponse.json({ ...results, notice: `GetComics is rate limiting searches, so its results may be missing. The pause ends ${aboutUntil(paused.blockedUntil)}.` });
        }
        return NextResponse.json(results);

    } catch (error: unknown) {
        Logger.log(`[Interactive Search] Error: ${getErrorMessage(error)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
    }
}