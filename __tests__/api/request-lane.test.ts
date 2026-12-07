// __tests__/api/request-lane.test.ts
//
// 15D: a request from the series page says which lane of the series it is for - the run, an
// annual (its volume when it has one), a collected edition's book or a Special's. The route keeps
// the lane only for a volume of the series the request is filed under, and takes the volume's own
// kind over the page's word.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST } from '@/app/api/request/route';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getToken } from 'next-auth/jwt';
import { loggerLog } from '../helpers/setup-global';

vi.mock('next-auth/jwt', () => ({ getToken: vi.fn() }));
vi.mock('@/lib/automation', () => ({
    searchAndDownload: vi.fn().mockResolvedValue(undefined),
    processAutomationQueue: vi.fn()
}));
vi.mock('@/lib/trophy-evaluator', () => ({ evaluateTrophies: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/manga-detector', () => ({ detectManga: vi.fn().mockResolvedValue(false) }));
vi.mock('@/lib/metadata-fetcher', () => ({ syncSeriesMetadata: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/metadata/providers/metron-cover', () => ({ getMetronCover: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/follows', () => ({
    followSeries: vi.fn().mockResolvedValue(undefined),
    followSeriesByCatalogId: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        user: { findUnique: vi.fn() },
        request: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), count: vi.fn() },
        series: { upsert: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
        attachedVolume: { findUnique: vi.fn() },
        library: { findMany: vi.fn() },
        systemSetting: { findUnique: vi.fn(), findMany: vi.fn() }
    }
}));

const batman = { id: 's_batman', metadataId: '796', metadataSource: 'COMICVINE', cvId: 796, metronId: 4021 };
const volumes: Record<string, { id: string; kind: string; series: typeof batman }> = {
    av_96: { id: 'av_96', kind: 'ANNUAL', series: batman },
    av_owls: { id: 'av_owls', kind: 'COLLECTED', series: batman },
    av_arkm: { id: 'av_arkm', kind: 'SPECIAL', series: batman },
    av_saga: { id: 'av_saga', kind: 'ANNUAL', series: { id: 's_saga', metadataId: '555', metadataSource: 'COMICVINE', cvId: 555, metronId: null } as never },
};

const ask = async (body: Record<string, unknown>) => {
    const res = await POST(new NextRequest('http://localhost/api/request', {
        method: 'POST',
        body: JSON.stringify({ type: 'issue', cvId: '796', name: 'Batman #1', publisher: 'DC Comics', year: '2016', issueNumber: '1', metadataSource: 'COMICVINE', ...body })
    }));
    expect(res.status).toBe(200);
    return vi.mocked(prisma.request.create).mock.calls.at(-1)![0].data as Record<string, unknown>;
};

describe('POST /api/request: the lane a request is for (15D)', () => {
    beforeEach(() => {
        vi.mocked(getToken).mockResolvedValue({ id: 'user-1', role: 'USER', name: 'Reader' } as never);
        vi.mocked(prisma.user.findUnique).mockResolvedValue({ id: 'user-1', role: 'USER', canRequest: true, autoApproveRequests: true } as never);
        vi.mocked(prisma.systemSetting.findUnique).mockImplementation((async ({ where }: { where: { key: string } }) => ({ key: where.key, value: 'dummy' })) as never);
        vi.mocked(prisma.systemSetting.findMany).mockResolvedValue([]);
        vi.mocked(prisma.series.findUnique).mockResolvedValue(null);
        vi.mocked(prisma.request.create).mockResolvedValue({ id: 'req-1', status: 'PENDING' } as never);
        vi.mocked(prisma.attachedVolume.findUnique).mockImplementation((async ({ where }: { where: { id: string } }) => volumes[where.id] ?? null) as never);
    });

    it("files a run issue's request in the run", async () => {
        expect(await ask({ isAnnual: false, attachedVolumeId: null })).toMatchObject({ isAnnual: false, attachedVolumeId: null, issueNumber: '1' });
    });

    it("files an annual's request under its annual volume", async () => {
        expect(await ask({ name: 'Batman Annual #1', isAnnual: true, attachedVolumeId: 'av_96' }))
            .toMatchObject({ isAnnual: true, attachedVolumeId: 'av_96', activeDownloadName: 'Batman Annual #1' });
    });

    it('files an annual with no volume yet as an annual', async () => {
        expect(await ask({ name: 'Batman Annual #1', isAnnual: true })).toMatchObject({ isAnnual: true, attachedVolumeId: null });
        expect(prisma.attachedVolume.findUnique).not.toHaveBeenCalled();
    });

    it("takes the volume's own kind over the page's word", async () => {
        expect(await ask({ isAnnual: false, attachedVolumeId: 'av_96' })).toMatchObject({ isAnnual: true, attachedVolumeId: 'av_96' });
        expect(await ask({ isAnnual: true, attachedVolumeId: 'av_arkm' })).toMatchObject({ isAnnual: false, attachedVolumeId: 'av_arkm' });
    });

    it("knows the series by the other provider's id it stores, or by its local id", async () => {
        expect(await ask({ cvId: '4021', metadataSource: 'METRON', isAnnual: true, attachedVolumeId: 'av_96' })).toMatchObject({ attachedVolumeId: 'av_96' });
        expect(await ask({ cvId: 's_batman', isAnnual: true, attachedVolumeId: 'av_96' })).toMatchObject({ attachedVolumeId: 'av_96' });
    });

    it("files no lane for a volume of another series, or one that is gone", async () => {
        expect(await ask({ isAnnual: true, attachedVolumeId: 'av_saga' })).toMatchObject({ isAnnual: null, attachedVolumeId: null });
        expect(loggerLog).toHaveBeenCalledWith(expect.stringMatching(/av_saga.*796/), 'warn');
        expect(await ask({ isAnnual: true, attachedVolumeId: 'av_gone' })).toMatchObject({ isAnnual: null, attachedVolumeId: null });
        // Its id alone, whatever the page says: never a volume of the same number on another provider.
        expect(await ask({ cvId: '796', metadataSource: 'METRON', isAnnual: true, attachedVolumeId: 'av_96' })).toMatchObject({ isAnnual: null, attachedVolumeId: null });
    });

    it('files no lane when the page sends none, or sends nonsense', async () => {
        expect(await ask({})).toMatchObject({ isAnnual: null, attachedVolumeId: null });
        expect(await ask({ isAnnual: 'yes', attachedVolumeId: 42 })).toMatchObject({ isAnnual: null, attachedVolumeId: null });
        expect(prisma.attachedVolume.findUnique).not.toHaveBeenCalled();
    });

    it('files no lane for a request that is not for one issue', async () => {
        expect(await ask({ type: 'manga', isAnnual: true, attachedVolumeId: 'av_96' })).toMatchObject({ isAnnual: null, attachedVolumeId: null });
    });

    // #203 COLLECTED: a trade is searched for by its own title. The route used to tack the book's
    // number on ("Batman: The Court of Owls #1"), hunting for a single issue that isn't the book.
    it("never adds the number to a collected edition's own title", async () => {
        expect(await ask({ name: 'Batman: The Court of Owls', isAnnual: false, attachedVolumeId: 'av_owls' }))
            .toMatchObject({ activeDownloadName: 'Batman: The Court of Owls', issueNumber: '1', attachedVolumeId: 'av_owls' });
        // Everything else still carries its number.
        expect(await ask({ name: 'Absolute Batman: Ark-M', isAnnual: false, attachedVolumeId: 'av_arkm' }))
            .toMatchObject({ activeDownloadName: 'Absolute Batman: Ark-M #1' });
        expect(await ask({ name: 'Batman: The Court of Owls' })).toMatchObject({ activeDownloadName: 'Batman: The Court of Owls #1' });
    });
});
