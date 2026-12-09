// beta.024: a download nothing is running any more, left at Downloading for good.
// Our own direct download stamps its request while it runs (Request.directDownloadAt); a stamp gone
// stale means the app restarted mid-download, and the download check parks the request Stalled so it is
// downloaded again. A download client's download is never acted on: System Health only names the ones
// no client lists.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { loggerLog } from '../helpers/setup-global';

const mocks = vi.hoisted(() => ({
    findMany: vi.fn(),
    updateMany: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: { request: { findMany: mocks.findMany, updateMany: mocks.updateMany } },
}));

import {
    startDirectDownloadHeartbeat,
    reconcileStuckDirectDownloads,
    unlistedDownloads,
    DIRECT_DOWNLOAD_HEARTBEAT_MS,
    DIRECT_DOWNLOAD_STALE_MS,
} from '@/lib/stuck-downloads';

const NOW = new Date('2026-12-09T12:00:00Z');
const CUTOFF = new Date(NOW.getTime() - 30 * 60 * 1000);

beforeEach(() => {
    mocks.findMany.mockReset().mockResolvedValue([]);
    mocks.updateMany.mockReset().mockResolvedValue({ count: 1 });
});

describe('the bounds', () => {
    it('beats every 5 minutes and calls a download stuck after 30 minutes without one', () => {
        expect(DIRECT_DOWNLOAD_HEARTBEAT_MS).toBe(5 * 60 * 1000);
        expect(DIRECT_DOWNLOAD_STALE_MS).toBe(30 * 60 * 1000);
    });
});

describe('startDirectDownloadHeartbeat', () => {
    afterEach(() => { vi.useRealTimers(); });

    it('stamps a request that is still Downloading every 5 minutes until stopped', async () => {
        vi.useFakeTimers();
        const stop = startDirectDownloadHeartbeat('req_1');

        await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
        expect(mocks.updateMany).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
        expect(mocks.updateMany).toHaveBeenCalledTimes(3);
        expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: 'req_1', status: 'DOWNLOADING' }, data: { directDownloadAt: expect.any(Date) } });

        stop();
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(mocks.updateMany).toHaveBeenCalledTimes(3);
    });

    it('carries on after a beat the database refused', async () => {
        vi.useFakeTimers();
        mocks.updateMany.mockRejectedValueOnce(new Error('database is locked'));
        const stop = startDirectDownloadHeartbeat('req_1');

        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(mocks.updateMany).toHaveBeenCalledTimes(2);
        stop();
    });
});

describe('reconcileStuckDirectDownloads', () => {
    it('looks only at Downloading requests whose stamp is 30 minutes old', async () => {
        await reconcileStuckDirectDownloads(NOW);

        expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { status: 'DOWNLOADING', directDownloadAt: { lt: CUTOFF } },
        }));
    });

    it('parks a stuck download Stalled, to be downloaded again, and says why', async () => {
        mocks.findMany.mockResolvedValue([{ id: 'req_1', activeDownloadName: 'Saga 061.cbz', retryCount: 0 }]);

        expect(await reconcileStuckDirectDownloads(NOW)).toBe(1);

        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: { id: 'req_1', status: 'DOWNLOADING', directDownloadAt: { lt: CUTOFF } },
            data: {
                status: 'STALLED',
                progress: 0,
                statusNote: 'The download stopped with nothing running it: the app may have restarted while it downloaded. It is downloaded again automatically.',
            },
        });
        expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining('"Saga 061.cbz" was left Downloading with nothing running it'), 'warn');
    });

    it('keeps the try count, and sends a download out of tries to Retry', async () => {
        mocks.findMany.mockResolvedValue([{ id: 'req_1', activeDownloadName: 'Saga 061.cbz', retryCount: 3 }]);

        await reconcileStuckDirectDownloads(NOW);

        const data = mocks.updateMany.mock.calls[0][0].data;
        expect(data).not.toHaveProperty('retryCount');
        expect(data.statusNote).toContain('It was tried 3 times already: use Retry to download it again.');
    });

    it('leaves a download whose beat landed since it was read', async () => {
        mocks.findMany.mockResolvedValue([{ id: 'req_1', activeDownloadName: 'Saga 061.cbz', retryCount: 0 }]);
        mocks.updateMany.mockResolvedValue({ count: 0 });

        expect(await reconcileStuckDirectDownloads(NOW)).toBe(0);
        expect(loggerLog).not.toHaveBeenCalledWith(expect.stringContaining('was left Downloading'), 'warn');
    });
});

describe('unlistedDownloads', () => {
    const req = (id: string, downloadLink: string | null, activeDownloadName: string | null) => ({ id, downloadLink, activeDownloadName });

    it('keeps the requests no client lists, by id (any case) or by name', () => {
        const requests = [
            req('r1', 'ABCDEF123', 'Saga 061'),
            req('r2', 'nzb-guid-2', 'Paper Girls 01'),
            req('r3', 'gone-hash', 'Monstress 050'),
        ];
        const listed = [{ id: 'abcdef123', name: 'Saga.061.2026' }, { id: 'SABnzbd_nzo_9', name: 'Paper Girls 01' }];

        expect(unlistedDownloads(requests, listed).map(r => r.id)).toEqual(['r3']);
    });

    it('takes an empty client list as listing none, and a blank id or name as no match', () => {
        const requests = [req('r1', 'hash', null), req('r2', '', ''), req('r3', null, 'Saga 061')];

        expect(unlistedDownloads(requests, [])).toHaveLength(3);
        expect(unlistedDownloads(requests, [{ id: '', name: '' }, { id: null, name: null }])).toHaveLength(3);
    });
});
