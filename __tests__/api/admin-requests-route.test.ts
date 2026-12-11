// GET /api/admin/requests hands Request Management each request's note (beta.008): why it is Not
// Found Yet, Stalled, Needs Review, or still sitting at 100%. My Requests' own route (/api/request)
// maps its fields one by one and does not, so the per-source detail stays with admins.
//
// PATCH (beta.010) is Request Management's "Mark completed": which requests close, and how, is
// request-fulfilment.ts's business (tested there); the route checks who asks, passes the choice on,
// takes the closed requests' queued searches off the queue and writes the audit entry.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getServerSession } from 'next-auth/next';
import { auditLog } from '../helpers/setup-global';

const mocks = vi.hoisted(() => ({
    markRequestsCompleted: vi.fn(),
    getJob: vi.fn(),
    removeJob: vi.fn(),
    requeueWithNextRelease: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        request: {
            findMany: vi.fn(async () => [{
                id: 'r1', userId: 'u1', volumeId: '101', metadataSource: 'COMICVINE', activeDownloadName: 'Saga #61',
                status: 'NOT_FOUND', progress: 0, downloadLink: null, imageUrl: null, retryCount: 0,
                statusNote: 'GetComics: nothing found · Prowlarr: 12 results, none matched',
                createdAt: new Date('2026-10-20T12:00:00Z'), updatedAt: new Date('2026-10-21T12:00:00Z'),
                user: { username: 'reader' },
            }]),
        },
        series: { findMany: vi.fn(async () => []) },
    },
}));
vi.mock('next-auth/next', () => ({ getServerSession: vi.fn() }));
vi.mock('@/app/api/auth/[...nextauth]/options', () => ({ getAuthOptions: vi.fn(async () => ({})) }));
vi.mock('@/lib/request-fulfilment', () => ({ markRequestsCompleted: mocks.markRequestsCompleted }));
vi.mock('@/lib/queue', () => ({ omnibusQueue: { getJob: mocks.getJob } }));
vi.mock('@/lib/requeue', () => ({ requeueWithNextRelease: mocks.requeueWithNextRelease }));

import { GET, PATCH } from '@/app/api/admin/requests/route';
import { prisma } from '@/lib/db';

describe('GET /api/admin/requests', () => {
    it("includes each request's note", async () => {
        const rows = await (await GET(new Request('http://localhost/api/admin/requests'))).json();
        expect(rows[0]).toMatchObject({ id: 'r1', status: 'NOT_FOUND', statusNote: 'GetComics: nothing found · Prowlarr: 12 results, none matched' });
    });

    // Request Management's Release Date column: the date an UNRELEASED request waits for, read from its
    // issue's row in the series - the date the Series Monitor moves it on by (requested-release.ts).
    it("gives an UNRELEASED request its issue's release date, and every other request none", async () => {
        const request = (id: string, status: string, volumeId: string, activeDownloadName: string) => ({
            id, userId: 'u1', volumeId, metadataSource: 'COMICVINE', activeDownloadName, status, statusNote: null,
            progress: 0, downloadLink: null, imageUrl: null, retryCount: 0, user: { username: 'reader' },
            createdAt: new Date('2026-10-20T12:00:00Z'), updatedAt: new Date('2026-10-20T12:00:00Z'),
        });
        vi.mocked(prisma.request.findMany).mockResolvedValueOnce([
            request('r_waits', 'UNRELEASED', 'v70', 'Saga #70'),
            request('r_unknown', 'UNRELEASED', 'v70', 'Saga #99'),
            request('r_other', 'NOT_FOUND', 'v70', 'Saga #69'),
            request('r_elsewhere', 'PENDING', 'v9', 'X-Men #5'),
        ] as never);
        vi.mocked(prisma.series.findMany)
            .mockResolvedValueOnce([]) // the requests' names
            .mockResolvedValueOnce([{ id: 's1', metadataId: 'v70', name: 'Saga', publisher: 'Image', isManga: false, issues: [
                { number: '69', releaseDate: '2026-11-04', attachedVolumeId: null, attachedVolume: null },
                { number: '70', releaseDate: '2026-12-02', attachedVolumeId: null, attachedVolume: null },
            ] }] as never);

        const rows: { id: string; releaseDate: string | null }[] = await (await GET(new Request('http://localhost/api/admin/requests'))).json();
        const releaseDate = (id: string) => rows.find(r => r.id === id)?.releaseDate;

        expect(releaseDate('r_waits')).toBe('2026-12-02');
        expect(releaseDate('r_unknown')).toBeNull();
        expect(releaseDate('r_other')).toBeNull();
        expect(releaseDate('r_elsewhere')).toBeNull();
        // Only the UNRELEASED requests' series are read for it.
        expect(vi.mocked(prisma.series.findMany).mock.calls[1][0]).toMatchObject({
            where: { OR: [{ metadataId: { in: ['v70'] } }, { id: { in: ['v70'] } }] },
        });
    });

    // A series with no provider id is requested under its own id; the Series Monitor finds it by that.
    it("finds the date of a series requested under the series' own id", async () => {
        vi.mocked(prisma.request.findMany).mockResolvedValueOnce([{
            id: 'r_local', userId: 'u1', volumeId: 's_local', metadataSource: 'COMICVINE', activeDownloadName: 'Local Hero #2',
            status: 'UNRELEASED', statusNote: null, progress: 0, downloadLink: null, imageUrl: null, retryCount: 0,
            user: { username: 'reader' }, createdAt: new Date('2026-10-20T12:00:00Z'), updatedAt: new Date('2026-10-20T12:00:00Z'),
        }] as never);
        vi.mocked(prisma.series.findMany)
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ id: 's_local', metadataId: null, name: 'Local Hero', publisher: null, isManga: false, issues: [
                { number: '2', releaseDate: '2027-01-06', attachedVolumeId: null, attachedVolume: null },
            ] }] as never);

        const rows: { id: string; releaseDate: string | null }[] = await (await GET(new Request('http://localhost/api/admin/requests'))).json();

        expect(rows[0].releaseDate).toBe('2027-01-06');
    });

    // The Admin Hub's queues read the active list; 15C: its "Link to request..." dropdown also offers
    // the requests parked waiting for their issue, which a finished download is often the answer to.
    const ACTIVE = ['PENDING', 'PENDING_APPROVAL', 'MANUAL_DDL', 'DOWNLOADING', 'STALLED', 'FAILED', 'ERROR', 'NEEDS_REVIEW'];
    const statusesAskedFor = () => (vi.mocked(prisma.request.findMany).mock.calls.at(-1)?.[0] as { where: { status?: { in: string[] } } }).where.status?.in;

    // beta.040: each row carries the request's manga verdict, which Interactive Search passes on.
    it("gives each request its manga verdict: its series' flag, or a manga list import's", async () => {
        vi.mocked(prisma.request.findMany).mockResolvedValueOnce([
            { id: 'a', userId: 'u1', volumeId: '101', metadataSource: 'COMICVINE', activeDownloadName: 'Berserk v01', status: 'NOT_FOUND', createdAt: new Date(), updatedAt: new Date(), user: { username: 'r' } },
            { id: 'b', userId: 'u1', volumeId: '202', metadataSource: 'COMICVINE', activeDownloadName: 'Saga #61', status: 'NOT_FOUND', createdAt: new Date(), updatedAt: new Date(), user: { username: 'r' } },
            { id: 'c', userId: 'u1', volumeId: '0', metadataSource: 'ANILIST', activeDownloadName: 'Chainsaw Man', status: 'NOT_FOUND', createdAt: new Date(), updatedAt: new Date(), user: { username: 'r' } },
            { id: 'd', userId: 'u1', volumeId: '0', metadataSource: 'COMICVINE', activeDownloadName: 'Mystery #1', status: 'NOT_FOUND', createdAt: new Date(), updatedAt: new Date(), user: { username: 'r' } },
        ] as any);
        vi.mocked(prisma.series.findMany).mockResolvedValueOnce([
            { metadataId: '101', metadataSource: 'COMICVINE', name: 'Berserk', year: 2003, folderPath: '/m/Berserk', isManga: true },
            { metadataId: '202', metadataSource: 'COMICVINE', name: 'Saga', year: 2012, folderPath: '/c/Saga', isManga: false },
        ] as any);

        const rows = await (await GET(new Request('http://localhost/api/admin/requests'))).json();

        expect(Object.fromEntries(rows.map((r: { id: string; isManga: boolean }) => [r.id, r.isManga]))).toEqual({ a: true, b: false, c: true, d: false });
        expect(vi.mocked(prisma.series.findMany).mock.calls.at(-1)?.[0]).toMatchObject({ select: expect.objectContaining({ isManga: true }) });
    });

    it('lists the active requests alone when asked for those', async () => {
        await GET(new Request('http://localhost/api/admin/requests?activeOnly=true'));

        expect([...statusesAskedFor()!].sort()).toEqual([...ACTIVE].sort());
    });

    it('adds the requests waiting for their issue when asked to', async () => {
        await GET(new Request('http://localhost/api/admin/requests?activeOnly=true&includeWaiting=true'));

        expect([...statusesAskedFor()!].sort()).toEqual([...ACTIVE, 'UNRELEASED', 'NOT_FOUND', 'AWAITING_RELEASE'].sort());
    });

    it('lists every request when asked for no subset', async () => {
        await GET(new Request('http://localhost/api/admin/requests?includeWaiting=true'));

        expect(statusesAskedFor()).toBeUndefined();
    });
});

describe('PATCH /api/admin/requests (Mark completed)', () => {
    const patch = (body: unknown) => PATCH(new Request('http://localhost/api/admin/requests', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    const completed = (...ids: string[]) => ids.map(id => ({ id, activeDownloadName: `${id} name` }));

    beforeEach(() => {
        vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'u_admin', name: 'adam', role: 'ADMIN' } } as never);
        mocks.markRequestsCompleted.mockResolvedValue({ completed: completed('r1', 'r2'), skipped: ['r9'] });
        mocks.getJob.mockImplementation(async (id: string) => ({ id, remove: mocks.removeJob }));
        mocks.removeJob.mockResolvedValue(undefined);
    });

    it('refuses anyone but an admin', async () => {
        vi.mocked(getServerSession).mockResolvedValueOnce({ user: { id: 'u1', name: 'reader', role: 'USER' } } as never);

        expect((await patch({ action: 'complete', ids: ['r1'] })).status).toBe(403);
        expect(mocks.markRequestsCompleted).not.toHaveBeenCalled();
    });

    it('refuses a body that names no requests or another action', async () => {
        expect((await patch({ action: 'complete', ids: [] })).status).toBe(400);
        expect((await patch({ action: 'complete' })).status).toBe(400);
        expect((await patch({ action: 'cancel', ids: ['r1'] })).status).toBe(400);
        expect(mocks.markRequestsCompleted).not.toHaveBeenCalled();
    });

    it("marks the chosen requests completed in the admin's name, telling the requester unless asked not to", async () => {
        const res = await patch({ action: 'complete', ids: ['r1', 'r2', 'r9'] });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, completed: 2, skipped: ['r9'] });
        expect(mocks.markRequestsCompleted).toHaveBeenCalledWith(['r1', 'r2', 'r9'], { notify: true, by: 'adam' });
        expect(auditLog).toHaveBeenCalledWith('COMPLETE_REQUEST', {
            requestIds: ['r1', 'r2'], titles: ['r1 name', 'r2 name'], notify: true,
        }, 'u_admin');

        await patch({ action: 'complete', ids: ['r1'], notify: false });
        expect(mocks.markRequestsCompleted).toHaveBeenLastCalledWith(['r1'], { notify: false, by: 'adam' });
    });

    // Housekeeping: the search worker skips a closed request's search when its job starts (queue.ts),
    // so this only keeps the queue to what is still wanted.
    it('takes the queued search of every request it closed off the queue', async () => {
        mocks.getJob.mockImplementation(async (id: string) => id === 'SEARCH_r2' ? null : { id, remove: mocks.removeJob });

        await patch({ action: 'complete', ids: ['r1', 'r2', 'r9'] });
        await new Promise(r => setTimeout(r, 0)); // the removal runs after the answer

        expect(mocks.getJob).toHaveBeenCalledWith('SEARCH_r1');
        expect(mocks.getJob).toHaveBeenCalledWith('SEARCH_r2');
        expect(mocks.getJob).not.toHaveBeenCalledWith('SEARCH_r9');
        expect(mocks.removeJob).toHaveBeenCalledTimes(1);
    });

    it('still answers when a queued search cannot be removed', async () => {
        mocks.removeJob.mockRejectedValue(new Error('job is locked'));

        const res = await patch({ action: 'complete', ids: ['r1', 'r2'] });

        expect(res.status).toBe(200);
        expect(auditLog).toHaveBeenCalled();
    });

    // With Redis down BullMQ retries its commands for minutes; the requests are already closed by then,
    // so the answer must not wait on the queue (the dialog sat on its spinner in the lab walk). Awaiting
    // the removal again hangs this test red.
    it('answers while the queue does not', async () => {
        mocks.getJob.mockImplementation(() => new Promise(() => {}));

        const res = await patch({ action: 'complete', ids: ['r1', 'r2'] });

        expect(res.status).toBe(200);
        expect(auditLog).toHaveBeenCalled();
    });
});

// Needs Review slice: Request Management's "Search again (skip this release)". A request that needs
// review got a download that wasn't its issue, or never reached the library; Retry would fetch the same
// link again. This blocks the release it got and searches again (requeue.ts), in the admin's name.
describe('PATCH /api/admin/requests (Search again)', () => {
    const patch = (body: unknown) => PATCH(new Request('http://localhost/api/admin/requests', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    const reviewed = (id: string) => ({
        id, retryCount: 1, failedLinks: '[]', downloadLink: `https://dl.example/${id}.cbz`, volumeId: '796',
        activeDownloadName: `Batman 037 (${id}).cbz`, issueNumber: '37', isAnnual: false, attachedVolumeId: null,
    });

    beforeEach(() => {
        vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'u_admin', name: 'adam', role: 'ADMIN' } } as never);
        mocks.requeueWithNextRelease.mockReset().mockResolvedValue('requeued');
    });

    it('refuses anyone but an admin', async () => {
        vi.mocked(getServerSession).mockResolvedValueOnce({ user: { id: 'u1', name: 'reader', role: 'USER' } } as never);

        expect((await patch({ action: 'search_again', ids: ['r1'] })).status).toBe(403);
        expect(mocks.requeueWithNextRelease).not.toHaveBeenCalled();
    });

    it('refuses a body that names no requests', async () => {
        const res = await patch({ action: 'search_again', ids: [] });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('Name the requests to search again.');
    });

    it('searches again for each named request that needs review, skipping the release it got, in the admin\'s name', async () => {
        vi.mocked(prisma.request.findMany).mockResolvedValueOnce([reviewed('r1'), reviewed('r2')] as never);

        const res = await patch({ action: 'search_again', ids: ['r1', 'r2', 'r9'] });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true, searching: 2, skipped: ['r9'] });
        expect(vi.mocked(prisma.request.findMany).mock.calls.at(-1)?.[0]).toMatchObject({
            where: { id: { in: ['r1', 'r2', 'r9'] }, status: 'NEEDS_REVIEW' },
        });
        expect(mocks.requeueWithNextRelease).toHaveBeenCalledTimes(2);
        expect(mocks.requeueWithNextRelease).toHaveBeenCalledWith(reviewed('r1'), { title: 'Batman 037 (r1).cbz' }, { byAdmin: true });
        expect(mocks.requeueWithNextRelease).toHaveBeenCalledWith(reviewed('r2'), { title: 'Batman 037 (r2).cbz' }, { byAdmin: true });
        expect(auditLog).toHaveBeenCalledWith('SEARCH_AGAIN_REQUEST', {
            requestIds: ['r1', 'r2'], titles: ['Batman 037 (r1).cbz', 'Batman 037 (r2).cbz'],
        }, 'u_admin');
    });

    it('says so when none of them needs review', async () => {
        vi.mocked(prisma.request.findMany).mockResolvedValueOnce([] as never);

        const res = await patch({ action: 'search_again', ids: ['r1'] });

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('Only a request that needs review can be searched again here.');
        expect(mocks.requeueWithNextRelease).not.toHaveBeenCalled();
    });
    // The answer never waits on the queue: an admin's requeue fires its search without waiting for it
    // (requeue.test.ts, "answers while the queue does not").
});
