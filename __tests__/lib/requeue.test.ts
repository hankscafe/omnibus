// __tests__/lib/requeue.test.ts
// requeueWithNextRelease: the "try the next release" step shared by the cron (a client reports a
// failed download) and the importer (#240: a downloaded archive that can't be read). It blocks the
// failed link + release title, puts the request back to PENDING and searches again - or, after three
// tries, parks it STALLED.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
    updateRequest: vi.fn().mockResolvedValue({}),
    findFirstSeries: vi.fn(),
    findVolume: vi.fn(),
    searchAndDownload: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/db', () => ({
    prisma: {
        request: { update: mocks.updateRequest },
        series: { findFirst: mocks.findFirstSeries },
        attachedVolume: { findUnique: mocks.findVolume },
    },
}));
vi.mock('@/lib/automation', () => ({ searchAndDownload: mocks.searchAndDownload }));

import { requeueWithNextRelease } from '@/lib/requeue';
import { JOB_PRIORITY } from '@/lib/job-priority';

describe('requeueWithNextRelease', () => {
    beforeEach(() => {
        mocks.updateRequest.mockClear();
        mocks.searchAndDownload.mockClear();
        mocks.findFirstSeries.mockReset();
    });

    it('blocks the failed link and release title, re-queues the request and searches again', async () => {
        mocks.findFirstSeries.mockResolvedValue({ name: 'X-Men', year: 2024, publisher: 'Marvel', isManga: false });

        const outcome = await requeueWithNextRelease(
            { id: 'r1', retryCount: 0, failedLinks: '["older"]', downloadLink: 'https://dl.example/x.cbz', volumeId: 'cv_1', activeDownloadName: 'X-Men #38 (2026).cbz' },
            { title: 'X-Men #38 (2026).cbz' },
        );

        expect(outcome).toBe('requeued');
        expect(mocks.updateRequest).toHaveBeenCalledWith({
            where: { id: 'r1' },
            data: {
                status: 'PENDING',
                downloadLink: null,
                retryCount: 1,
                // Also without the extension: a direct download is named after its release, plus ".cbz" (beta.070).
                failedLinks: JSON.stringify(['older', 'https://dl.example/x.cbz', 'X-Men #38 (2026).cbz', 'X-Men #38 (2026)']),
            },
        });
        // The re-search is for a request someone is still waiting on, so it goes ahead of the Series
        // Monitor's own searches — but behind a fresh single ask.
        expect(mocks.searchAndDownload).toHaveBeenCalledWith('r1', 'X-Men #38', '2024', 'Marvel', false, false, JOB_PRIORITY.BULK);
    });

    it('never blocks the same entry twice', async () => {
        mocks.findFirstSeries.mockResolvedValue(null);
        await requeueWithNextRelease(
            { id: 'r1', retryCount: 1, failedLinks: '["https://dl.example/x.cbz"]', downloadLink: 'https://dl.example/x.cbz', volumeId: 'cv_1', activeDownloadName: 'Pack.cbz' },
            { title: 'Pack.cbz' },
        );
        const data = mocks.updateRequest.mock.calls[0][0].data;
        expect(JSON.parse(data.failedLinks)).toEqual(['https://dl.example/x.cbz', 'Pack.cbz', 'Pack']);
        expect(data.retryCount).toBe(2);
    });

    it('without a known series, searches by the request\'s own name and a year from its title', async () => {
        const outcome = await requeueWithNextRelease(
            { id: 'r2', retryCount: 0, failedLinks: null, downloadLink: 'abc123', volumeId: '0', activeDownloadName: 'Invincible Compendium (2018).cbr', name: 'Invincible Compendium' },
            { title: null },
        );
        expect(outcome).toBe('requeued');
        expect(mocks.findFirstSeries).not.toHaveBeenCalled();
        expect(JSON.parse(mocks.updateRequest.mock.calls[0][0].data.failedLinks)).toEqual(['abc123']);
        expect(mocks.searchAndDownload).toHaveBeenCalledWith('r2', 'Invincible Compendium', '2018', 'Unknown', false, false, JOB_PRIORITY.BULK);
    });

    // beta.040: a manga list import's request (no series) is searched again as manga, and a request with
    // a volume finds its series by its provider too.
    it.each(['ANILIST', 'MAL'])('searches a %s list import again as manga', async (metadataSource) => {
        await requeueWithNextRelease(
            { id: 'r3', retryCount: 0, failedLinks: null, downloadLink: 'abc', volumeId: '0', metadataSource, activeDownloadName: 'Chainsaw Man v01.cbz', name: 'Chainsaw Man' },
            { title: null },
        );
        expect(mocks.searchAndDownload).toHaveBeenCalledWith('r3', 'Chainsaw Man', '', 'Unknown', true, false, JOB_PRIORITY.BULK);
    });

    it("finds the request's series by its provider as well as its id", async () => {
        mocks.findFirstSeries.mockResolvedValue({ name: 'X-Men', year: 2024, publisher: 'Marvel', isManga: false });
        await requeueWithNextRelease(
            { id: 'r1', retryCount: 0, failedLinks: null, downloadLink: 'x', volumeId: '77', metadataSource: 'METRON', activeDownloadName: 'X-Men #38.cbz' },
            { title: null },
        );
        expect(mocks.findFirstSeries).toHaveBeenCalledWith({ where: { metadataId: '77', metadataSource: 'METRON' } });
        expect(mocks.searchAndDownload).toHaveBeenCalledWith('r1', 'X-Men #38', '2024', 'Marvel', false, false, JOB_PRIORITY.BULK);
    });

    it('after three tries the request is parked STALLED and nothing is searched', async () => {
        const outcome = await requeueWithNextRelease(
            { id: 'r3', retryCount: 3, failedLinks: '[]', downloadLink: 'https://dl.example/y.cbz', volumeId: 'cv_1', activeDownloadName: 'Y.cbz' },
            { title: 'Y.cbz' },
        );
        expect(outcome).toBe('stalled');
        // beta.022: and says why - it used to be parked with no note.
        expect(mocks.updateRequest).toHaveBeenCalledWith({ where: { id: 'r3' }, data: {
            status: 'STALLED',
            statusNote: expect.stringMatching(/3 releases were tried.*the last was "Y\.cbz".*Interactive Search/),
        } });
        expect(mocks.searchAndDownload).not.toHaveBeenCalled();
    });

    // Needs Review slice: by the time a download is re-searched, the request's name is the release's
    // title ("Batman 037 (2016) (Digital)"), which needn't carry a "#" - the search fell back to #1 - and
    // says nothing of the lane: an annual's request searched for the run's issue. The request's stored
    // number and lane (15D) say what it is for.
    describe("searches for the request's own issue", () => {
        const BATMAN = { name: 'Batman', year: 2016, publisher: 'DC Comics', isManga: false };
        const requeue = (over: Record<string, unknown>) => requeueWithNextRelease(
            { id: 'r4', retryCount: 0, failedLinks: '[]', downloadLink: 'https://dl.example/b.cbz', volumeId: 'cv_796', activeDownloadName: 'Batman 037 (2016) (Digital).cbz', ...over },
            { title: 'Batman 037 (2016) (Digital).cbz' },
        );
        const searchedFor = () => mocks.searchAndDownload.mock.calls.at(-1)?.[1];

        beforeEach(() => {
            mocks.findFirstSeries.mockResolvedValue(BATMAN);
            mocks.findVolume.mockReset();
        });

        it('by its stored number when the release title names none', async () => {
            await requeue({ issueNumber: '37' });
            expect(searchedFor()).toBe('Batman #37');
        });

        it('an annual of no volume: the series\' annual', async () => {
            await requeue({ issueNumber: '1', isAnnual: true, attachedVolumeId: null });
            expect(searchedFor()).toBe('Batman Annual #1');
            expect(mocks.findVolume).not.toHaveBeenCalled();
        });

        it("an attached volume's issue: by the volume's own name", async () => {
            mocks.findVolume.mockResolvedValueOnce({ name: "Batman '96 Annual" });
            await requeue({ issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_96' });
            expect(mocks.findVolume).toHaveBeenCalledWith({ where: { id: 'av_96' }, select: { name: true } });
            expect(searchedFor()).toBe("Batman '96 Annual #3");

            mocks.findVolume.mockResolvedValueOnce({ name: 'Ark-M' });
            await requeue({ issueNumber: '3', isAnnual: false, attachedVolumeId: 'av_ark' });
            expect(searchedFor()).toBe('Ark-M #3');
        });

        it("an attached volume with no name: the series' annual, or its issue", async () => {
            mocks.findVolume.mockResolvedValue({ name: '  ' });
            await requeue({ issueNumber: '3', isAnnual: true, attachedVolumeId: 'av_x' });
            expect(searchedFor()).toBe('Batman Annual #3');
            await requeue({ issueNumber: '3', isAnnual: false, attachedVolumeId: 'av_x' });
            expect(searchedFor()).toBe('Batman #3');
        });

        it('the run, or a request with no lane: the series\' issue', async () => {
            await requeue({ issueNumber: '37', isAnnual: false, attachedVolumeId: null });
            expect(searchedFor()).toBe('Batman #37');
            await requeue({ activeDownloadName: 'Batman #38 (2016).cbz' });
            expect(searchedFor()).toBe('Batman #38');
        });
    });

    // Request Management's "Search again (skip this release)" on a request that needs review: an
    // admin's ask, so a fresh start (as Retry is) rather than a fourth failed try, and the answer
    // never waits on the queue (with Redis down BullMQ retries for minutes - the #198 lesson).
    describe('asked by an admin', () => {
        it('searches again whatever the tries so far, and starts the count over', async () => {
            mocks.findFirstSeries.mockResolvedValue(null);
            const outcome = await requeueWithNextRelease(
                { id: 'r5', retryCount: 3, failedLinks: '[]', downloadLink: 'https://dl.example/z.cbz', volumeId: 'cv_1', activeDownloadName: 'Z.cbz' },
                { title: 'Z.cbz' },
                { byAdmin: true },
            );
            expect(outcome).toBe('requeued');
            expect(mocks.updateRequest).toHaveBeenCalledWith({
                where: { id: 'r5' },
                data: { status: 'PENDING', downloadLink: null, retryCount: 0, failedLinks: JSON.stringify(['https://dl.example/z.cbz', 'Z.cbz', 'Z']) },
            });
            expect(mocks.searchAndDownload).toHaveBeenCalledTimes(1);
        });

        it('answers while the queue does not', async () => {
            mocks.findFirstSeries.mockResolvedValue(null);
            mocks.searchAndDownload.mockImplementationOnce(() => new Promise(() => {}));
            await expect(requeueWithNextRelease(
                { id: 'r6', retryCount: 0, failedLinks: '[]', downloadLink: 'abc', volumeId: '0', activeDownloadName: 'Pack.cbz' },
                { title: null },
                { byAdmin: true },
            )).resolves.toBe('requeued');
        });
    });
});
