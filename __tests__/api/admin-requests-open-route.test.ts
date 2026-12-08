// GET /api/admin/requests/open (15C): what the Smart Matcher's request picker offers on a loose
// file's Accept - every request still waiting for its issue, the matched volume's own first and the
// ones for the file's number marked. Which requests those are is request-fulfilment.ts's business
// (pickableRequests, tested there); the route checks who asks and passes the volume and number on.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getServerSession } from 'next-auth/next';

const mocks = vi.hoisted(() => ({ pickableRequests: vi.fn() }));

vi.mock('next-auth/next', () => ({ getServerSession: vi.fn() }));
vi.mock('@/app/api/auth/[...nextauth]/options', () => ({ getAuthOptions: vi.fn(async () => ({})) }));
vi.mock('@/lib/request-fulfilment', () => ({ pickableRequests: mocks.pickableRequests }));

import { GET } from '@/app/api/admin/requests/open/route';

const ROW = { id: 'r1', name: 'Batman #37', status: 'NOT_FOUND', userName: 'nicolas', issueNumber: '37', titleLevel: false, forSeries: true, numberMatches: true };
const get = (query: string) => GET(new Request(`http://localhost/api/admin/requests/open${query}`));

describe('GET /api/admin/requests/open', () => {
    beforeEach(() => {
        vi.mocked(getServerSession).mockResolvedValue({ user: { id: 'u_admin', name: 'adam', role: 'ADMIN' } } as never);
        mocks.pickableRequests.mockResolvedValue([ROW]);
    });

    it('refuses anyone but an admin', async () => {
        vi.mocked(getServerSession).mockResolvedValueOnce({ user: { id: 'u1', name: 'reader', role: 'USER' } } as never);

        expect((await get('?metadataSource=COMICVINE&volumeId=1234&number=37')).status).toBe(403);
        expect(mocks.pickableRequests).not.toHaveBeenCalled();
    });

    it("lists the open requests for the matched volume and the file's number", async () => {
        const res = await get('?metadataSource=METRON&volumeId=555&number=37');

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ requests: [ROW] });
        expect(mocks.pickableRequests).toHaveBeenCalledWith({ metadataSource: 'METRON', volumeId: '555' }, '37', undefined);
    });

    it('takes ComicVine when no provider is named, and no number when the file has none', async () => {
        await get('?volumeId=1234');

        expect(mocks.pickableRequests).toHaveBeenCalledWith({ metadataSource: 'COMICVINE', volumeId: '1234' }, null, undefined);
    });

    // 15C pre-tick by lane: the page says whether the loose file is an annual (as the match decides it,
    // by the file's name). A page that doesn't say (an older one) gets the number-only pre-tick.
    it("passes on whether the file is an annual, and nothing when the page doesn't say", async () => {
        await get('?volumeId=1234&number=1&annual=1');
        expect(mocks.pickableRequests).toHaveBeenLastCalledWith({ metadataSource: 'COMICVINE', volumeId: '1234' }, '1', true);

        await get('?volumeId=1234&number=1&annual=0');
        expect(mocks.pickableRequests).toHaveBeenLastCalledWith({ metadataSource: 'COMICVINE', volumeId: '1234' }, '1', false);

        await get('?volumeId=1234&number=1&annual=yes');
        expect(mocks.pickableRequests).toHaveBeenLastCalledWith({ metadataSource: 'COMICVINE', volumeId: '1234' }, '1', undefined);
    });

    it('refuses a question that names no volume', async () => {
        expect((await get('?metadataSource=COMICVINE')).status).toBe(400);
        expect(mocks.pickableRequests).not.toHaveBeenCalled();
    });

    it("answers 500 when the requests can't be read", async () => {
        mocks.pickableRequests.mockRejectedValueOnce(new Error('database is locked'));

        expect((await get('?volumeId=1234')).status).toBe(500);
    });
});
