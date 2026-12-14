import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), setAdmin: vi.fn(), seriesFindUnique: vi.fn() }));
vi.mock('next-auth/next', () => ({ getServerSession: mocks.session }));
vi.mock('@/lib/db', () => ({ prisma: { series: { findUnique: mocks.seriesFindUnique } } }));
vi.mock('@/lib/manga-verdict', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/manga-verdict')>()), setAdminMangaVerdict: mocks.setAdmin }));

import { POST } from '@/app/api/admin/manga-verdict/route';

// v1.4.12-beta.044: an admin's "This is manga" / "This is not manga" on a Discover item.
const mark = (body: unknown) => POST(new Request('http://localhost/api/admin/manga-verdict', { method: 'POST', body: JSON.stringify(body) }));

describe('POST /api/admin/manga-verdict', () => {
    beforeEach(() => {
        mocks.session.mockResolvedValue({ user: { id: 'admin1', role: 'ADMIN' } });
        mocks.setAdmin.mockReset().mockResolvedValue(undefined);
        mocks.seriesFindUnique.mockReset().mockResolvedValue(null);
    });

    it("keeps the admin's word for the volume", async () => {
        const res = await mark({ metadataSource: 'METRON', volumeId: 77, isManga: true });
        expect(await res.json()).toEqual({ success: true, librarySays: null });
        expect(mocks.setAdmin).toHaveBeenCalledWith({ metadataSource: 'METRON', volumeId: '77' }, true, 'marked on Discover');
    });

    it('says when the library has the series the other way, and leaves the series alone', async () => {
        mocks.seriesFindUnique.mockResolvedValue({ name: 'Berserk', isManga: true });
        const res = await mark({ metadataSource: 'COMICVINE', volumeId: '4050', isManga: false });
        expect((await res.json()).librarySays).toMatch(/Your library has Berserk as manga/);
    });

    it('refuses a non-admin, a volume it cannot key and a missing answer', async () => {
        mocks.session.mockResolvedValue({ user: { id: 'u', role: 'USER' } });
        expect((await mark({ metadataSource: 'COMICVINE', volumeId: '1', isManga: true })).status).toBe(403);
        mocks.session.mockResolvedValue({ user: { id: 'admin1', role: 'ADMIN' } });
        expect((await mark({ metadataSource: 'COMICVINE', volumeId: '0', isManga: true })).status).toBe(400);
        expect((await mark({ metadataSource: 'ANILIST', volumeId: '5', isManga: true })).status).toBe(400);
        expect((await mark({ metadataSource: 'COMICVINE', volumeId: '5' })).status).toBe(400);
        expect(mocks.setAdmin).not.toHaveBeenCalled();
    });
});
