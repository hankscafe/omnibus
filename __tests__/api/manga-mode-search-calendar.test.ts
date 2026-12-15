// v1.4.12-beta.051: under the manga mode, a reader's search and the global Calendar show the manga the mode
// shows (as Discover does) - never an admin's search (the Smart Matcher and Interactive Search use it), never
// a release of a series in the library.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ session: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), show: vi.fn() }));
vi.mock('next-auth/next', () => ({ getServerSession: mocks.session }));
vi.mock('@/lib/db', () => ({ prisma: { systemSetting: { findUnique: mocks.findUnique, findMany: mocks.findMany } } }));
vi.mock('@/lib/discover-manga-filter', () => ({ showByMangaMode: mocks.show }));

import { GET as search } from '@/app/api/search/route';
import { GET as calendar } from '@/app/api/calendar/global/route';

const RESULTS = [
    { id: 1, name: 'Naruto', publisher: 'VIZ Media', metadataSource: 'COMICVINE' },
    { id: 2, name: 'Batman', publisher: 'DC Comics', metadataSource: 'COMICVINE' },
];
const RELEASES = [
    { id: 'a', volumeId: 10, metadataSource: 'METRON', seriesName: 'Chainsaw Man', publisher: 'VIZ Media', inLibrary: false },
    { id: 'b', volumeId: 11, metadataSource: 'COMICVINE', seriesName: 'Berserk', publisher: 'Dark Horse', inLibrary: true },
    { id: 'c', volumeId: null, metadataSource: 'METRON', seriesName: 'Saga', publisher: 'Image Comics', inLibrary: false },
    { id: 'd', volumeId: null, metadataSource: 'METRON', seriesName: 'Kaiju No. 8', publisher: 'VIZ Media', inLibrary: false },
];

describe('the manga mode in search and the Calendar', () => {
    beforeEach(() => {
        mocks.findMany.mockResolvedValue([]);
        // Hide everything VIZ publishes.
        mocks.show.mockReset().mockImplementation(async (items: { publisher?: string }[]) => items.filter(i => i.publisher !== 'VIZ Media'));
        mocks.findUnique.mockImplementation(async ({ where }: { where: { key: string } }) =>
            where.key.startsWith('search_v4_') ? { value: JSON.stringify({ timestamp: Date.now(), results: RESULTS, hasMore: false }) }
            : where.key.startsWith('calendar_global_') ? { value: JSON.stringify(RELEASES) } : null);
    });

    it("hides what the mode hides from a reader's search", async () => {
        mocks.session.mockResolvedValue({ user: { id: 'u', role: 'USER' } });
        const body = await (await search(new Request('http://localhost/api/search?q=naruto&provider=COMICVINE'))).json();
        expect(body.results.map((r: { id: number }) => r.id)).toEqual([2]);
        expect(mocks.show).toHaveBeenCalledWith([expect.objectContaining({ volumeId: 1, metadataSource: 'COMICVINE' }), expect.objectContaining({ volumeId: 2 })]);
    });

    it("never hides anything from an admin's search", async () => {
        mocks.session.mockResolvedValue({ user: { id: 'a', role: 'ADMIN' } });
        const body = await (await search(new Request('http://localhost/api/search?q=naruto&provider=COMICVINE'))).json();
        expect(body.results.map((r: { id: number }) => r.id)).toEqual([1, 2]);
        expect(mocks.show).not.toHaveBeenCalled();
    });

    it('hides what the mode hides from the Calendar, but never a release of a series in the library', async () => {
        mocks.session.mockResolvedValue({ user: { id: 'u', role: 'USER' } });
        const body = await (await calendar(new Request('http://localhost/api/calendar/global?weekOffset=0'))).json();
        expect(body.releases.map((r: { id: string }) => r.id)).toEqual(['b', 'c']);
        expect(mocks.show.mock.calls[0][0].map((r: { id: string }) => r.id)).toEqual(['a', 'c', 'd']);
    });
});
