import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GET, POST } from '@/app/api/library/refill-blanks/route';
import { refillFileIssuesWhere, refillMetronCandidatesWhere, type RefillSummary } from '@/lib/refill-blanks';

// beta.031 (item 30): a series' Refill Blank Fields. GET is the button's ask (what it will read and
// how many Metron requests it makes); POST runs the engine's refill and answers what it filled.

const mocks = vi.hoisted(() => ({
    getServerSession: vi.fn(),
    seriesFindUnique: vi.fn(),
    issueCount: vi.fn(),
    engineFetchLong: vi.fn(),
    audit: vi.fn(async () => {}),
}));

vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));
vi.mock('@/app/api/auth/[...nextauth]/options', () => ({ getAuthOptions: async () => ({}) }));
vi.mock('@/lib/db', () => ({
    prisma: {
        series: { findUnique: mocks.seriesFindUnique },
        issue: { count: mocks.issueCount },
    },
}));
vi.mock('@/lib/engine', () => ({
    ENGINE_URL: 'http://engine',
    engineHeaders: (extra?: Record<string, string>) => extra || {},
    engineFetchLong: mocks.engineFetchLong,
}));
vi.mock('@/lib/audit-logger', () => ({ AuditLogger: { log: mocks.audit } }));
vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));

const SUMMARY: RefillSummary = {
    files_read: 12, issues_from_files: 3, fields_from_files: 7,
    metron_asked: 2, issues_from_metron: 1, fields_from_metron: 2,
    metron_left: 0, metron_unavailable: false, files_rewritten: 1, failed: 0,
};

const get = (qs: string) => GET(new Request(`http://localhost/api/library/refill-blanks?${qs}`));
const post = (body: unknown) => POST(new Request('http://localhost/api/library/refill-blanks', { method: 'POST', body: JSON.stringify(body) }));
const engineAnswers = (status: number, body: unknown) =>
    mocks.engineFetchLong.mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('/api/library/refill-blanks', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getServerSession.mockResolvedValue({ user: { id: 'admin_1', role: 'ADMIN' } });
        mocks.seriesFindUnique.mockResolvedValue({ id: 's1', name: 'Daredevil' });
        mocks.issueCount.mockImplementation(async ({ where }: { where: unknown }) =>
            JSON.stringify(where) === JSON.stringify(refillFileIssuesWhere('s1')) ? 12 : 3);
        engineAnswers(200, { ok: true, summary: SUMMARY });
    });

    describe('GET - the ask', () => {
        it('counts the files to read and the Metron requests to make', async () => {
            const res = await get('seriesId=s1');

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ files: 12, metronRequests: 3 });
            expect(mocks.issueCount).toHaveBeenCalledWith({ where: refillFileIssuesWhere('s1') });
            expect(mocks.issueCount).toHaveBeenCalledWith({ where: refillMetronCandidatesWhere('s1') });
        });

        it('is for admins only', async () => {
            mocks.getServerSession.mockResolvedValue({ user: { id: 'u2', role: 'USER' } });

            expect((await get('seriesId=s1')).status).toBe(403);
            expect(mocks.issueCount).not.toHaveBeenCalled();
        });

        it('needs a series it knows', async () => {
            expect((await get('')).status).toBe(400);
            mocks.seriesFindUnique.mockResolvedValue(null);
            expect((await get('seriesId=nope')).status).toBe(404);
        });
    });

    describe('POST - the refill', () => {
        it("runs the engine's refill for the series and reports and audits what it filled", async () => {
            const res = await post({ seriesId: 's1' });

            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body).toMatchObject({ success: true, summary: SUMMARY });
            expect(body.message).toContain('Filled 7 blank fields in 3 issues from their files.');
            const [url, init] = mocks.engineFetchLong.mock.calls[0];
            expect(url).toBe('http://engine/api/metadata/refill-blanks');
            expect(JSON.parse(init.body)).toEqual({ series_id: 's1' });
            expect(mocks.audit).toHaveBeenCalledWith('REFILL_BLANK_FIELDS', { seriesId: 's1', seriesName: 'Daredevil', ...SUMMARY }, 'admin_1');
        });

        it('is for admins only', async () => {
            mocks.getServerSession.mockResolvedValue(null);

            expect((await post({ seriesId: 's1' })).status).toBe(403);
            expect(mocks.engineFetchLong).not.toHaveBeenCalled();
        });

        it('needs a series it knows', async () => {
            expect((await post({})).status).toBe(400);
            mocks.seriesFindUnique.mockResolvedValue(null);
            expect((await post({ seriesId: 'nope' })).status).toBe(404);
            expect(mocks.engineFetchLong).not.toHaveBeenCalled();
        });

        it("passes on the engine's error, and audits nothing", async () => {
            engineAnswers(200, { ok: false, error: 'database is locked' });

            const res = await post({ seriesId: 's1' });

            expect(res.status).toBe(502);
            expect(await res.json()).toEqual({ error: 'database is locked' });
            expect(mocks.audit).not.toHaveBeenCalled();
        });

        it('says when the engine is unreachable', async () => {
            mocks.engineFetchLong.mockRejectedValue(new Error('ECONNREFUSED'));

            const res = await post({ seriesId: 's1' });

            expect(res.status).toBe(502);
            expect(await res.json()).toEqual({ error: 'The engine is unreachable.' });
            expect(mocks.audit).not.toHaveBeenCalled();
        });
    });
});
