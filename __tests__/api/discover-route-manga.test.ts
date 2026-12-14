// v1.4.12-beta.044: the Discover read route asks the manga mode again before it pages the feed, so a page
// stays full and an admin's mark applies at once.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ cache: vi.fn(), show: vi.fn() }));
vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { findUnique: mocks.cache },
        request: { findMany: vi.fn().mockResolvedValue([]) },
        issue: { findMany: vi.fn().mockResolvedValue([]) },
    },
}));
vi.mock('next-auth/next', () => ({ getServerSession: vi.fn().mockResolvedValue({ user: { id: 'u1', role: 'USER' } }) }));
vi.mock('@/lib/library-access', () => ({ getAccessibleLibraryIds: vi.fn().mockResolvedValue('ALL') }));
vi.mock('@/lib/discover-manga-filter', () => ({ showByMangaMode: mocks.show }));

import { GET } from '@/app/api/discover/route';

const feed = Array.from({ length: 6 }, (_, i) => ({ id: i, volumeId: String(i + 1), name: `V${i + 1} #1`, issueNumber: '1', image: null, publisher: 'X' }));

describe('GET /api/discover and the manga mode', () => {
    beforeEach(() => {
        mocks.cache.mockResolvedValue({ key: 'discover_cache_new', value: JSON.stringify(feed) });
        mocks.show.mockReset().mockImplementation(async (items: { volumeId: string }[]) => items.filter(i => i.volumeId !== '2'));
    });

    it('filters the whole feed before taking a page, so the page stays full', async () => {
        const res = await GET(new Request('http://localhost/api/discover?type=new&offset=0&limit=3'));
        const body = await res.json();

        expect(mocks.show).toHaveBeenCalledWith(feed);
        expect(body.results.map((r: { volumeId: string }) => r.volumeId)).toEqual(['1', '3', '4']);
        expect(body.nextOffset).toBe(3);

        const next = await (await GET(new Request('http://localhost/api/discover?type=new&offset=3&limit=3'))).json();
        expect(next.results.map((r: { volumeId: string }) => r.volumeId)).toEqual(['5', '6']);
        expect(next.nextOffset).toBeNull();
    });
});
