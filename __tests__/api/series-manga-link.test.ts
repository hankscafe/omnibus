import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), findUnique: vi.fn(), update: vi.fn(), search: vi.fn(), queue: vi.fn() }));
vi.mock('next-auth/next', () => ({ getServerSession: mocks.session }));
vi.mock('@/lib/db', () => ({ prisma: { series: { findUnique: mocks.findUnique, update: mocks.update } } }));
vi.mock('@/lib/mangaupdates', () => ({ searchMangaUpdates: mocks.search }));
vi.mock('@/lib/manga-link', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/manga-link')>()), queueMangaLinkFill: mocks.queue }));

import { GET, POST } from '@/app/api/library/series/manga-link/route';

// v1.4.12-beta.049: the admin's MangaUpdates link for a manga series - a pick, "none", or automatic again.
const post = (body: unknown) => POST(new Request('http://localhost/api/library/series/manga-link', { method: 'POST', body: JSON.stringify(body) }));
const search = (q: string) => GET(new Request(`http://localhost/api/library/series/manga-link?q=${encodeURIComponent(q)}`));

describe('/api/library/series/manga-link', () => {
    beforeEach(() => {
        mocks.session.mockResolvedValue({ user: { id: 'admin1', role: 'ADMIN' } });
        mocks.findUnique.mockReset().mockResolvedValue({ name: 'Tower of God', isManga: true });
        mocks.update.mockReset().mockResolvedValue({});
        mocks.queue.mockReset().mockResolvedValue(undefined);
        mocks.search.mockReset().mockResolvedValue({ ok: true, value: [
            { id: '9', title: 'Tower of God', hitTitle: 'Tower of God', type: 'Manhwa', year: 2010 },
            { id: '10', title: 'Tower of God (Novel)', hitTitle: 'Tower of God', type: 'Novel', year: 2015 },
        ] });
    });

    it('searches MangaUpdates for manga only', async () => {
        expect(await (await search('Tower of God')).json()).toEqual({ results: [{ id: '9', title: 'Tower of God', hitTitle: 'Tower of God', type: 'Manhwa', year: 2010 }] });
        expect(await (await search('x')).json()).toEqual({ results: [] });
        mocks.search.mockResolvedValue({ ok: false, paused: true });
        const paused = await search('Tower of God');
        expect(paused.status).toBe(503);
        expect((await paused.json()).error).toMatch(/paused/);
    });

    it("keeps the admin's pick and fetches its record next", async () => {
        expect((await post({ seriesId: 's1', by: 'ADMIN', id: '9' })).status).toBe(200);
        expect(mocks.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { mangaLinkSource: 'MANGAUPDATES', mangaLinkId: '9', mangaLinkBy: 'ADMIN', mangaInfo: null } });
        expect(mocks.queue).toHaveBeenCalled();
    });

    it("keeps 'none' and never looks it up; 'automatic' clears it for a fresh lookup", async () => {
        await post({ seriesId: 's1', by: 'NONE' });
        expect(mocks.update).toHaveBeenLastCalledWith({ where: { id: 's1' }, data: { mangaLinkSource: null, mangaLinkId: null, mangaLinkBy: 'NONE', mangaInfo: null } });
        expect(mocks.queue).not.toHaveBeenCalled();
        await post({ seriesId: 's1', by: 'AUTO' });
        expect(mocks.update).toHaveBeenLastCalledWith({ where: { id: 's1' }, data: { mangaLinkSource: null, mangaLinkId: null, mangaLinkBy: null, mangaInfo: null } });
        expect(mocks.queue).toHaveBeenCalledTimes(1);
    });

    it('refuses a comic, a pick with no id, an unknown choice, no series and anyone but an admin', async () => {
        mocks.findUnique.mockResolvedValue({ name: 'Batman', isManga: false });
        expect((await post({ seriesId: 's1', by: 'NONE' })).status).toBe(400);
        mocks.findUnique.mockResolvedValue(null);
        expect((await post({ seriesId: 's1', by: 'NONE' })).status).toBe(404);
        expect((await post({ seriesId: 's1', by: 'ADMIN' })).status).toBe(400);
        expect((await post({ seriesId: 's1', by: 'ADMIN', id: '../x' })).status).toBe(400);
        expect((await post({ seriesId: 's1', by: 'MAYBE' })).status).toBe(400);
        mocks.session.mockResolvedValue({ user: { id: 'u', role: 'USER' } });
        expect((await post({ seriesId: 's1', by: 'NONE' })).status).toBe(403);
        expect((await search('Tower')).status).toBe(403);
        expect(mocks.update).not.toHaveBeenCalled();
    });
});
