// __tests__/api/request-manga-gate.test.ts
//
// Manga filtering on requests/downloads. Two contracts:
// 1. A new manga_requests_enabled setting (default ON, absent row = enabled) gates request
//    creation: when off, a request detected as manga is rejected before any rows are written.
// 2. Detection precedence: an existing Series row's isManga flag (set by the scanner's full
//    waterfall incl. ComicInfo) is authoritative — detectManga is only the fallback, because the
//    request-time payload (name+publisher only) is the weakest detection input we have.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { POST, PATCH } from '@/app/api/request/route';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getToken } from 'next-auth/jwt';
import { detectManga } from '@/lib/manga-detector';
import { searchAndDownload } from '@/lib/automation';
import { JOB_PRIORITY } from '@/lib/job-priority';
import { providerSeriesFacts } from '@/lib/provider-series';

vi.mock('next-auth/jwt', () => ({ getToken: vi.fn() }));
vi.mock('@/lib/automation', () => ({
    searchAndDownload: vi.fn().mockResolvedValue(undefined),
    processAutomationQueue: vi.fn()
}));
vi.mock('@/lib/trophy-evaluator', () => ({ evaluateTrophies: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/manga-detector', () => ({ detectManga: vi.fn().mockResolvedValue(false) }));
vi.mock('@/lib/metadata-fetcher', () => ({ syncSeriesMetadata: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/provider-series', () => ({ providerSeriesFacts: vi.fn().mockResolvedValue(null) }));

vi.mock('@/lib/db', () => ({
    prisma: {
        user: { findUnique: vi.fn() },
        request: { create: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), count: vi.fn() },
        series: { upsert: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
        systemSetting: { findUnique: vi.fn(), findMany: vi.fn() },
        mangaVerdict: { findUnique: vi.fn() }
    }
}));

// Settings lookup keyed by name; override per-test for the manga gate.
const settingsByKey = (overrides: Record<string, string | null> = {}) => async ({ where }: any) => {
    if (where.key in overrides) {
        const v = overrides[where.key];
        return v === null ? null : { key: where.key, value: v };
    }
    return { key: where.key, value: 'dummy' };
};

const issueRequest = (name = 'Naruto #700') => new NextRequest('http://localhost/api/request', {
    method: 'POST',
    body: JSON.stringify({ type: 'issue', name, cvId: 123, publisher: 'Shueisha', year: '1999' })
});

describe('API: request manga gate (POST)', () => {
    beforeEach(() => {
        (getToken as any).mockResolvedValue({ id: 'admin-1', role: 'ADMIN', autoApproveRequests: true, name: 'Admin' });
        (prisma.user.findUnique as any).mockResolvedValue({ id: 'admin-1', role: 'ADMIN', canRequest: true, autoApproveRequests: true });
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey());
        (prisma.systemSetting.findMany as any).mockResolvedValue([]);
        (prisma.series.findUnique as any).mockResolvedValue(null);
        (prisma.request.create as any).mockResolvedValue({ id: 'req-1', status: 'PENDING' });
        (prisma.request.findFirst as any).mockResolvedValue(null);
    });

    it('rejects a manga request with 403 when manga_requests_enabled is off', async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey({ manga_requests_enabled: 'false' }));
        (detectManga as any).mockResolvedValue(true);

        const res = await POST(issueRequest());
        const data = await res.json();

        expect(res.status).toBe(403);
        expect(data.error).toMatch(/manga/i);
        expect(prisma.request.create).not.toHaveBeenCalled();
        expect(prisma.series.upsert).not.toHaveBeenCalled();
        expect(searchAndDownload).not.toHaveBeenCalled();
    });

    // beta.042: the detector keeps its verdict under the requested volume's key.
    it("hands the detector the requested volume's key", async () => {
        (detectManga as any).mockResolvedValue(false);
        await POST(issueRequest('Batman #1'));
        expect(detectManga).toHaveBeenCalledWith(expect.objectContaining({ verdictKey: { metadataSource: 'COMICVINE', volumeId: '123' } }));
    });

    it('allows manga requests by default (no setting row)', async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey({ manga_requests_enabled: null }));
        (detectManga as any).mockResolvedValue(true);

        const res = await POST(issueRequest());

        expect(res.status).toBe(200);
        expect(prisma.request.create).toHaveBeenCalled();
    });

    it('still allows non-manga requests when the gate is on', async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey({ manga_requests_enabled: 'false' }));
        (detectManga as any).mockResolvedValue(false);

        const res = await POST(issueRequest('Batman #1'));

        expect(res.status).toBe(200);
        expect(prisma.request.create).toHaveBeenCalled();
    });

    it('trusts an existing Series.isManga=true over re-detection and applies the gate', async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey({ manga_requests_enabled: 'false' }));
        (prisma.series.findUnique as any).mockResolvedValue({ id: 'ser-1', isManga: true });

        const res = await POST(issueRequest());

        expect(res.status).toBe(403);
        expect(detectManga).not.toHaveBeenCalled();
    });

    it('trusts an existing Series.isManga=false (scanner verdict) without re-detection', async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey({ manga_requests_enabled: 'false' }));
        // The scanner's full waterfall (incl. ComicInfo + AniList) said NOT manga; a weaker
        // request-time re-detection must not override it.
        (prisma.series.findUnique as any).mockResolvedValue({ id: 'ser-1', isManga: false });
        (detectManga as any).mockResolvedValue(true);

        const res = await POST(issueRequest());

        expect(res.status).toBe(200);
        expect(detectManga).not.toHaveBeenCalled();
        expect(prisma.request.create).toHaveBeenCalled();
    });
});

describe('API: request approval reuses the stored Series.isManga (PATCH)', () => {
    beforeEach(() => {
        (getToken as any).mockResolvedValue({ id: 'admin-1', role: 'ADMIN', name: 'Admin' });
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey());
        (prisma.request.update as any).mockResolvedValue({});
        (prisma.request.count as any).mockResolvedValue(0);
    });

    it('passes the stored isManga to searchAndDownload without re-detecting', async () => {
        (prisma.request.findUnique as any).mockResolvedValue({
            id: 'req-9', userId: 'user-1', volumeId: '555', metadataSource: 'COMICVINE',
            activeDownloadName: 'Naruto #700', downloadLink: null,
            createdAt: new Date(), user: { username: 'reader', email: null }
        });
        (prisma.series.findFirst as any).mockResolvedValue({
            id: 'ser-1', name: 'Naruto', year: 1999, publisher: 'VIZ Media', description: '', isManga: true
        });

        const res = await PATCH(new NextRequest('http://localhost/api/request', {
            method: 'PATCH',
            body: JSON.stringify({ id: 'req-9', status: 'PENDING' })
        }));

        expect(res.status).toBe(200);
        expect(detectManga).not.toHaveBeenCalled();
        // searchAndDownload(id, searchName, year, publisher, isManga, skipIndexers, priority)
        expect(searchAndDownload).toHaveBeenCalledWith('req-9', 'Naruto #700', '1999', 'VIZ Media', true, false, JOB_PRIORITY.REQUESTED);
    });

    it('falls back to detection when no Series row exists', async () => {
        (prisma.request.findUnique as any).mockResolvedValue({
            id: 'req-9', userId: 'user-1', volumeId: '0', metadataSource: 'COMICVINE',
            activeDownloadName: 'Mystery Book #1', downloadLink: null,
            createdAt: new Date(), user: { username: 'reader', email: null }
        });
        (detectManga as any).mockResolvedValue(false);

        const res = await PATCH(new NextRequest('http://localhost/api/request', {
            method: 'PATCH',
            body: JSON.stringify({ id: 'req-9', status: 'PENDING' })
        }));

        expect(res.status).toBe(200);
        expect(detectManga).toHaveBeenCalled();
        expect(searchAndDownload).toHaveBeenCalledWith('req-9', 'Mystery Book #1', '', '', false, false, JOB_PRIORITY.REQUESTED);
    });
});

// An approval is one request at a time, but approving a whole series sends one per issue. Those are
// a bulk ask (the same batch the "N Issues Approved" alert gathers: the requester's other requests for
// that series, made within two hours), so they must not crowd out another reader's single request.
describe('API: approving one issue of a series batch is a bulk ask (PATCH)', () => {
    // The mocked module's functions keep Prisma's real (generic) types; this is the vi.fn behind each.
    const mockOf = (fn: unknown) => fn as ReturnType<typeof vi.fn>;

    beforeEach(() => {
        mockOf(getToken).mockResolvedValue({ id: 'admin-1', role: 'ADMIN', name: 'Admin' });
        mockOf(prisma.systemSetting.findUnique).mockImplementation(settingsByKey());
        mockOf(prisma.request.update).mockResolvedValue({});
        mockOf(prisma.request.findUnique).mockResolvedValue({
            id: 'req-3', userId: 'user-1', volumeId: '555', metadataSource: 'COMICVINE',
            activeDownloadName: 'Saga #3', downloadLink: null,
            createdAt: new Date(), user: { username: 'reader', email: null }
        });
        mockOf(prisma.series.findFirst).mockResolvedValue({
            id: 'ser-2', name: 'Saga', year: 2012, publisher: 'Image', description: '', isManga: false
        });
    });

    const approve = () => PATCH(new NextRequest('http://localhost/api/request', {
        method: 'PATCH',
        body: JSON.stringify({ id: 'req-3', status: 'PENDING' })
    }));

    it('while more of the batch still waits for approval', async () => {
        mockOf(prisma.request.count).mockResolvedValue(4); // four more issues still PENDING_APPROVAL

        expect((await approve()).status).toBe(200);
        expect(searchAndDownload).toHaveBeenCalledWith('req-3', 'Saga #3', '2012', 'Image', false, false, JOB_PRIORITY.BULK);
    });

    it('for the last approval of the batch too', async () => {
        mockOf(prisma.request.count)
            .mockResolvedValueOnce(0)  // nothing left pending approval…
            .mockResolvedValueOnce(5); // …because five of the series' requests were approved together

        expect((await approve()).status).toBe(200);
        expect(searchAndDownload).toHaveBeenCalledWith('req-3', 'Saga #3', '2012', 'Image', false, false, JOB_PRIORITY.BULK);
    });
});

// v1.4.12-beta.040: an approval with no Series row decides by the SERIES name and the provider's facts,
// finds the series by its provider too, and a manga list import's request is manga.
describe('API: request approval without a Series row (PATCH, beta.040)', () => {
    const approve = () => PATCH(new NextRequest('http://localhost/api/request', { method: 'PATCH', body: JSON.stringify({ id: 'req-9', status: 'PENDING' }) }));
    const request = (over: Record<string, unknown>) => (prisma.request.findUnique as any).mockResolvedValue({
        id: 'req-9', userId: 'user-1', volumeId: '555', metadataSource: 'COMICVINE', activeDownloadName: 'Naruto #700', downloadLink: null,
        createdAt: new Date(), user: { username: 'reader', email: null }, ...over,
    });

    beforeEach(() => {
        (getToken as any).mockResolvedValue({ id: 'admin-1', role: 'ADMIN', name: 'Admin' });
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey());
        (prisma.request.update as any).mockResolvedValue({});
        (prisma.request.count as any).mockResolvedValue(0);
        (prisma.series.findFirst as any).mockResolvedValue(null);
        (providerSeriesFacts as any).mockResolvedValue(null);
    });

    it("finds the request's series by its provider as well as its id", async () => {
        request({ metadataSource: 'METRON' });
        await approve();
        expect(prisma.series.findFirst).toHaveBeenCalledWith({ where: { metadataId: '555', metadataSource: 'METRON' } });
    });

    it("asks with the series' name and the provider's publisher and start year, not the issue's name", async () => {
        request({});
        (providerSeriesFacts as any).mockResolvedValue({ publisher: 'VIZ Media', year: 2003 });
        (detectManga as any).mockResolvedValue(true);

        expect((await approve()).status).toBe(200);

        expect(providerSeriesFacts).toHaveBeenCalledWith('COMICVINE', '555');
        expect(detectManga).toHaveBeenCalledWith({ name: 'Naruto', publisher: { name: 'VIZ Media' }, year: 2003, verdictKey: { metadataSource: 'COMICVINE', volumeId: '555' } });
        expect(searchAndDownload).toHaveBeenCalledWith('req-9', 'Naruto #700', '', '', true, false, JOB_PRIORITY.REQUESTED);
    });

    it("never asks the provider about a request with no volume", async () => {
        request({ volumeId: '0', activeDownloadName: 'Mystery Book #1' });
        await approve();
        expect(providerSeriesFacts).not.toHaveBeenCalled();
        expect(detectManga).toHaveBeenCalledWith({ name: 'Mystery Book', publisher: { name: '' }, year: 0, verdictKey: null });
    });

    it('takes an AniList or MyAnimeList list import as manga without detecting', async () => {
        for (const source of ['ANILIST', 'MAL']) {
            vi.mocked(searchAndDownload).mockClear();
            request({ volumeId: '0', metadataSource: source, activeDownloadName: 'Chainsaw Man' });
            await approve();
            expect(searchAndDownload).toHaveBeenCalledWith('req-9', 'Chainsaw Man', '', '', true, false, JOB_PRIORITY.REQUESTED);
        }
        expect(detectManga).not.toHaveBeenCalled();
        expect(providerSeriesFacts).not.toHaveBeenCalled();
    });
});

// beta.044: with no series, a verdict already kept for the volume (an admin's mark on Discover, an earlier
// detection) is taken before the detector is asked again.
describe('API: a kept manga verdict (beta.044)', () => {
    beforeEach(() => {
        (getToken as any).mockResolvedValue({ id: 'admin-1', role: 'ADMIN', autoApproveRequests: true, name: 'Admin' });
        (prisma.user.findUnique as any).mockResolvedValue({ id: 'admin-1', role: 'ADMIN', canRequest: true, autoApproveRequests: true });
        (prisma.systemSetting.findMany as any).mockResolvedValue([]);
        (prisma.series.findUnique as any).mockResolvedValue(null);
        (prisma.series.findFirst as any).mockResolvedValue(null);
        (prisma.request.create as any).mockResolvedValue({ id: 'req-1', status: 'PENDING' });
        (prisma.request.findFirst as any).mockResolvedValue(null);
        (prisma.request.update as any).mockResolvedValue({});
        (prisma.request.count as any).mockResolvedValue(0);
        (detectManga as any).mockReset().mockResolvedValue(false);
        (prisma as any).mangaVerdict.findUnique.mockReset().mockResolvedValue(null);
    });

    it("refuses a volume an admin marked manga while manga requests are off, without detecting", async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey({ manga_requests_enabled: 'false' }));
        (prisma as any).mangaVerdict.findUnique.mockResolvedValue({ verdict: 'MANGA', source: 'ADMIN' });

        const res = await POST(issueRequest('Totally Western Title #1'));

        expect(res.status).toBe(403);
        expect(detectManga).not.toHaveBeenCalled();
        expect((prisma as any).mangaVerdict.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { metadataSource_volumeId: { metadataSource: 'COMICVINE', volumeId: '123' } } }));
    });

    it('takes a kept "not manga" too, and still detects when only an UNKNOWN is kept', async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey({ manga_requests_enabled: 'false' }));
        (prisma as any).mangaVerdict.findUnique.mockResolvedValue({ verdict: 'COMIC', source: 'ANILIST' });
        (detectManga as any).mockResolvedValue(true);
        expect((await POST(issueRequest('Naruto #700'))).status).toBe(200);
        expect(detectManga).not.toHaveBeenCalled();

        (prisma as any).mangaVerdict.findUnique.mockResolvedValue({ verdict: 'UNKNOWN', source: 'DISCOVER' });
        expect((await POST(issueRequest('Naruto #700'))).status).toBe(403);
        expect(detectManga).toHaveBeenCalledTimes(1);
    });

    it('an approval with no series takes the kept verdict before asking the provider or the detector', async () => {
        (prisma.systemSetting.findUnique as any).mockImplementation(settingsByKey());
        (prisma.request.findUnique as any).mockResolvedValue({
            id: 'req-9', userId: 'user-1', volumeId: '555', metadataSource: 'COMICVINE', activeDownloadName: 'Berserk #3', downloadLink: null,
            createdAt: new Date(), user: { username: 'reader', email: null },
        });
        (prisma as any).mangaVerdict.findUnique.mockResolvedValue({ verdict: 'MANGA', source: 'ADMIN' });

        await PATCH(new NextRequest('http://localhost/api/request', { method: 'PATCH', body: JSON.stringify({ id: 'req-9', status: 'PENDING' }) }));

        expect(searchAndDownload).toHaveBeenCalledWith('req-9', 'Berserk #3', '', '', true, false, JOB_PRIORITY.REQUESTED);
        expect(detectManga).not.toHaveBeenCalled();
        expect(providerSeriesFacts).not.toHaveBeenCalled();
    });
});

