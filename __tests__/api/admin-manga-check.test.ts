import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), find: vi.fn(), apply: vi.fn(), findUnique: vi.fn() }));
vi.mock('next-auth/next', () => ({ getServerSession: mocks.session }));
vi.mock('@/lib/db', () => ({ prisma: { series: { findUnique: mocks.findUnique } } }));
vi.mock('@/lib/manga-check', () => ({ findMangaDisagreements: mocks.find }));
vi.mock('@/lib/series-edit', () => ({ applySeriesEdit: mocks.apply }));

import { GET, POST } from '@/app/api/admin/manga-check/route';

// v1.4.12-beta.047: the Manga check's route - lists, then applies or keeps by the admin's click.
const post = (body: unknown) => POST(new Request('http://localhost/api/admin/manga-check', { method: 'POST', body: JSON.stringify(body) }));

describe('/api/admin/manga-check', () => {
    beforeEach(() => {
        mocks.session.mockResolvedValue({ user: { id: 'admin1', role: 'ADMIN' } });
        mocks.find.mockReset().mockResolvedValue([{ id: 's1' }]);
        mocks.apply.mockReset().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
        mocks.findUnique.mockReset().mockResolvedValue({ name: 'Naruto', folderPath: '/comics/Naruto', isManga: false });
    });

    it('lists the disagreements for an admin', async () => {
        expect(await (await GET()).json()).toEqual({ rows: [{ id: 's1' }] });
    });

    it("applies the suggestion through the series dialog's save, claiming the flag", async () => {
        expect(await (await post({ seriesId: 's1', action: 'apply' })).json()).toEqual({ success: true, isManga: true });
        expect(mocks.apply).toHaveBeenCalledWith({ currentPath: '/comics/Naruto', isManga: true }, 'admin1', { claimMangaFlag: true });
    });

    it('passes on why the folder stayed where it is (beta.069)', async () => {
        mocks.apply.mockResolvedValue(new Response(JSON.stringify({ success: true, folderKept: 'The folder stayed where it is: x.' }), { status: 200 }));
        expect(await (await post({ seriesId: 's1', action: 'apply' })).json()).toEqual({ success: true, isManga: true, folderKept: 'The folder stayed where it is: x.' });
    });

    it('keeps the flag as it is, as the admin\'s', async () => {
        expect(await (await post({ seriesId: 's1', action: 'keep' })).json()).toEqual({ success: true, isManga: false });
        expect(mocks.apply).toHaveBeenCalledWith({ currentPath: '/comics/Naruto', isManga: false }, 'admin1', { claimMangaFlag: true });
    });

    it('refuses anyone else, a bad request and a series with no folder', async () => {
        mocks.session.mockResolvedValue({ user: { id: 'u', role: 'USER' } });
        expect((await GET()).status).toBe(403);
        expect((await post({ seriesId: 's1', action: 'apply' })).status).toBe(403);
        mocks.session.mockResolvedValue({ user: { id: 'admin1', role: 'ADMIN' } });
        expect((await post({ seriesId: 's1', action: 'flip' })).status).toBe(400);
        mocks.findUnique.mockResolvedValue({ name: 'X', folderPath: '', isManga: false });
        expect((await post({ seriesId: 's1', action: 'apply' })).status).toBe(404);
        expect(mocks.apply).not.toHaveBeenCalled();
    });

    it("passes on the save's own refusal", async () => {
        mocks.apply.mockResolvedValue(new Response(JSON.stringify({ error: 'No libraries configured in Settings.' }), { status: 400 }));
        const res = await post({ seriesId: 's1', action: 'apply' });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/No libraries/);
    });
});
