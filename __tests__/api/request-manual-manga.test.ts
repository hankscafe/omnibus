// __tests__/api/request-manual-manga.test.ts
//
// v1.4.12-beta.040: the manual / Interactive Search request route decides manga as the request route does
// (the series' own flag first, then detection), refuses a NEW manga request while an admin has switched
// manga requests off, never refuses a grab for an EXISTING request, and files a manga list import's
// download under the client's manga category.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/request/manual/route';
import { prisma } from '@/lib/db';
import { getToken } from 'next-auth/jwt';
import { detectManga } from '@/lib/manga-detector';
import { DownloadService } from '@/lib/download-clients';

vi.mock('@/lib/request-dedupe', () => ({ settleDuplicateOnLink: vi.fn().mockResolvedValue({ action: 'none' }) }));
vi.mock('next-auth/jwt', () => ({ getToken: vi.fn() }));
vi.mock('@/lib/automation', () => ({ searchAndDownload: vi.fn().mockResolvedValue(undefined), processAutomationQueue: vi.fn() }));
vi.mock('@/lib/trophy-evaluator', () => ({ evaluateTrophies: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/manga-detector', () => ({ detectManga: vi.fn().mockResolvedValue(false) }));
vi.mock('@/lib/metadata-fetcher', () => ({ syncSeriesMetadata: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/metadata/providers/metron-cover', () => ({ getMetronCover: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/metadata/metadata-cache', () => ({ cachedCvGet: vi.fn() }));
vi.mock('@/lib/follows', () => ({ followSeries: vi.fn().mockResolvedValue(undefined), followSeriesByCatalogId: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/logger', () => ({ Logger: { log: vi.fn() } }));
vi.mock('@/lib/audit-logger', () => ({ AuditLogger: { log: vi.fn() } }));
vi.mock('@/lib/download-clients', () => ({ DownloadService: { addDownload: vi.fn() } }));
vi.mock('@/lib/getcomics', () => ({ enabledHostersFromSetting: vi.fn(), scrapeDeepLinkViaEngine: vi.fn() }));
vi.mock('@/lib/importer', () => ({ Importer: { importRequest: vi.fn() } }));
vi.mock('@/lib/discord', () => ({ DiscordNotifier: { sendAlert: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('@/lib/mailer', () => ({ Mailer: { sendAlert: vi.fn().mockResolvedValue(undefined) } }));

vi.mock('@/lib/db', () => ({
    prisma: {
        user: { findUnique: vi.fn() },
        request: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), count: vi.fn() },
        series: { upsert: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
        issue: { findMany: vi.fn() },
        library: { findMany: vi.fn() },
        systemSetting: { findUnique: vi.fn(), findMany: vi.fn() },
        downloadClient: { findMany: vi.fn() },
        mangaVerdict: { findUnique: vi.fn() },
    }
}));


const manual = (body: Record<string, unknown>) => POST(new NextRequest('http://localhost/api/request/manual', {
    method: 'POST',
    body: JSON.stringify({ cvId: 555, name: 'Naruto', publisher: 'Unknown', year: '1999', type: 'issue', source: 'getcomics', metadataSource: 'COMICVINE', ...body }),
}));
const switchedOff = () => (prisma.systemSetting.findUnique as any).mockImplementation(async ({ where }: any) => (
    where.key === 'manga_requests_enabled' ? { key: where.key, value: 'false' } : null
));

describe('manual requests and manga (beta.040)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (getToken as any).mockResolvedValue({ id: 'user-1', role: 'USER', name: 'Reader' });
        (prisma.user.findUnique as any).mockResolvedValue({ id: 'user-1', role: 'USER', canRequest: true, autoApproveRequests: false });
        (prisma.systemSetting.findUnique as any).mockResolvedValue(null);
        (prisma.systemSetting.findMany as any).mockResolvedValue([]);
        (prisma.series.findUnique as any).mockResolvedValue(null);
        (prisma.series.findFirst as any).mockResolvedValue(null);
        (prisma.request.create as any).mockResolvedValue({ id: 'req-1' });
        (prisma.request.update as any).mockResolvedValue({});
        (detectManga as any).mockResolvedValue(false);
    });

    it('refuses a new manga request while manga requests are switched off', async () => {
        switchedOff();
        (detectManga as any).mockResolvedValue(true);

        const res = await manual({});

        expect(res.status).toBe(403);
        expect((await res.json()).error).toMatch(/manga requests are disabled/i);
        expect(prisma.request.create).not.toHaveBeenCalled();
        expect(detectManga).toHaveBeenCalledWith({ name: 'Naruto', publisher: { name: 'Unknown' }, year: 1999, verdictKey: { metadataSource: 'COMICVINE', volumeId: '555' } });
    });

    it("trusts the series' own flag over detection: a comic series is never refused", async () => {
        switchedOff();
        (prisma.series.findUnique as any).mockResolvedValue({ isManga: false });
        (detectManga as any).mockResolvedValue(true);

        const res = await manual({ name: 'Swamp Thing' });

        expect(res.status).toBe(200);
        expect(prisma.series.findUnique).toHaveBeenCalledWith({ where: { metadataSource_metadataId: { metadataSource: 'COMICVINE', metadataId: '555' } }, select: { isManga: true } });
        expect(detectManga).not.toHaveBeenCalled();
        expect(prisma.request.create).toHaveBeenCalled();
    });

    it("refuses by the series' own manga flag too", async () => {
        switchedOff();
        (prisma.series.findUnique as any).mockResolvedValue({ isManga: true });

        expect((await manual({})).status).toBe(403);
        expect(detectManga).not.toHaveBeenCalled();
    });

    it('takes a kept verdict for the volume before detecting (beta.044)', async () => {
        switchedOff();
        (prisma as any).mangaVerdict.findUnique.mockResolvedValueOnce({ verdict: 'MANGA', source: 'ADMIN' });
        expect((await manual({ name: 'Western-sounding Title' })).status).toBe(403);
        expect(detectManga).not.toHaveBeenCalled();
    });

    it('allows manga while the switch is on (no row)', async () => {
        (detectManga as any).mockResolvedValue(true);
        expect((await manual({})).status).toBe(200);
        expect(prisma.request.create).toHaveBeenCalled();
    });

    it('never refuses a grab for a request that already exists', async () => {
        switchedOff();
        (detectManga as any).mockResolvedValue(true);

        const res = await manual({ requestId: 'req-old' });

        expect(res.status).toBe(200);
        expect(detectManga).not.toHaveBeenCalled();
        expect(prisma.request.update).toHaveBeenCalled();
    });

    it("files a manga list import's grab under the client's manga category, and a comic's under the comics one", async () => {
        (prisma.user.findUnique as any).mockResolvedValue({ id: 'user-1', role: 'ADMIN', canRequest: true, autoApproveRequests: true });
        (prisma as any).downloadClient.findMany.mockResolvedValue([{ id: 'c1', name: 'qbit', protocol: 'torrent' }]);
        const grab = { requestId: 'req-old', source: 'prowlarr', cvId: 0, searchResult: { title: 'Chainsaw Man v01', downloadUrl: 'magnet:?xt=urn:btih:abc', infoHash: 'abc', protocol: 'torrent', indexer: 'Nyaa' } };

        await manual({ ...grab, metadataSource: 'ANILIST' });
        expect(vi.mocked(DownloadService.addDownload).mock.calls.at(-1)?.at(-1)).toBe(true);

        await manual({ ...grab, metadataSource: 'COMICVINE' });
        expect(vi.mocked(DownloadService.addDownload).mock.calls.at(-1)?.at(-1)).toBe(false);
    });
});

// beta.059: Anna's Archive was removed (the site was taken down). A result picked in a search window opened
// before the upgrade is refused - not turned into a request nothing would download.
describe("a pick from Anna's Archive after its removal (beta.059)", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (getToken as any).mockResolvedValue({ id: 'user-1', role: 'ADMIN', name: 'Admin' });
        (prisma.user.findUnique as any).mockResolvedValue({ id: 'user-1', role: 'ADMIN', canRequest: true, autoApproveRequests: true });
    });

    it('is refused with a reason, and no request is made', async () => {
        const res = await manual({ source: 'annas_archive', searchResult: { title: 'Saga 061.cbz', downloadUrl: 'https://annas-archive.gl/md5/d6e1dc51a50726f00ec438af21952a45' } });

        expect(res.status).toBe(410);
        expect((await res.json()).error).toMatch(/Anna's Archive was removed/);
        expect(prisma.request.create).not.toHaveBeenCalled();
        expect(prisma.request.update).not.toHaveBeenCalled();
    });
});
