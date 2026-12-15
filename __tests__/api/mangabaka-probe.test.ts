import { describe, it, expect, vi, beforeEach } from 'vitest';

// v1.4.12-beta.053: the MangaBaka coverage check's route - admins only, and always by the link on the series.
const mocks = vi.hoisted(() => ({
    getServerSession: vi.fn(),
    count: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
    probeSeries: vi.fn(),
}));

vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));
vi.mock('@/lib/db', () => ({ prisma: { series: { count: mocks.count, findMany: mocks.findMany, findFirst: mocks.findFirst } } }));
vi.mock('@/lib/mangabaka', async (orig) => ({ ...(await orig<typeof import('@/lib/mangabaka')>()), probeSeries: mocks.probeSeries }));

import { GET, POST } from '@/app/api/admin/mangabaka-probe/route';

const post = (body: unknown) => POST(new Request('http://localhost/api/admin/mangabaka-probe', { method: 'POST', body: JSON.stringify(body) }));
const linked = { isManga: true, mangaLinkSource: 'MANGAUPDATES', mangaLinkId: { not: null } };

describe('MangaBaka coverage check route', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getServerSession.mockResolvedValue({ user: { id: 'a1', role: 'ADMIN' } });
    });

    it('answers only an admin', async () => {
        mocks.getServerSession.mockResolvedValue({ user: { id: 'u1', role: 'USER' } });
        expect((await GET()).status).toBe(403);
        expect((await post({ seriesId: 's1' })).status).toBe(403);
        expect(mocks.findMany).not.toHaveBeenCalled();
        expect(mocks.probeSeries).not.toHaveBeenCalled();
    });

    it('lists up to 25 linked manga series, spread through the library', async () => {
        mocks.count.mockResolvedValue(80);
        mocks.findMany.mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({ id: `s${i}`, name: `S${i}` })));
        const res = await GET();
        const data = await res.json();
        expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: linked }));
        expect(data).toMatchObject({ manga: 80, linked: 50, limit: 25 });
        expect(data.series).toHaveLength(25);
        expect(data.series[1]).toEqual({ id: 's2', name: 'S2' });
    });

    it("asks MangaBaka about a series by the link stored on it, nothing from the request", async () => {
        mocks.findFirst.mockResolvedValue({ id: 's1', name: 'Berserk', mangaLinkId: '51239621230' });
        mocks.probeSeries.mockResolvedValue({ seriesId: 's1', name: 'Berserk', status: 'not_found' });
        const res = await post({ seriesId: 's1', mangaLinkId: '999' });
        expect(res.status).toBe(200);
        expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 's1', ...linked } }));
        expect(mocks.probeSeries).toHaveBeenCalledWith({ id: 's1', name: 'Berserk', mangaLinkId: '51239621230' });
        expect((await res.json()).finding.status).toBe('not_found');
    });

    it('refuses a series that is not a linked manga series, and a request naming none', async () => {
        mocks.findFirst.mockResolvedValue(null);
        expect((await post({ seriesId: 'comic1' })).status).toBe(404);
        expect((await post({})).status).toBe(400);
        expect(mocks.probeSeries).not.toHaveBeenCalled();
    });
});
