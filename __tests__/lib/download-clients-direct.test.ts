// beta.011: a direct download still running never reopens a request a person closed meanwhile
// (cancelled in My Requests, marked completed in Request Management). downloadDirectFile writes the
// request's status as it goes - Downloading as it starts, Stalled when it fails - and used to write
// it whatever the request had become, then alerted "download failed" for a request nobody wanted.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'os';
import path from 'path';
import { discordSendAlert, loggerLog } from '../helpers/setup-global';

const mocks = vi.hoisted(() => ({
    updateMany: vi.fn(),
    engineFetchLong: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        systemSetting: { findUnique: vi.fn(async () => null) },
        request: { updateMany: mocks.updateMany, update: vi.fn(async () => ({})), findUnique: vi.fn(async () => ({ id: 'req_1', volumeId: '0', imageUrl: null, user: { username: 'reader' } })) },
        series: { findFirst: vi.fn(async () => null) },
        customHeader: { findMany: vi.fn(async () => []) },
    },
}));
vi.mock('@/lib/engine', () => ({
    ENGINE_URL: 'http://engine',
    engineHeaders: (extra: Record<string, string> = {}) => extra,
    engineFetchLong: mocks.engineFetchLong,
}));
vi.mock('@/lib/importer', () => ({ Importer: { importRequest: vi.fn() } }));
vi.mock('@/lib/hosters', () => ({ HosterEngine: { resolveLink: vi.fn() } }));

import { DownloadService } from '@/lib/download-clients';
import { HosterEngine } from '@/lib/hosters';

// Not closed: the request is still the one the download is for.
const openRequest = (id: string) => ({ id, status: { notIn: ['CANCELLED', 'COMPLETED', 'IMPORTED', 'IMPORTING'] } });
const target = path.join(os.tmpdir(), 'omnibus-direct-dl-test');
const download = () => DownloadService.downloadDirectFile('https://getcomics.org/dlds/saga-061', 'Saga 061', target, 'req_1', 'getcomics_direct');
const engineAnswers = (body: Record<string, unknown>) =>
    mocks.engineFetchLong.mockResolvedValue({ ok: true, status: 200, json: async () => body });

beforeEach(() => {
    mocks.updateMany.mockReset().mockResolvedValue({ count: 1 });
    mocks.engineFetchLong.mockReset();
});

describe('downloadDirectFile and a request closed meanwhile', () => {
    it('streams the file while its request is still open', async () => {
        engineAnswers({ success: true });

        expect(await download()).toBe(true);

        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: openRequest('req_1'),
            data: expect.objectContaining({ status: 'DOWNLOADING', progress: 0, downloadLink: 'https://getcomics.org/dlds/saga-061' }),
        });
        expect(mocks.engineFetchLong).toHaveBeenCalledTimes(1);
    });

    it("doesn't start for a request closed before its download began", async () => {
        mocks.updateMany.mockResolvedValue({ count: 0 });
        engineAnswers({ success: true });

        expect(await download()).toBe(false);

        expect(mocks.engineFetchLong).not.toHaveBeenCalled();
    });

    it('neither stalls nor alerts for a request closed while it downloaded', async () => {
        mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
        engineAnswers({ success: false, error: 'connection reset' });

        await expect(download()).rejects.toThrow('connection reset');

        expect(mocks.updateMany).toHaveBeenLastCalledWith({ where: openRequest('req_1'), data: { status: 'STALLED', progress: 0 } });
        expect(discordSendAlert).not.toHaveBeenCalled();
    });

    it('stalls an open request whose download failed, and alerts', async () => {
        engineAnswers({ success: false, error: 'connection reset' });

        await expect(download()).rejects.toThrow('connection reset');

        expect(mocks.updateMany).toHaveBeenLastCalledWith({ where: openRequest('req_1'), data: { status: 'STALLED', progress: 0 } });
        expect(discordSendAlert).toHaveBeenCalledWith('download_failed', expect.objectContaining({ title: 'Saga 061.cbz' }));
    });

    it('holds a Cloudflare-gated link for manual download only while the request is open', async () => {
        mocks.updateMany.mockResolvedValueOnce({ count: 1 });
        engineAnswers({ success: false, error: 'manual download required' });

        expect(await download()).toBe(false);

        expect(mocks.updateMany).toHaveBeenLastCalledWith({
            where: openRequest('req_1'),
            data: { status: 'MANUAL_DDL', downloadLink: 'https://getcomics.org/dlds/saga-061', activeDownloadName: 'Saga 061.cbz' },
        });
    });
});

// #277 follow-up: an Anna's Archive link the resolver can't turn into a fast download is held for a
// manual download - and the request now says why (a refused key, no membership, no downloads left
// today...), in Request Management and the log, instead of always "needs a premium API key".
// beta.024: a direct download says it is running - a stamp as it starts, a beat every 5 minutes while
// it runs, cleared as it finishes - so one nothing runs any more (the app restarted mid-download) is
// found by its stale stamp and downloaded again (stuck-downloads.ts).
describe('a direct download says it is running', () => {
    afterEach(() => { vi.useRealTimers(); });

    const beats = () => mocks.updateMany.mock.calls.filter(([args]: any[]) =>
        args?.where?.status === 'DOWNLOADING' && Object.keys(args.data ?? {}).join() === 'directDownloadAt');

    it('stamps its request as it starts, and clears the stamp once the file is down', async () => {
        engineAnswers({ success: true });

        expect(await download()).toBe(true);

        expect(mocks.updateMany).toHaveBeenCalledWith({
            where: openRequest('req_1'),
            data: expect.objectContaining({ status: 'DOWNLOADING', directDownloadAt: expect.any(Date) }),
        });
        expect(mocks.updateMany).toHaveBeenLastCalledWith({ where: openRequest('req_1'), data: { directDownloadAt: null } });
    });

    it('beats every 5 minutes while the engine streams, and stops when the download ends', async () => {
        vi.useFakeTimers();
        let finish: (v: unknown) => void = () => {};
        mocks.engineFetchLong.mockReturnValue(new Promise(resolve => { finish = resolve; }));

        const running = download();
        await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
        expect(beats()).toHaveLength(2);
        expect(beats()[0][0]).toEqual({ where: { id: 'req_1', status: 'DOWNLOADING' }, data: { directDownloadAt: expect.any(Date) } });

        finish({ ok: true, status: 200, json: async () => ({ success: true }) });
        expect(await running).toBe(true);
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        expect(beats()).toHaveLength(2);
    });

    it('stops beating when the download fails', async () => {
        vi.useFakeTimers();
        engineAnswers({ success: false, error: 'connection reset' });

        await expect(download()).rejects.toThrow('connection reset');
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

        expect(beats()).toHaveLength(0);
    });
});

describe("an Anna's Archive link held for a manual download", () => {
    const AA_LINK = 'https://annas-archive.gl/md5/d6e1dc51a50726f00ec438af21952a45';
    const aaDownload = () => DownloadService.downloadDirectFile(AA_LINK, 'Saga 061', target, 'req_1', 'annas_archive');

    it("keeps AA's reason as the request's note and logs it", async () => {
        const reason = "Anna's Archive: no fast downloads left today. They come back as older ones age out (it counts the last 18 hours).";
        vi.mocked(HosterEngine.resolveLink).mockResolvedValueOnce({ success: false, error: reason });

        expect(await aaDownload()).toBe(false);

        expect(mocks.updateMany).toHaveBeenLastCalledWith({
            where: openRequest('req_1'),
            data: { status: 'MANUAL_DDL', downloadLink: AA_LINK, activeDownloadName: 'Saga 061.cbz', statusNote: `Held for a manual download. ${reason}` },
        });
        expect(loggerLog).toHaveBeenCalledWith(expect.stringContaining(reason), 'warn');
        expect(loggerLog).not.toHaveBeenCalledWith(expect.stringContaining('needs a premium API key'), expect.anything());
        expect(mocks.engineFetchLong).not.toHaveBeenCalled();
    });

    it('says the link needs a key when no key is set', async () => {
        const reason = "Anna's Archive requires a Premium API Key for automated downloads. Add one under Settings → Downloads → Hoster Accounts.";
        vi.mocked(HosterEngine.resolveLink).mockResolvedValueOnce({ success: false, error: reason });

        expect(await aaDownload()).toBe(false);

        expect(mocks.updateMany).toHaveBeenLastCalledWith({
            where: openRequest('req_1'),
            data: expect.objectContaining({ status: 'MANUAL_DDL', statusNote: `Held for a manual download. ${reason}` }),
        });
    });

    it('still holds the link, with a plain note, when the resolver gave no reason', async () => {
        vi.mocked(HosterEngine.resolveLink).mockResolvedValueOnce({ success: false });

        expect(await aaDownload()).toBe(false);

        expect(mocks.updateMany).toHaveBeenLastCalledWith({
            where: openRequest('req_1'),
            data: expect.objectContaining({ status: 'MANUAL_DDL', statusNote: "Held for a manual download. Anna's Archive gave no fast-download link." }),
        });
    });
});
