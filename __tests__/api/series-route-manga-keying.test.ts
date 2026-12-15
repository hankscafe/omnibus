// __tests__/api/series-route-manga-keying.test.ts
//
// beta.037: the series page keys a file that has no row the way the scanner numbers it - a manga
// series' (by its own flag or its library's) in manga mode, so "Berserk c025" is chapter 25 there as
// in the scanner, where a comic's reading finds no number (#1).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GET } from '@/app/api/library/series/route';
import { prisma } from '@/lib/db';
import { getReq } from '../helpers/request';

vi.mock('next-auth/next', () => ({ getServerSession: vi.fn().mockResolvedValue(null) }));
vi.mock('@/app/api/auth/[...nextauth]/options', () => ({ getAuthOptions: vi.fn(async () => ({})) }));
vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));
vi.mock('@/lib/audit-logger', () => ({ AuditLogger: { log: vi.fn() } }));
vi.mock('@/lib/library-access', () => ({
    getAccessibleLibraryPaths: vi.fn(async () => []),
    canAccessPath: vi.fn(() => true),
}));
vi.mock('@/lib/db', () => ({
    prisma: {
        library: { findMany: vi.fn() },
        series: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn() },
        issue: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn(), update: vi.fn() },
        attachedVolume: { findMany: vi.fn(async () => []) },
        favorite: { findUnique: vi.fn() },
        seriesFollow: { findUnique: vi.fn() },
        readProgress: { findMany: vi.fn() },
    }
}));
vi.mock('fs-extra', () => ({
    default: {
        existsSync: vi.fn(() => true),
        promises: { readdir: vi.fn(async () => ['Berserk c025.cbz']), access: vi.fn(async () => undefined) },
    }
}));

const F = '/library/Berserk';

describe('series page file keying in manga mode (beta.037)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (prisma.issue.findMany as any).mockResolvedValue([]);
        (prisma.issue.deleteMany as any).mockResolvedValue({ count: 0 });
        (prisma.issue.createMany as any).mockResolvedValue({ count: 1 });
        (prisma.readProgress.findMany as any).mockResolvedValue([]);
    });

    it.each([
        { how: 'a manga series', seriesManga: true, libraryManga: false, number: '25' },
        { how: 'a series in a manga library', seriesManga: false, libraryManga: true, number: '25' },
        { how: 'a comic series', seriesManga: false, libraryManga: false, number: '1' },
    ])('keys "Berserk c025.cbz" as $number for $how', async ({ seriesManga, libraryManga, number }) => {
        (prisma.library.findMany as any).mockResolvedValue([{ id: 'lib1', path: '/library', isManga: libraryManga }]);
        (prisma.series.findFirst as any).mockResolvedValue({
            id: 's1', name: 'Berserk', year: 1989, folderPath: F, metadataId: '9999', metadataSource: 'COMICVINE',
            isManga: seriesManga, libraryId: 'lib1',
        });

        await GET(getReq(`http://localhost/api/library/series?path=${encodeURIComponent(F)}`));

        const created = (prisma.issue.createMany as any).mock.calls[0][0].data;
        expect(created.map((r: any) => r.number)).toEqual([number]);
    });
});

// beta.048: the series page gets the MangaUpdates link's record for a manga series only, its synopsis sanitised.
describe("the series page's manga info (beta.048)", () => {
    const INFO = JSON.stringify({ v: 1, fetchedAt: 1, title: 'Berserk', url: 'https://www.mangaupdates.com/series/x/berserk', associated: ['ベルセルク'], type: 'Manga',
        publishers: { original: [], english: [] }, description: 'Guts<script>alert(1)</script><b>!</b>' });
    const load = async (isManga: boolean) => {
        (prisma.library.findMany as any).mockResolvedValue([{ id: 'lib1', path: '/library', isManga: false }]);
        (prisma.series.findFirst as any).mockResolvedValue({
            id: 's1', name: 'Berserk', year: 1989, folderPath: F, metadataId: '9999', metadataSource: 'COMICVINE', isManga, libraryId: 'lib1',
            mangaLinkBy: 'AUTO', mangaInfo: INFO,
        });
        return (await GET(getReq(`http://localhost/api/library/series?path=${encodeURIComponent(F)}`))).json();
    };

    beforeEach(() => {
        vi.clearAllMocks();
        (prisma.issue.findMany as any).mockResolvedValue([]);
        (prisma.issue.deleteMany as any).mockResolvedValue({ count: 0 });
        (prisma.issue.createMany as any).mockResolvedValue({ count: 1 });
        (prisma.readProgress.findMany as any).mockResolvedValue([]);
    });

    it('sends it for a manga series, with the synopsis sanitised', async () => {
        const body = await load(true);
        expect(body.mangaInfo).toMatchObject({ title: 'Berserk', associated: ['ベルセルク'], url: 'https://www.mangaupdates.com/series/x/berserk' });
        expect(body.mangaInfo.description).not.toContain('<script');
        expect(body.mangaInfo.description).toContain('Guts');
    });

    it('sends nothing for a comic', async () => {
        expect((await load(false)).mangaInfo).toBeNull();
    });
});

