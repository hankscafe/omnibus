// Calendar fix A (beta.040): which issues count as "just released" for the Series Monitor's fast re-search
// of not-found requests. A release date is a day, not an instant, so the window's first day counts whole.
import { describe, it, expect, vi } from 'vitest';

const seriesFindMany = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db', () => ({ prisma: { series: { findMany: seriesFindMany } } }));

import { releasedWithinDays, requestedIssueRows, FRESH_RELEASE_DAYS, FRESH_RETRY_HOURS } from '@/lib/requested-release';

const NOW = new Date('2026-11-15T12:00:00Z');

describe('releasedWithinDays', () => {
    it('takes an issue released today or in the last N days', () => {
        expect(releasedWithinDays('2026-11-15', 14, NOW)).toBe(true);
        expect(releasedWithinDays('2026-11-12', 14, NOW)).toBe(true);
        // 14 days back is 2026-11-01 12:00; that whole day is in.
        expect(releasedWithinDays('2026-11-01', 14, NOW)).toBe(true);
    });

    it('leaves out an issue released before the window', () => {
        expect(releasedWithinDays('2026-10-31', 14, NOW)).toBe(false);
        expect(releasedWithinDays('2025-11-12', 14, NOW)).toBe(false);
    });

    it('leaves out an issue that is not out yet', () => {
        expect(releasedWithinDays('2026-11-16', 14, NOW)).toBe(false);
    });

    it('leaves out a missing or unreadable date', () => {
        expect(releasedWithinDays(null, 14, NOW)).toBe(false);
        expect(releasedWithinDays(undefined, 14, NOW)).toBe(false);
        expect(releasedWithinDays('', 14, NOW)).toBe(false);
        expect(releasedWithinDays('soon', 14, NOW)).toBe(false);
    });

    it('reads a month-only date as the first of that month', () => {
        expect(releasedWithinDays('2026-11', 14, NOW)).toBe(true);
        expect(releasedWithinDays('2026-10', 14, NOW)).toBe(false);
    });

    it('uses the current time when none is given', () => {
        const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
        expect(releasedWithinDays(yesterday, FRESH_RELEASE_DAYS)).toBe(true);
    });

    it('looks two weeks back, at most twice a day', () => {
        // The engine's monitor window looks the same 14 days back (monitor.rs WINDOW_PAST_DAYS).
        expect(FRESH_RELEASE_DAYS).toBe(14);
        expect(FRESH_RETRY_HOURS).toBe(12);
    });
});

// 15D: the row an UNRELEASED or just-released request waits for - its release date is what the Series
// Monitor moves it on by and what Request Management shows. A request that says its lane is answered
// by that lane's row; its stored number comes before its name, which a collected edition's request
// no longer carries (" #N" is off a trade's title since beta.014) and a download overwrites.
describe('requestedIssueRows: the lane a request is for (15D)', () => {
    const batman = {
        id: 's1', metadataId: '796', name: 'Batman', publisher: 'DC Comics', isManga: false,
        issues: [
            { number: '1', releaseDate: '1995-06-01', isAnnual: true, attachedVolumeId: 'av_95', attachedVolume: { name: "Batman '95", kind: 'ANNUAL' } },
            { number: '1', releaseDate: '1996-06-01', isAnnual: true, attachedVolumeId: 'av_96', attachedVolume: { name: "Batman '96", kind: 'ANNUAL' } },
            { number: '1', releaseDate: '2012-05-09', isAnnual: false, attachedVolumeId: 'av_owls', attachedVolume: { name: 'Batman: The Court of Owls', kind: 'COLLECTED' } },
            { number: '1', releaseDate: '2011-09-21', isAnnual: false, attachedVolumeId: null, attachedVolume: null },
        ],
    };
    const dateOf = async (req: Record<string, unknown>) => {
        seriesFindMany.mockResolvedValueOnce([batman]);
        const found = await requestedIssueRows([{ id: 'r1', volumeId: '796', activeDownloadName: null, ...req }]);
        return found.get('r1')?.row.releaseDate;
    };

    it("finds an annual volume's request its own volume's row", async () => {
        expect(await dateOf({ activeDownloadName: 'Batman Annual #1', issueNumber: '1', isAnnual: true, attachedVolumeId: 'av_96' })).toBe('1996-06-01');
    });

    it("finds the run's request the run's row", async () => {
        expect(await dateOf({ activeDownloadName: 'Batman #1', issueNumber: '1', isAnnual: false, attachedVolumeId: null })).toBe('2011-09-21');
    });

    it("finds a trade's request its own book by the stored number - its name has none", async () => {
        expect(await dateOf({ activeDownloadName: 'Batman: The Court of Owls', issueNumber: '1', isAnnual: false, attachedVolumeId: 'av_owls' })).toBe('2012-05-09');
    });

    it('reads the stored number before the name, which a download overwrites', async () => {
        expect(await dateOf({ activeDownloadName: 'Batman 001-007 (2011-2012) (digital)', issueNumber: '1', isAnnual: false, attachedVolumeId: null })).toBe('2011-09-21');
    });

    it('reads a request with no lane and no stored number by its name, as before', async () => {
        expect(await dateOf({ activeDownloadName: 'Batman #1' })).toBe('1995-06-01');
    });

    it("asks for the rows' annual flag, the lane they are in", async () => {
        await dateOf({ activeDownloadName: 'Batman #1' });
        expect(seriesFindMany).toHaveBeenCalledWith(expect.objectContaining({
            select: expect.objectContaining({ issues: { select: expect.objectContaining({ isAnnual: true, attachedVolumeId: true }) } }),
        }));
    });
});
