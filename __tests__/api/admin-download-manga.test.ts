// v1.4.12-beta.040: an admin's grab for a request goes to the download client's manga category when the
// request is manga - its series' flag, or a manga list import's (which has no series).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    clients: vi.fn(),
    requestFindUnique: vi.fn(),
    requestUpdate: vi.fn(),
    seriesFindFirst: vi.fn(),
    addDownload: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        downloadClient: { findMany: mocks.clients },
        request: { findUnique: mocks.requestFindUnique, update: mocks.requestUpdate },
        series: { findFirst: mocks.seriesFindFirst },
    },
}));
vi.mock('next-auth/next', () => ({ getServerSession: vi.fn().mockResolvedValue({ user: { id: 'admin-1', role: 'ADMIN' } }) }));
vi.mock('@/lib/download-clients', () => ({ DownloadService: { addDownload: mocks.addDownload } }));
vi.mock('@/lib/request-dedupe', () => ({ settleDuplicateOnLink: vi.fn().mockResolvedValue({ action: 'none' }) }));

import { POST } from '@/app/api/admin/download/route';

const grab = () => POST(new Request('http://localhost/api/admin/download', {
    method: 'POST',
    body: JSON.stringify({ requestId: 'req-1', downloadUrl: 'magnet:?xt=urn:btih:abc', title: 'Chainsaw Man v01', protocol: 'torrent', infoHash: 'abc' }),
}));

describe("an admin's grab for a request (beta.040)", () => {
    beforeEach(() => {
        mocks.clients.mockResolvedValue([{ id: 'c1', name: 'qbit', protocol: 'torrent' }]);
        mocks.requestUpdate.mockResolvedValue({});
        mocks.addDownload.mockResolvedValue(undefined);
    });

    it.each([
        { label: 'an AniList list import', req: { volumeId: '0', metadataSource: 'ANILIST' }, series: null, manga: true },
        { label: 'a MyAnimeList list import', req: { volumeId: '0', metadataSource: 'MAL' }, series: null, manga: true },
        { label: 'a series-less ComicVine request', req: { volumeId: '0', metadataSource: 'COMICVINE' }, series: null, manga: false },
        { label: 'a manga series', req: { volumeId: '9', metadataSource: 'COMICVINE' }, series: { isManga: true }, manga: true },
        { label: 'a comic series', req: { volumeId: '9', metadataSource: 'COMICVINE' }, series: { isManga: false }, manga: false },
    ])('$label goes to the manga category: $manga', async ({ req, series, manga }) => {
        mocks.requestFindUnique.mockResolvedValue(req);
        mocks.seriesFindFirst.mockResolvedValue(series);

        const res = await grab();

        expect(res.status).toBe(200);
        expect(mocks.addDownload.mock.calls.at(-1)?.at(-1)).toBe(manga);
    });
});
