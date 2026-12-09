// beta.031 (item 30): a series' Refill Blank Fields (admin) - see src/lib/refill-blanks.ts. GET is
// what the button asks first (how many files it reads, how many Metron requests it makes); POST runs
// the engine's refill and answers what it filled.
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { Logger } from '@/lib/logger';
import { AuditLogger } from '@/lib/audit-logger';
import { getErrorMessage } from '@/lib/utils/error';
import { getServerSession } from 'next-auth/next';
import { getAuthOptions } from '@/app/api/auth/[...nextauth]/options';
import { ENGINE_URL, engineFetchLong, engineHeaders } from '@/lib/engine';
import { refillFileIssuesWhere, refillMetronCandidatesWhere, refillSummaryText, type RefillSummary } from '@/lib/refill-blanks';

type SessionUser = { id?: string; role?: string };

async function adminUser(): Promise<SessionUser | null> {
    const session = await getServerSession(await getAuthOptions());
    const user = session?.user as SessionUser | undefined;
    return user?.role === 'ADMIN' ? user : null;
}

export async function GET(request: Request) {
    try {
        if (!(await adminUser())) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
        const seriesId = new URL(request.url).searchParams.get('seriesId');
        if (!seriesId) return NextResponse.json({ error: 'Missing series ID' }, { status: 400 });
        const series = await prisma.series.findUnique({ where: { id: seriesId }, select: { id: true } });
        if (!series) return NextResponse.json({ error: 'Series not found in database.' }, { status: 404 });

        const [files, metronRequests] = await Promise.all([
            prisma.issue.count({ where: refillFileIssuesWhere(series.id) }),
            prisma.issue.count({ where: refillMetronCandidatesWhere(series.id) }),
        ]);
        return NextResponse.json({ files, metronRequests });
    } catch (error: unknown) {
        Logger.log(`Refill Blank Fields count failed: ${getErrorMessage(error)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
    }
}

export async function POST(request: Request) {
    try {
        const user = await adminUser();
        if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
        const { seriesId } = await request.json().catch(() => ({}));
        if (typeof seriesId !== 'string' || !seriesId) return NextResponse.json({ error: 'Missing series ID' }, { status: 400 });
        const series = await prisma.series.findUnique({ where: { id: seriesId }, select: { id: true, name: true } });
        if (!series) return NextResponse.json({ error: 'Series not found in database.' }, { status: 404 });

        let payload: { ok?: boolean; summary?: RefillSummary; error?: string } | null;
        try {
            const res = await engineFetchLong(ENGINE_URL + '/api/metadata/refill-blanks', {
                method: 'POST',
                headers: engineHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ series_id: series.id }),
            });
            payload = await res.json().catch(() => null);
            if (!res.ok || !payload?.ok || !payload.summary) {
                const message = payload?.error || `engine returned ${res.status}`;
                Logger.log(`[Refill] Refill Blank Fields failed for "${series.name}": ${message}`, 'warn');
                return NextResponse.json({ error: message }, { status: 502 });
            }
        } catch (e) {
            Logger.log(`[Refill] Engine unreachable for Refill Blank Fields: ${getErrorMessage(e)}`, 'error');
            return NextResponse.json({ error: 'The engine is unreachable.' }, { status: 502 });
        }

        const summary = payload.summary;
        const message = refillSummaryText(summary);
        await AuditLogger.log('REFILL_BLANK_FIELDS', { seriesId: series.id, seriesName: series.name, ...summary }, user.id);
        Logger.log(`[Refill] "${series.name}": ${message}`, 'info');
        return NextResponse.json({ success: true, summary, message });
    } catch (error: unknown) {
        Logger.log(`Refill Blank Fields failed: ${getErrorMessage(error)}`, 'error');
        return NextResponse.json({ error: getErrorMessage(error) }, { status: 500 });
    }
}
