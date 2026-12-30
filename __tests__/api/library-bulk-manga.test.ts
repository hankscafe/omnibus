// v1.4.12-beta.043 (Adam: "move like the dialog"): bulk Manga / Comic saves each series exactly as the series
// dialog does (src/lib/series-edit.ts), claiming the flag for the admin; a series with no folder gets the
// flag and the claim alone; failures are named.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    getServerSession: vi.fn(),
    seriesFindMany: vi.fn(),
    seriesUpdate: vi.fn(),
    applySeriesEdit: vi.fn(),
}));
vi.mock('next-auth/next', () => ({ getServerSession: mocks.getServerSession }));
vi.mock('@/lib/db', () => ({ prisma: { series: { findMany: mocks.seriesFindMany, update: mocks.seriesUpdate } } }));
vi.mock('@/lib/series-edit', () => ({ applySeriesEdit: mocks.applySeriesEdit }));

import { POST } from '@/app/api/library/route';

const bulk = (status: 'MANGA' | 'COMIC', seriesIds = ['a', 'b']) => POST(new Request('http://localhost/api/library', {
    method: 'POST', body: JSON.stringify({ seriesIds, action: 'bulk-manga', status }),
}));

describe('bulk Manga / Comic (beta.043)', () => {
    beforeEach(() => {
        mocks.getServerSession.mockResolvedValue({ user: { id: 'admin1', role: 'ADMIN' } });
        mocks.seriesFindMany.mockResolvedValue([
            { id: 'a', name: 'Berserk', folderPath: '/comics/Dark Horse/Berserk (2003)' },
            { id: 'b', name: 'Vagabond', folderPath: '/comics/Viz/Vagabond (2002)' },
        ]);
        mocks.seriesUpdate.mockReset().mockResolvedValue({});
        mocks.applySeriesEdit.mockReset().mockResolvedValue(new Response(JSON.stringify({ success: true, changed: true }), { status: 200 }));
    });

    it("saves each series through the dialog's save, claiming the flag", async () => {
        const res = await bulk('MANGA');

        expect(await res.json()).toEqual({ success: true, saved: 2, failed: [], notMoved: [] });
        expect(mocks.applySeriesEdit).toHaveBeenCalledWith({ currentPath: '/comics/Dark Horse/Berserk (2003)', isManga: true }, 'admin1', { claimMangaFlag: true });
        expect(mocks.applySeriesEdit).toHaveBeenCalledWith({ currentPath: '/comics/Viz/Vagabond (2002)', isManga: true }, 'admin1', { claimMangaFlag: true });
        expect(mocks.seriesUpdate).not.toHaveBeenCalled();
    });

    it("names the series that were saved but whose folder stayed, not being theirs alone (beta.069)", async () => {
        mocks.applySeriesEdit.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, changed: true, folderKept: "The folder stayed where it is: it's a library's main folder." }), { status: 200 }));
        const res = await bulk('MANGA');
        expect(await res.json()).toEqual({ success: true, saved: 2, failed: [], notMoved: ['Berserk'] });
    });

    it('marks comics the same way', async () => {
        await bulk('COMIC', ['a']);
        expect(mocks.applySeriesEdit.mock.calls[0][0]).toMatchObject({ isManga: false });
    });

    it('gives a series with no folder the flag and the claim alone', async () => {
        mocks.seriesFindMany.mockResolvedValue([{ id: 'c', name: 'Provider Only', folderPath: '' }]);
        await bulk('MANGA', ['c']);
        expect(mocks.applySeriesEdit).not.toHaveBeenCalled();
        expect(mocks.seriesUpdate).toHaveBeenCalledWith({ where: { id: 'c' }, data: { isManga: true, isMangaSource: 'ADMIN' } });
    });

    it('names the series it could not save, and fails only when none was saved', async () => {
        mocks.applySeriesEdit
            .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'x' }), { status: 400 }))
            .mockRejectedValueOnce(new Error('disk full'));
        const res = await bulk('MANGA');
        expect(res.status).toBe(500);
        expect((await res.json()).error).toContain('Berserk, Vagabond');

        mocks.applySeriesEdit.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'x' }), { status: 400 }));
        const partial = await bulk('MANGA');
        expect(await partial.json()).toEqual({ success: true, saved: 1, failed: ['Berserk'], notMoved: [] });
    });

    it('is for admins only', async () => {
        mocks.getServerSession.mockResolvedValue({ user: { id: 'u1', role: 'USER' } });
        expect((await bulk('MANGA')).status).toBe(403);
        expect(mocks.applySeriesEdit).not.toHaveBeenCalled();
    });
});
